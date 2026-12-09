"""core.orchestrator

确定性工作流编排器（A.1 A3/A4 重写版）：
- 单写协调器：命令与确认幂等、状态机守门、异常收敛为结构化结果。
- 初诊主链路委托给 core.intake_flow，本模块只负责协调与对外契约。
- 只有持久化成功后才广播状态推进事件；失败返回 persistence_failed。
"""

import asyncio
import json
import logging
import os
import time
import uuid
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional

logger = logging.getLogger(__name__)

from app.core.config_manager import config_manager
from app.core.agent_gateway import ModelSeatFailure
from app.core.intake_flow import IntakeReviewContinuation, continue_intake_review, run_intake_chain
from app.core.workbench_scope import (
    is_placeholder_episode,
    is_placeholder_profile,
)
from app.core.ledger_writer import ledger_writer
from app.core.confirm_stage_service import (
    ConfirmStageError,
    check_round_sealed,
    build_stage,
    compute_request_hash,
    read_confirm_stage,
    read_confirm_occupancy,
    seal_stage,
    verify_stage_events,
    write_confirm_stage,
)
from app.domain import (
    ChannelType,
    CommandRequest,
    CommandResponse,
    CommandStatus,
    ConfirmRequest,
    EncounterState,
    EncounterStateMachine,
    StateConflictDetail,
    StateTransitionError,
)
from app.storage import PersistenceFailureError
from app.storage.openviking_client import OpenVikingError
from app.write_lock import serialized_write
from app.storage.profile_barrier import assert_profile_available, storage_exclusive, strict_json
from app.storage.deletion_local import atomic_bytes

from app.core._workflow.confirm_transaction import ConfirmTransactionMixin
from app.core._workflow.journal import JournalMixin
from app.core._workflow.scope import ScopeMixin
from app.core._workflow.session_events import OrchestratorSession, SessionEventsMixin


# P4：确认/否决只允许从这两个待确认态发起（合同 §3.1 E1a）。
# 新 command_id 命中已结案会话时据此固定返回 409 confirm_state_unavailable，
# 不得先写第二条 OPERATOR_CONFIRMED 再在状态推进时失败。
_CONFIRM_ALLOWED_STATES = frozenset({
    EncounterState.AWAITING_OPERATOR_CONFIRMATION,
    EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION,
})


class WorkflowOrchestrator(ScopeMixin, ConfirmTransactionMixin, JournalMixin, SessionEventsMixin):
    """全局确定性工作流编排协调器"""

    _CONFIRM_ALLOWED_STATES = _CONFIRM_ALLOWED_STATES

    def __init__(self, journal_path: Optional[str] = None):
        self.sessions: Dict[str, OrchestratorSession] = {}
        # 幂等命令存根持久化文件（F-2 闭环：重启后防重失效修复）
        if journal_path:
            self._journal_file = Path(journal_path)
        else:
            env_path = os.environ.get("PROCESSED_COMMANDS_FILE")
            if env_path:
                self._journal_file = Path(env_path)
            else:
                self._journal_file = Path(__file__).resolve().parents[3] / "data" / "run" / "processed_commands.json"

        self._persisted_commands: Dict[str, CommandResponse] = {}
        self._command_owners: Dict[str, str] = {}
        self._journal_values: Dict[str, Any] = {}
        self._load_journal()

    # Kept on the facade for consumers that extract these definitions via AST.
    def _load_journal(self) -> None:
        """从持久化文件加载历史已处理命令存根。"""
        if not self._journal_file.exists():
            return
        try:
            raw = self._journal_file.read_text(encoding="utf-8")
            if not raw.strip():
                raise ValueError("journal 为空，无法核验历史")
            data = strict_json(raw)
            if isinstance(data, dict):
                self._journal_values = data
                for cid, resp_dict in data.items():
                    try:
                        if isinstance(resp_dict, dict) and resp_dict.get("schema_version") == "processed_command.v2":
                            self._command_owners[cid] = resp_dict["profile_id"]
                            resp_dict = resp_dict["response"]
                        self._persisted_commands[cid] = CommandResponse.model_validate(resp_dict)
                        if self._persisted_commands[cid].command_id != cid:
                            raise ValueError("journal 命令键与响应不一致")
                    except Exception as exc:
                        raise ValueError("journal 含不可核验命令") from exc
            else:
                raise ValueError("journal 必须为对象")
        except Exception as exc:
            raise ValueError("journal 不可核验，拒绝降级覆盖") from exc

    def purge_scope(
        self,
        workflow_id: Optional[str] = None,
        profile_id: Optional[str] = None,
        episode_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """整病程删除成功后清除该 scope 的会话、事件缓存与命令重放索引。

        防删除后被旧命令复活（SPEC §6.5 / 缺陷 C5）：删除完成后若不清理，
        旧 command_id 会被幂等重放回一份**已不存在的**结果，而会话仍占着
        被删作用域。清理只移除重放索引与被删作用域的会话，不触碰其他 scope。
        """
        removed_workflows: List[str] = []
        for wf in list(self.sessions):
            session = self.sessions[wf]
            matched = bool(workflow_id and wf == workflow_id)
            if profile_id and session.profile_id == profile_id:
                if episode_id is None or session.episode_id == episode_id:
                    matched = True
            if not matched:
                continue
            self.sessions.pop(wf, None)
            removed_workflows.append(wf)
            session.event_cache = []
            for cid in list(session.processed_commands):
                self._persisted_commands.pop(cid, None)
            session.processed_commands = {}

        # 无会话残留的历史命令存根（重启后会话已丢）按 workflow_id 一并清除
        for cid in list(self._persisted_commands):
            resp = self._persisted_commands[cid]
            if workflow_id and resp.workflow_id == workflow_id:
                self._persisted_commands.pop(cid, None)

        self._write_journal()
        return {"removed_workflows": removed_workflows}

    def _stage_write_decision(self, session, stage: Dict[str, Any]) -> Dict[str, Any]:
        """E4 + E5：写确认事件，再推进凭证到 decision_recorded。"""
        channel = stage.get("channel")
        if channel is None:
            from app.storage import fact_ledger_store
            try:
                events = fact_ledger_store.get_events(stage["profile_id"], stage["episode_id"])
                matches = [event for event in events if event.workflow_id == stage["workflow_id"]
                           and event.command_id == stage["command_id"]
                           and event.event_type.value in ("OPERATOR_CONFIRMED", "OPERATOR_REJECTED")]
                channels = {event.channel for event in matches}
                if len(matches) != 1 or len(channels) != 1 or next(iter(channels)) not in ("workbench", "chat"):
                    raise ValueError("历史凭证缺少可核验的原始渠道")
                channel = next(iter(channels))
            except Exception as exc:
                raise ConfirmStageError("confirm_stage_corrupt", "历史凭证渠道无法核验，需人工核验") from exc
        recorded = ledger_writer.record_operator_decision(
            workflow_id=stage["workflow_id"],
            profile_id=stage["profile_id"],
            episode_id=stage["episode_id"],
            command_id=stage["command_id"],
            invocation_id=stage["invocation_id"],
            channel=channel,
            confirmed=stage["action"] == "confirm",
            confirmation_id=stage["confirmation_id"],
            record=stage["decision_record"],
            confirm_stage_time=stage["created_at"] * 1000,
        )
        updated = seal_stage({
            **stage,
            "phase": "decision_recorded",
            "decision_record_uri": (recorded or {}).get("record_uri"),
            "updated_at": int(time.time()),
        })
        write_confirm_stage(updated)
        return updated

    @staticmethod
    def _frozen_owner_evidence(stage: Dict[str, Any]):
        """返回 (证据可用, 冻结代次)。有候选引用却缺可核验代次时，不得退回草稿自我证明。"""
        decision = stage.get("decision_record")
        ref = decision.get("accepted_candidate_ref") if isinstance(decision, dict) else None
        if ref is None:
            return True, None
        if not isinstance(ref, dict):
            return False, None
        generation = ref.get("generation_id")
        if isinstance(generation, str) and generation.strip():
            return True, generation
        return False, None

    def _stage_postprocess(self, session, stage: Dict[str, Any]) -> Dict[str, Any]:
        """E8：清理草稿与重建投影（失败不撤销归档），再写 completed。"""
        from app.core.pending_draft_service import pending_draft_service

        profile_id = stage["profile_id"]
        episode_id = stage["episode_id"]
        usable, generation_id = self._frozen_owner_evidence(stage)
        if not usable:
            pending_cleanup = True
        else:
            try:
                cleanup = pending_draft_service.delete_for_confirm_stage(
                    profile_id, episode_id, stage["workflow_id"], generation_id=generation_id,
                )
                pending_cleanup = cleanup not in ("deleted", "absent")
            except PersistenceFailureError:
                pending_cleanup = True
        projection_pending = False
        try:
            ledger_writer.rebuild_projection(profile_id, episode_id)
        except PersistenceFailureError:
            ledger_writer.mark_projection_pending(profile_id, episode_id, "归档后投影重建失败")
            projection_pending = True

        updated = seal_stage({
            **stage,
            "phase": "completed",
            "pending_cleanup": pending_cleanup,
            "projection_rebuild_required": projection_pending,
            "updated_at": int(time.time()),
        })
        write_confirm_stage(updated)
        if pending_cleanup:
            session.broadcast_event("error", {
                "error_type": "draft_cleanup_failed",
                "message": "结案已完成，但待确认草稿清理失败，可稍后重试清理",
            })
        return updated

    def _retry_postprocess(self, stage: Dict[str, Any]) -> Dict[str, Any]:
        """步 5 的后处理重试：只重试仍为 true 的项；失败不回退 phase。"""
        from app.core.pending_draft_service import pending_draft_service

        pending = bool(stage.get("pending_cleanup"))
        projection = bool(stage.get("projection_rebuild_required"))
        if not pending and not projection:
            return stage
        profile_id = stage["profile_id"]
        episode_id = stage["episode_id"]
        if pending:
            usable, generation_id = self._frozen_owner_evidence(stage)
            if not usable:
                pending = True
            else:
                try:
                    cleanup = pending_draft_service.delete_for_confirm_stage(
                        profile_id, episode_id, stage["workflow_id"], generation_id=generation_id,
                    )
                    pending = cleanup not in ("deleted", "absent")
                except PersistenceFailureError:
                    pending = True
        if projection:
            try:
                ledger_writer.rebuild_projection(profile_id, episode_id)
                projection = False
            except PersistenceFailureError:
                ledger_writer.mark_projection_pending(profile_id, episode_id, "归档后投影重建失败")
        updated = seal_stage({
            **stage,
            "pending_cleanup": pending,
            "projection_rebuild_required": projection,
            "updated_at": int(time.time()),
        })
        try:
            write_confirm_stage(updated)
        except ConfirmStageError:
            # 清理已发生但凭证未能更新：保留内存值返回，不回退归档事实
            pass
        return updated

    def _apply_operator_decision(self, session: OrchestratorSession, req: ConfirmRequest) -> CommandResponse:
        import uuid

        sm = session.state_machine
        invocation_id = f"inv-{uuid.uuid4().hex[:12]}"
        confirmed = req.action == "confirm"
        is_low = sm.current_state is EncounterState.LOW_CONFIDENCE_AWAITING_CONFIRMATION
        confirmation_id = f"cfm-{req.command_id[-10:]}"

        # E1a：确认/否决都只允许在两个待确认态发起（合同 §3.1）。
        # 新 command_id 命中已结案会话时在此固定返回 409，绝不先写第二条确认事件。
        if sm.current_state not in _CONFIRM_ALLOWED_STATES:
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message="当前接诊已不在待确认态，无法再次归档",
                data={"error": {"code": "confirm_state_unavailable"},
                      "current_state": sm.current_state.value},
            )

        # 1. 硬拦截状态无论是否确认均绝对拒绝归档（SPEC §9）
        if session.last_decision == "hard_stop":
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message="系统已命中硬拦截（hard_stop），绝对拒绝归档出方",
                data={"error": {"code": "review_hard_stop"}},
            )

        # 1.1 审核状态闭环（SPEC §6.4 / 缺陷 E6）：审核硬门 blocked 禁止接受；
        #     审核未完成（pending/running/failed）同样不得归档，绝不静默放行。
        review_status = self._review_status_of(session)
        if review_status == "blocked":
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message="审核硬门命中（review_status=blocked），禁止接受归档，可弃用或修改重推",
                # 合同 §3.1 E1b / T09-4：blocked 与 hard_stop 是两种门，
                # 错误码必须区分，否则前端无法给出「审核未通过」而非「系统硬拦截」的处置。
                data={"error": {"code": "review_blocked"}, "review_status": review_status},
            )
        if review_status in ("pending", "running", "failed"):
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message=f"审核未完成（review_status={review_status}），不得接受归档，可先补审核",
                data={"error": {"code": "review_not_ready"}, "review_status": review_status},
            )

        # 2. 黄标、红标或低置信度归档必须显式知情确认（SPEC §9: 409 risk_ack_required）
        last_review = (session.last_result or {}).get("review") or {}
        last_band = session.last_band or last_review.get("band")
        needs_risk_ack = is_low or (last_band in ("amber", "red"))
        has_risk_ack = bool(req.risk_ack or req.is_low_confidence_ack)

        if confirmed and needs_risk_ack and not has_risk_ack:
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message="黄标或红标方案归档前必须显式知情确认（risk_ack=true）",
                data={"error": {"code": "risk_ack_required"}},
            )

        accepted_candidate_ref = None
        if confirmed:
            last_result = session.last_result or {}
            last_inf = last_result.get("inference") or {}
            last_rev = last_result.get("review") or {}
            from app.core.episode_history_service import episode_history_service
            accepted_candidate_ref = last_inf.get("_ledger_ref")
            ref = accepted_candidate_ref if isinstance(accepted_candidate_ref, dict) else {}
            generation = getattr(session, "generation_id", None)
            resolved = episode_history_service.resolve_candidate(
                session.profile_id, session.episode_id, session.workflow_id, accepted_candidate_ref,
            )
            if (not resolved or not generation or ref.get("generation_id") != generation
                    or (last_result.get("generation_id") is not None and last_result["generation_id"] != generation)
                    or (req.target_reasoning_version is not None and req.target_reasoning_version != ref.get("reasoning_round"))
                    or (req.target_review_version is not None and req.target_review_version != ref.get("review_version"))
                    # 旧草稿曾混入独立成药参考；仅排除已知伴生展示字段与独立记录注入的耗时字段，主方及未知字段仍须一致。
                    or {k: v for k, v in last_inf.items()
                        if k not in ("_ledger_ref", "cpm_alternatives", "cpm_status", "cpm_blocked_reason", "reasoning_duration_ms")} != {
                        k: v for k, v in resolved[0].items() if k != "reasoning_duration_ms"
                    }
                    or {k: v for k, v in last_rev.items() if k != "review_duration_ms"} != {
                        k: v for k, v in resolved[1].items() if k != "review_duration_ms"
                    }):
                return CommandResponse(
                    command_id=req.command_id, workflow_id=req.workflow_id,
                    result=CommandStatus.STATE_CONFLICT,
                    current_state=sm.current_state, current_version=sm.version,
                    message="当前候选缺少可核验的确切归档关联，不得猜测代次或轮次",
                    data={"error": {"code": "candidate_reference_unavailable"}},
                )

        from app.core.dose_display import dose_is_placeholder

        last_result = session.last_result or {}
        inference_result = last_result.get("inference") or {}
        record = {
            "action": req.action,
            "target_reasoning_version": req.target_reasoning_version,
            "target_review_version": req.target_review_version or session.last_review_version,
            "is_low_confidence_ack": req.is_low_confidence_ack,
            "risk_ack": req.risk_ack,
            "risk_ack_text": req.risk_ack_text,
            "risk_summary_version": req.risk_summary_version,
            "confirmed_doses": (
                None if dose_is_placeholder(inference_result)
                else req.confirmed_doses
            ),
            "operator_memo": req.operator_memo,
            "decision": session.last_decision,
            "band": last_band,
            "accepted_candidate_ref": accepted_candidate_ref,
        }
        # 伴生中成药在确认时点补入终审记录：它产生于推理记录写账之后，
        # 若不在这里固化，归档历史与复诊基准都会丢失这块建议。
        live_cpm = last_result.get("cpm_alternatives", inference_result.get("cpm_alternatives"))
        cpm_status = last_result.get("cpm_status") or inference_result.get("cpm_status")
        if cpm_status in ("empty", "blocked"):
            record["cpm_status"] = cpm_status
            record["cpm_alternatives"] = []
        elif isinstance(live_cpm, list) and live_cpm:
            record["cpm_alternatives"] = json.loads(
                json.dumps(live_cpm, ensure_ascii=False, default=str)
            )
            record["cpm_status"] = cpm_status or "available"
        scope = dict(
            workflow_id=req.workflow_id, profile_id=session.profile_id,
            episode_id=session.episode_id, command_id=req.command_id, invocation_id=invocation_id,
        )

        # E2：final_state 唯一规则（合同 §3.1）；closed_version 由 entry_version 一次算出
        if not confirmed:
            final_state = EncounterState.REJECTED.value
            archived_with_risk = False
        elif is_low:
            final_state = EncounterState.ARCHIVED_WITH_RISK.value
            archived_with_risk = True
        else:
            final_state = EncounterState.ARCHIVED.value
            archived_with_risk = False

        stage = build_stage(
            command_id=req.command_id,
            workflow_id=req.workflow_id,
            profile_id=str(session.profile_id),
            episode_id=str(session.episode_id),
            action=req.action,
            request_hash=compute_request_hash(req),
            entry_version=int(sm.version),
            final_state=final_state,
            archived_with_risk=archived_with_risk,
            confirmation_id=confirmation_id,
            invocation_id=invocation_id,
            decision_record=json.loads(json.dumps(record, ensure_ascii=False, default=str)),
        )

        # 渠道不参与请求摘要，但属于账本事件内容，续办必须使用首次执行的值。
        stage = seal_stage({**stage, "channel": session.channel})
        # E3：先落 prepared（之后任何中断都能被续办）
        write_confirm_stage(stage)

        # E4–E8：与续办共用同一执行序列
        stage = self._stage_write_decision(session, stage)
        stage = self._stage_write_closure(session, stage)
        stage = self._stage_postprocess(session, stage)
        return self._accepted_confirm_response(req, session, stage, recovered=False)


# 全局编排器单例
orchestrator = WorkflowOrchestrator()
