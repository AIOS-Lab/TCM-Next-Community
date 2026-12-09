"""core.consult_service

右栏就地研析服务（R3-5；2026-09-21 SPEC §5 升级为完整当前病程推理上下文）。

职责与边界（SPEC §6.1 定案 D-2 与 2026-09-21 SPEC §5.1，责任边界硬约束）：
- 研析对话**不产生独立可执行处方**，其产物至多是对「当前待终审推荐方剂」的化裁思路说明；
- 研讨**不构成独立处方来源**，不新增处方审核通道，不新增决策状态语义；
- 最终处方仍由工作台走「知情接受并记录归档」的终审路径。

硬约束：
- 通道归属沿用既有 `ChannelType.WORKBENCH`，**不新增通道枚举值**；
- 上下文来源（2026-09-21 SPEC §5.2）：**优先取当前 episode 的持久化待确认
  草稿**，其次取会话中保存的当前推演结果 `last_result`；不得在未校验持久化
  草稿的情况下只依赖进程内状态；
- 事实信封必须携带 `observed` + `denied` + `unknown` + `unobserved` 三态
  （§2.2 问题 2：只传 observed 会让席位把未采集当作正常）；
- **不读取自由对话**，不默认读取其他 episode（§8.3 作用域五元组校验）；
- **不推进接诊状态机**；**不写 L3 账本**；
- 响应中**不得包含任何可执行处方字段**（结构上不存在的字段，另加运行期断言双保险）；
- 研讨文本须过 `preflight_gate`：命中急症红旗须硬阻断且**不调用模型**；
- 幂等：同一 `command_id` 重放返回原结果，不产生第二次模型调用；
- 代次守卫（§5.4）：请求携带的 `generation_id` 与当前代次不一致时整体拒绝（409），
  迟到的旧交流响应绝不进入当前方剂语境；
- 正式研析历史沿用草稿 `consult_context.messages`；无草稿时留在会话内存。
- 本轮只读讨论使用独立非 L3 控制记录，不写草稿或事实账本。

失败语义（§6.3 / §6.7「失败如实」）：任何失败都显式返回，绝不伪造回复。
"""

import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.context_assembler import ContextAssemblerError
from app.core.orchestrator import orchestrator
from app.core.pending_draft_service import draft_lock
from app.core.preflight import CONTEXT_REALITY, preflight_gate
from app.domain import EncounterState
from app.domain.enums import ChannelType
from app.storage import fact_ledger_store
from app.storage.fact_ledger_store import DraftReadError, draft_read_error_body
from app.storage.analysis_run_store import now_ms
from app.storage.local_document_store import StorageError
from app.storage.local_document_store import validate_id
from app.storage.round_consult_store import RoundConsultStore
from app.write_lock import serialized_write

from ._consult.output_boundary import (
    RESULT_DISCUSSED,
    RESULT_IDEMPOTENT_REPLAY,
    RESULT_VALIDATION_FAILED,
    RESULT_MODEL_FAILED,
    RESULT_EMERGENCY_STOP,
    RESULT_REQUIRES_CLARIFICATION,
    RESULT_STATE_CONFLICT,
    _HTTP_STATUS,
    FORBIDDEN_CONTENT_PATTERNS,
    _CN_DIGITS,
    _CN_NUM_RE,
    _cn_num_to_int,
    _normalize_numerals_for_scan,
    PACKAGE_SPEC_PATTERN,
    DOSAGE_UNIT_MARKERS,
    _CLAUSE_SPLIT_RE,
    _PRODUCT_DOSE_RE,
    _HERB_DOSE_RE,
    TOXIC_HERB_MARKERS,
    OVERLAP_WARNING_MARKERS,
    FORBIDDEN_RESPONSE_KEYS,
    _VALID_EVIDENCE_STATUSES,
    _valid_evidence_statuses,
    ConsultError,
    ConsultOutcome,
    _check_dosage_form_options,
    _scan_executable_content,
    _SCANNED_TEXT_FIELDS,
    _SCANNED_LIST_FIELDS,
    sanitize_prescription_text,
    sanitize_payload_prescription_content,
    assert_no_prescription_fields,
    _validate_request,
)
from ._consult.round_discussion import RoundDiscussionMixin
from ._consult.context_history import ContextHistoryMixin

# 待终审态集合：交流历史写回前必须复核会话仍处于其中（弃用后不得写回）
_AWAITING_STATES = {
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
}

# 幂等缓存上限（会话内），防止长会话无界增长
_CONSULT_CACHE_CAP = 50


class ConsultService(RoundDiscussionMixin, ContextHistoryMixin):
    """就地研析服务：正式研析沿用编排器会话，本轮讨论只写独立记录。"""

    def __init__(self, gateway=None, *, round_snapshot_reader=None, round_scope_reader=None, round_store=None):
        from threading import Lock

        self.gateway = gateway or agent_gateway
        self.round_snapshot_reader = round_snapshot_reader
        self.round_scope_reader = round_scope_reader
        self.round_store = round_store if round_store is not None else RoundConsultStore()
        self._round_lock = Lock()
        self._round_inflight = {}

    # ---------------- 主流程 ----------------

    def discuss(self, payload: Dict[str, Any]) -> ConsultOutcome:
        """P3 严格读：草稿读取失败必须 503，不得降级为内存态假装正常。"""
        try:
            if payload.get('mode') == 'round_readonly':
                return self._discuss_round_readonly(payload)
            return self._discuss_impl(payload)
        except DraftReadError as e:
            return ConsultOutcome("persistence_failed", draft_read_error_body(e), 503)

    def _discuss_impl(self, payload: Dict[str, Any]) -> ConsultOutcome:
        violations = self._validate_request(payload)
        if violations:
            return ConsultOutcome(RESULT_VALIDATION_FAILED, {"violations": violations})

        from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed

        workflow = str(payload["workflow_id"]).strip()
        existing_session = orchestrator.sessions.get(workflow)
        profile = payload.get("profile_id") or getattr(existing_session, "profile_id", None)
        episode = payload.get("episode_id") or getattr(existing_session, "episode_id", None)
        if existing_session and ((payload.get("profile_id") and payload["profile_id"] != existing_session.profile_id)
                                 or (payload.get("episode_id") and payload["episode_id"] != existing_session.episode_id)):
            return ConsultOutcome("state_conflict", {"message": "分析作用域不匹配"}, 409)
        if profile and episode:
            try:
                if check_round_sealed(profile, episode, workflow, ledger=fact_ledger_store):
                    return ConsultOutcome("ENCOUNTER_ALREADY_SEALED", {"code": "ENCOUNTER_ALREADY_SEALED", "message": "该分析已归档，无法修改"}, 409)
            except ConfirmStageError:
                return ConsultOutcome("persistence_failed", {"code": "confirm_stage_corrupt", "message": "归档状态无法核验"}, 503)

        command_id = str(payload["command_id"]).strip()
        workflow_id = str(payload["workflow_id"]).strip()
        message = str(payload["message"]).strip()

        session = orchestrator.get_or_create_session(
            workflow_id,
            payload.get("profile_id"),
            payload.get("episode_id"),
        )

        # 幂等：同一 command_id 重放返回原结果，不产生第二次模型调用
        cache = self._consult_cache(session)
        previous = cache.get(command_id)
        if previous is not None:
            return ConsultOutcome(RESULT_IDEMPOTENT_REPLAY, dict(previous))

        context = self._load_context(session, payload)
        facts_envelope = context["facts"]
        observed = facts_envelope["observed"]

        # 前门守门必须**先于**一切上下文校验（§6.8 旁路禁令）：
        # 安全急症硬阻断不得因为“没有方剂上下文”而被降级成 409 之类的普通业务错误，
        # 否则急症文本会拿到业务错误提示而不是安全警示。
        # 工作台不存在「现实/学术」二选一：默认 reality 语境（命中红旗直接 HARD_STOP）
        context_hint = payload.get("context_hint") or CONTEXT_REALITY
        gate = preflight_gate.evaluate(
            chief_complaint=message,
            facts=observed,
            context_hint=context_hint,
        )
        if gate.is_hard_stop:
            return ConsultOutcome(
                RESULT_EMERGENCY_STOP,
                {
                    "message": gate.message,
                    "violations": gate.violations,
                    "model_called": False,
                },
            )
        if gate.requires_clarification:
            return ConsultOutcome(
                RESULT_REQUIRES_CLARIFICATION,
                {
                    "message": gate.message,
                    "context_type": gate.context_type,
                    "options": (gate.clarification_prompt or {}).get("options"),
                    "model_called": False,
                },
            )

        # 上下文必备（2026-09-21 复核修复，HIGH；2026-09-22 收窄判定为主诉级口门）：
        # 研析必须有当前待终审方案（本工程SPEC §6.1）。旧判定要求
        # profile/episode 均非默认才做检查，于是会话未携带 episode（被归一为
        # default_episode）时守卫被整体绕过，请求落到上下文装配层抛出未捕获异常，
        # 最终表现为 HTTP 500 与前端「研析未能完成，请重试」。现改为无条件检查：
        # 无候选即明确拒绝，既不空上下文调用模型（假成功），也不落到装配层。
        if not context.get("inference"):
            return ConsultOutcome(
                RESULT_STATE_CONFLICT,
                {
                    "message": "当前没有可研析的待终审方案：请先完成一次推演，"
                               "或确认界面上的方案仍处于有效代次。",
                    "reason": "no_current_prescription_context",
                },
            )

        # 代次守卫（§5.4）：请求携带过期 generation_id 时整体拒绝（409）。
        # 前端另有客户端守卫整体丢弃迟到响应，此为服务端双保险。
        request_generation = payload.get("generation_id")
        current_generation = context.get("generation_id")
        if request_generation and current_generation and request_generation != current_generation:
            return ConsultOutcome(
                RESULT_STATE_CONFLICT,
                {
                    "message": "推演代次已变更，本次交流基于旧方案被拒绝",
                    "expected_generation": request_generation,
                    "actual_generation": current_generation,
                },
            )

        current_plan = context["inference"]
        consult_id = f"cst-{uuid.uuid4().hex[:10]}"
        invocation_id = f"inv-{uuid.uuid4().hex[:12]}"

        # 知识检索（WP-2）：由 7,505 国家标准中成药库检索匹配条目，以 layer4_evidence 输入席位
        cpm_evidence_dict: Optional[Dict[str, Any]] = None
        try:
            from app.chatcore.cpm_catalog import cpm_catalog_adapter

            formula_herbs = [
                h.get("name") if isinstance(h, dict) else str(h)
                for h in (current_plan.get("herbs") or [])
            ]
            search_query = f"{message} {current_plan.get('treatment_principle', '')} {current_plan.get('syndrome', '')}"
            matched_cpms = cpm_catalog_adapter.search_cpm(
                search_query,
                target_herbs=formula_herbs,
                limit=4,
            )
            if matched_cpms:
                cpm_evidence_dict = {
                    "status": "ok",
                    "items": [
                        cpm_catalog_adapter.format_cpm_evidence(rec, idx).model_dump()
                        for idx, rec in enumerate(matched_cpms, start=1)
                    ],
                }
        except Exception:
            cpm_evidence_dict = None

        try:
            data = self.gateway.run_consult(
                observed,
                current_plan,
                message,
                invocation_id=invocation_id,
                channel=ChannelType.WORKBENCH.value,
                scenario=getattr(session, "encounter_type", None) or "first_visit",
                negative_facts=facts_envelope["denied"],
                unknown_facts=facts_envelope["unknown"],
                unobserved_declarations=facts_envelope["unobserved"],
                evidence=cpm_evidence_dict,
            )
        except ModelSeatFailure as e:
            return ConsultOutcome(
                RESULT_MODEL_FAILED,
                {"seat": e.seat, "category": e.category, "reason": e.reason},
            )
        except ContextAssemblerError as e:
            # 上下文装配失败属服务端契约问题，必须映射为结构化失败而非裸 500
            # （本工程SPEC §9.2 失败语义）：如实说明未调用模型，且给出可重试判定。
            return ConsultOutcome(
                RESULT_MODEL_FAILED,
                {
                    "seat": "reasoning_agent",
                    "category": "context_assembly_failed",
                    "reason": str(e),
                    "message": "研析上下文装配失败，未调用模型。",
                },
            )

        # 知识库权威校准（WP-2）：由 7,505 库校验成药候选的真实性并对齐证据等级（kb_verified）
        raw_options = data.get("dosage_form_options") or []
        try:
            from app.chatcore.cpm_catalog import cpm_catalog_adapter

            verified_options = cpm_catalog_adapter.verify_dosage_form_options(
                raw_options,
                current_formula_herbs=current_plan.get("herbs") or [],
            )
            data["dosage_form_options"] = verified_options
        except Exception:
            pass


        draft_id = (context.get("draft") or {}).get("draft_id")
        body: Dict[str, Any] = {
            "consult_id": consult_id,
            "reply": data.get("reply") or "",
            # 2026-10-23 SPEC §4.2：现实约束承接句 + 剂型等效替代候选。
            # 这两项是「明确指向」的结构化承载，不塞在自由文本里由操作者自己找。
            "condition_acknowledged": str(data.get("condition_acknowledged") or ""),
            "dosage_form_options": list(data.get("dosage_form_options") or []),
            "references": list(data.get("references") or []),
            "open_questions": list(data.get("open_questions") or []),
            "caveats": list(data.get("caveats") or []),
            "generation_id": current_generation,
            "draft_id": draft_id,
            "boundary_status": "discussion_only",
        }

        # 处方安全脱敏剥离阶段（2026-10-25 商业级鲁棒性修复）：
        # 若模型产物局部涉饮片用量或煎服法，自动脱敏剥离并补写 caveats，
        # 消除偶发带克重导致整条 400 抹杀医理辨析的严重缺陷。
        sanitize_payload_prescription_content(body)

        if not str(body.get("reply") or "").strip():
            return ConsultOutcome(
                RESULT_VALIDATION_FAILED,
                {"violation": "研析回复内容为空", "rule": "substantive_analysis_required",
                 "boundary_status": "rejected_empty_analysis"},
            )

        try:
            assert_no_prescription_fields(body)
        except ConsultError as e:
            # 越界不是可重试的模型故障：显式失败并说明原因，绝不返回近似处方的文本
            return ConsultOutcome(
                RESULT_VALIDATION_FAILED,
                {"violation": str(e), "rule": "no_executable_prescription_in_consult",
                 "boundary_status": "rejected_executable_content"},
            )

        # 交流历史持久化 + 候选事实落草稿（§5.2 / §5.4 / §6.3）。
        # 未持久化时把降级事实放进 caveats 显式告知，不静默（失败不假成功）。
        candidates, dropped = self._normalize_candidates(
            data.get("fact_candidates"), facts_envelope
        )
        body["fact_candidates"] = candidates
        if dropped:
            body["caveats"] = list(body["caveats"]) + [
                f"席位产出的 {dropped} 条候选事实未通过登记校验（键或取值不在白名单内），已丢弃。"
            ]
        history_persisted = self._persist_consult_history(
            session, context, message, body, candidates
        )
        if not history_persisted:
            body["caveats"] = list(body["caveats"]) + [
                "本轮交流未能写入病程草稿（未保存草稿或草稿写入失败），仅保留在当前会话内，"
                "关闭或重启后不会出现在该病程的交流历史中。"
            ]

        cache[command_id] = dict(body)
        if len(cache) > _CONSULT_CACHE_CAP:
            for stale_key in list(cache)[:-_CONSULT_CACHE_CAP]:
                cache.pop(stale_key, None)
        return ConsultOutcome(RESULT_DISCUSSED, body)


consult_service = ConsultService()
