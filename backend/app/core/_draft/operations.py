"""Save, inspect, restore, and discard draft transactions."""

import time
import uuid
from typing import Any, Dict, List, Optional

from app.domain import EncounterStateMachine
from app.storage import PersistenceFailureError
from app.storage.fact_ledger_store import DraftReadError, draft_read_error_body

from .ownership import _facade_draft_lock
from .receipts import (
    DRAFT_SCHEMA_VERSION,
    DRAFT_STATUS,
    INSPECT_SCHEMA_VERSION,
    RESTORE_SCHEMA_VERSION,
    PendingDraftOutcome,
    _AWAITING_STATES,
    _RESTORE_ALLOWED_STATES,
    _RESTORE_PAYLOAD_KEYS,
    _derive_review_status,
    _draft_content_matches,
    _restore_payload_hash,
    _validate_payload,
    receipt_from_draft,
    receipt_is_valid,
    sealed_round_outcome,
)
from .replay_cache import _restore_cache_lookup, _restore_cache_store


class DraftOperationsMixin:
    def _build_draft(
        self,
        session,
        payload: Dict[str, Any],
        existing: Optional[Dict[str, Any]],
        state_version: int,
    ) -> Dict[str, Any]:
        """由当前会话结果（或既有草稿）构造草稿资源（§4.2 Schema）。"""
        result = getattr(session, "last_result", None) or {}
        payload_result = payload.get("current_result") or {}
        if not result and isinstance(payload_result, dict):
            result = payload_result
        fact_layers = result.get("fact_layers") or {}
        old_consult = (existing or {}).get("consult_context") or {}
        # 代次来源优先级：请求携带 > 会话当前代次（推演完成时由初诊链分配）> 既有草稿。
        # 会话代次优先于既有草稿，避免用旧代次覆盖刚产出结果的新代次（复核修复）。
        generation_id = (
            payload.get("generation_id")
            or getattr(session, "generation_id", None)
            or (existing or {}).get("generation_id")
        )
        current_companion = (existing or {}) if (existing or {}).get("generation_id") == generation_id else {}
        inference = result.get("inference") or {}
        awaiting_state = result.get("awaiting_state") or (
            session.state_machine.current_state.value
        )
        # 审核状态：服务端当前结果优先判定（它是本次保存的真源）；无服务端结果时
        # 沿用既有草稿记载，避免重启后把 completed 的草稿误写成 pending 而堵死终审。
        server_status = (result.get("review") or {}).get("review_status") or result.get("review_status")
        if server_status:
            review_status = str(server_status)
        elif result.get("inference"):
            review_status = _derive_review_status(result)
        else:
            review_status = (existing or {}).get("review_status") or "pending"
        return {
            "schema_version": DRAFT_SCHEMA_VERSION,
            "draft_id": (existing or {}).get("draft_id") or f"draft-{uuid.uuid4().hex[:10]}",
            "profile_id": session.profile_id,
            "episode_id": session.episode_id,
            "workflow_id": payload["workflow_id"],
            "status": DRAFT_STATUS,
            "state_version": state_version,
            "awaiting_state": awaiting_state,
            "generation_id": generation_id,
            "saved_at": int(time.time()),
            "facts": {
                "observed": fact_layers.get("observed") or {},
                "denied": fact_layers.get("denied") or {},
                "unknown": fact_layers.get("unknown") or {},
                "unobserved": fact_layers.get("unobserved") or [],
                # candidate 不入草稿事实区（§4.2：未经确认不得进入推理信封）
                "candidate": [],
            },
            "analysis_input": result.get("analysis_input") or (existing or {}).get("analysis_input"),
            "intake_capture": fact_layers.get("intake_capture") or (existing or {}).get("intake_capture"),
            "profile_snapshot": {
                key: value for key, value in (
                    payload.get("profile_snapshot") or (existing or {}).get("profile_snapshot") or {}
                ).items() if key != "phone"
            },
            "chief_complaint": payload.get("chief_complaint")
            if payload.get("chief_complaint") is not None
            else (existing or {}).get("chief_complaint", ""),
            "anchor": payload.get("anchor")
            if payload.get("anchor") is not None
            else (existing or {}).get("anchor", {}),
            "inference": result.get("inference") or (existing or {}).get("inference") or {},
            "cpm_alternatives": result.get("cpm_alternatives", current_companion.get("cpm_alternatives", inference.get("cpm_alternatives") or [])),
            "cpm_status": result.get("cpm_status") or current_companion.get("cpm_status") or inference.get("cpm_status"),
            "review": result.get("review") or (existing or {}).get("review") or {},
            # 审核状态与轮次：状态机表达流程位置，本组字段表达审核结果。
            # 审核失败仍保留已有分析，恢复时只补审核，不重新推理。
            "review_status": review_status,
            "review_round": int(
                result.get("review_round")
                or (existing or {}).get("review_round")
                or 1
            ),
            "decision": session.last_decision
            or (existing or {}).get("decision")
            or (result.get("review") or {}).get("decision")
            or "pass",
            "encounter_type": getattr(session, "encounter_type", None)
            or (existing or {}).get("encounter_type")
            or "first_visit",
            "context_envelope": result.get("context_envelope")
            or (existing or {}).get("context_envelope")
            or {},
            "consult_context": {
                "messages": old_consult.get("messages") or [],
                "last_context_version": old_consult.get("last_context_version") or generation_id,
            },
        }

    # ---------------- 保存（§4.3 / §4.4） ----------------

    def save(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        violations = _validate_payload(payload, require_version=True)
        if violations:
            return PendingDraftOutcome("validation_failed", {"violations": violations})
        with _facade_draft_lock(str(payload["profile_id"]), str(payload["episode_id"])):
            return self._save_locked(payload)

    def _save_locked(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        command_id = str(payload["command_id"]).strip()
        session = self._session_of(payload)
        if session is None:
            return PendingDraftOutcome(
                "validation_failed",
                {"violations": ["profile_id 与 episode_id 必须为有效作用域，禁止默认占位"]},
            )

        scope_conflict = self._scope_conflict(session, payload)
        if scope_conflict is not None:
            return scope_conflict

        sealed = sealed_round_outcome(session.profile_id, session.episode_id, str(payload["workflow_id"]), self.store)
        if sealed is not None:
            return sealed

        cache = self._command_cache(session)
        previous = cache.get(command_id)
        if previous is not None:
            body = dict(previous["body"])
            body["message"] = "命令已处理过，执行幂等重放"
            return PendingDraftOutcome("idempotent_replay", body)

        existing, read_failure = self._read_draft(session.profile_id, session.episode_id)
        if read_failure is not None:
            return read_failure
        if existing is not None and existing.get("workflow_id") != payload["workflow_id"]:
            return PendingDraftOutcome("state_conflict", {
                "message": "现有草稿归属其他工作流或归属无法证明，未修改草稿",
                "error": {"code": "draft_ownership_conflict"},
            })
        requested_generation = payload.get("generation_id")
        session_generation = getattr(session, "generation_id", None)
        if requested_generation is not None and requested_generation != session_generation:
            return PendingDraftOutcome("state_conflict", {
                "message": "请求代次与当前现场不一致，未保存草稿",
                "error": {"code": "draft_generation_conflict"},
            })
        if existing is not None:
            old_generation = existing.get("generation_id")
            session_generation = getattr(session, "generation_id", None)
            requested_generation = payload.get("generation_id")
            if (not isinstance(old_generation, str) or not old_generation.strip()
                    or not isinstance(session_generation, str) or not session_generation.strip()
                    or old_generation != session_generation
                    or (requested_generation is not None and requested_generation != old_generation)):
                return PendingDraftOutcome("state_conflict", {
                    "message": "草稿与当前现场代次不一致或无法证明，未覆盖草稿",
                    "error": {"code": "draft_generation_conflict"},
                })
        self._hydrate_session(session, existing) if existing else None

        # B4 / §6.3：补存只认**服务端当前结果**，不信任客户端任意 current_result 赋予
        # 审核权威。旧实现在服务端无结果时把客户端 payload 的 review.decision 直接写成
        # session.last_decision，而 last_decision 正是 confirm 的硬门输入——等于客户端
        # 可以自造审核结论。现在：
        #   1) 任何情况下都不得用 payload 设置 last_decision / last_band / last_review_version；
        #   2) 服务端无当前结果（会话无结果且服务端无草稿）时返回 409 no_server_result，
        #      不静默采信客户端结果。前端保留现场后可重推或恢复草稿，不得伪造补存成功。
        if session.last_result is None and not (existing or {}).get("inference"):
            return PendingDraftOutcome(
                "state_conflict",
                {
                    "message": "服务端当前没有可保存的推理结果，拒绝以客户端结果补存",
                    "error": {"code": "no_server_result"},
                },
            )

        # 404 判据先于版本判据：当前病程根本没有可保存的推理结果时，
        # 不属于「版本过期冲突」而属于「资源不存在」（§4.3）。
        if not self._has_pending_result(session, existing, payload):
            return PendingDraftOutcome(
                "not_found",
                {"message": "当前病程不存在可保存的待确认推理结果"},
            )

        sm = session.state_machine
        # 期望版本基准：已有草稿以其 state_version 为准；无草稿以状态机版本为准
        base_version = (existing or {}).get("state_version") or sm.version
        expected_version = payload["expected_version"]
        if expected_version != base_version:
            return self._remember(session, command_id, "state_conflict", {
                "message": "页面版本已过期，保存被拒绝（不覆盖后端新版本）",
                "expected_version": expected_version,
                "actual_version": base_version,
                "draft_id": (existing or {}).get("draft_id"),
            })
        # 代次守卫：携带旧 generation 的页面不得覆盖新代次草稿（§8.2）
        payload_generation = payload.get("generation_id")
        existing_generation = (existing or {}).get("generation_id")
        if (
            payload_generation
            and existing_generation
            and payload_generation != existing_generation
        ):
            return self._remember(session, command_id, "state_conflict", {
                "message": "推演代次已变更，保存被拒绝",
                "expected_generation": payload_generation,
                "actual_generation": existing_generation,
            })

        if not self._has_pending_result(session, existing, payload):
            return PendingDraftOutcome(
                "not_found",
                {"message": "当前病程不存在可保存的待确认推理结果"},
            )

        # 状态校验：只允许在待终审态保存（§4.3 expected_state）
        expected_state = str(payload.get("expected_state") or "")
        if sm.current_state.value != expected_state or sm.current_state not in _AWAITING_STATES:
            return self._remember(session, command_id, "state_conflict", {
                "message": f"状态冲突：期望 [{expected_state}]，实际 [{sm.current_state.value}]",
                "expected_state": expected_state,
                "actual_state": sm.current_state.value,
            })

        # 写前复核（CAS）：锁内重读一次，若期间已被其他写入者推进版本，拒绝覆盖。
        # 进程内锁已串行化；重读不是存储层原子 CAS，无法排除跨进程写入。
        # 严格读失败必须是 503，绝不能被误判成「版本不等」的假冲突（P3 §5.3）。
        cas_draft, cas_failure = self._read_draft(session.profile_id, session.episode_id)
        if cas_failure is not None:
            return cas_failure
        if (cas_draft or {}).get("state_version") != (existing or {}).get("state_version"):
            return self._remember(session, command_id, "state_conflict", {
                "message": "草稿已被其他请求更新，本次保存被拒绝（不静默覆盖）",
                "expected_version": expected_version,
                "actual_version": (cas_draft or {}).get("state_version"),
            })

        # S1：构造新版本草稿
        new_version = int(base_version) + 1
        try:
            draft = self._project_generation_time(self._build_draft(session, payload, existing, new_version))
        except Exception:
            return PendingDraftOutcome("persistence_failed", {"message": "建议生成时间证据读取失败", "error": {"code": "draft_read_failed"}})

        # S2：写入
        try:
            self.store.save_pending_draft(session.profile_id, session.episode_id, draft)
        except PersistenceFailureError as e:
            return PendingDraftOutcome(
                "persistence_failed",
                {"message": f"草稿未保存成功：{e}"},
            )

        # S3：写后回读校验。读失败不得执行 S5–S7（不推进版本、不写幂等、不回滚）。
        reread, reread_failure = self._read_draft(session.profile_id, session.episode_id)
        if reread_failure is not None:
            return reread_failure

        # S4：回读对象必须证明三元组与写入对象一致，否则不宣称保存成功。
        # 回读为 None 有两种成因，必须区分（否则把「并发弃用」误报成「保存不可证明」）：
        #   ① 并发弃用已删草稿（状态机已离开待终审态）→ 409 已撤回，语义与 S6 一致；
        #   ② 写入后对象凭空消失（状态机仍在待终审态）→ 503 不可证明。
        if reread is None:
            if session.state_machine.current_state not in _AWAITING_STATES:
                return PendingDraftOutcome(
                    "state_conflict",
                    {"message": "保存期间该病程已被弃用，本次草稿已撤回，未产生活动草稿"},
                )
            return PendingDraftOutcome(
                "persistence_failed",
                {"message": "草稿回读不可证明", "error": {"code": "draft_read_failed"}},
            )
        if (
            reread.get("draft_id") != draft.get("draft_id")
            or reread.get("state_version") != draft.get("state_version")
            or reread.get("generation_id") != draft.get("generation_id")
        ):
            return PendingDraftOutcome(
                "persistence_failed",
                {"message": "草稿回读不可证明", "error": {"code": "draft_read_failed"}},
            )

        # S5：回读通过后才同步状态机版本，保持终审/弃用 expected_version 口径一致。
        # restore_to 只允许置位两个待确认态；审核进行中（REVIEW_1/REVIEW_2）保存成功后
        # 只推进版本、不改状态，绝不伪造审核流转（否则 save 会 500 且草稿已落盘）。
        if sm.current_state in _RESTORE_ALLOWED_STATES:
            sm.restore_to(sm.current_state, new_version)
        else:
            sm.bump_version(new_version)

        # S6：并发收敛（§3.3「弃用必须彻底删除草稿」）：写入完成后复核状态机仍处待终审态。
        # 若在本次写入期间弃用已生效（另一页面/另一请求先删草稿并把状态复位为 DRAFT），
        # 刚才写入的草稿会使已弃用的方剂“复活”；此处立即撤回并如实返回状态冲突。
        if session.state_machine.current_state not in _AWAITING_STATES:
            try:
                cleanup = self.delete_owned(
                    session.profile_id, session.episode_id, draft["workflow_id"],
                    draft_id=draft["draft_id"], generation_id=draft.get("generation_id"),
                )
            except PersistenceFailureError as e:
                return PendingDraftOutcome("persistence_failed", {"message": f"草稿撤回未完成：{e}"})
            return PendingDraftOutcome(
                "state_conflict",
                {"message": "保存期间状态已改变，草稿撤回结果：" + cleanup},
            )

        # S7：既有八个 body 键完全沿用，仅追加 receipt（取自回读对象）
        session.generation_id = draft.get("generation_id")
        body = {
            "draft_id": draft["draft_id"],
            "profile_id": session.profile_id,
            "episode_id": session.episode_id,
            "state": sm.current_state.value,
            "version": new_version,
            "generation_id": draft.get("generation_id"),
            "saved_at": draft["saved_at"],
            "message": "待确认方剂已保存为草稿",
            "receipt": receipt_from_draft(
                reread, session.profile_id, session.episode_id
            ),
        }
        return self._remember(session, command_id, "accepted", body)

    # ---------------- 恢复（§4.5） ----------------

    def restore(self, profile_id: str, episode_id: str, workflow_id: str) -> PendingDraftOutcome:
        if (
            not profile_id
            or not episode_id
            or profile_id == "default_profile"
            or episode_id == "default_episode"
        ):
            return PendingDraftOutcome(
                "validation_failed", {"message": "profile_id 与 episode_id 必须为有效作用域"}
            )
        # §6.5：恢复/查询看到删除进行中必须返回 409 deleting，不假装正常
        # （读不出删除状态时不阻断恢复，绝不因观测故障把正常病程判成删除中）。
        try:
            from app.core.workbench_record_service import episode_delete_status

            if episode_delete_status(profile_id, episode_id) == "deleting":
                return PendingDraftOutcome("state_conflict", {
                    "message": "该病程删除进行中，不得恢复草稿",
                    "error": {"code": "deleting"},
                })
        except Exception:  # noqa: BLE001
            pass

        with _facade_draft_lock(profile_id, episode_id):
            draft, read_failure = self._read_draft(profile_id, episode_id)
            if read_failure is not None:
                return read_failure
            if not draft:
                return PendingDraftOutcome("no_active_draft", {"message": "当前病程无活动待确认草稿"})
            if (not workflow_id or draft.get("workflow_id") != workflow_id
                    or draft.get("profile_id") != profile_id or draft.get("episode_id") != episode_id):
                return PendingDraftOutcome("state_conflict", {
                    "message": "草稿归属不一致或无法证明，不得恢复",
                    "error": {"code": "draft_ownership_conflict"},
                })
            try:
                draft = self._project_generation_time(draft)
            except Exception:
                return PendingDraftOutcome("persistence_failed", {"message": "建议生成时间证据读取失败", "error": {"code": "draft_read_failed"}})
            session = self._session_of({"workflow_id": workflow_id, "profile_id": profile_id,
                                        "episode_id": episode_id})
            if session is not None:
                scope_conflict = self._scope_conflict(
                    session, {"workflow_id": workflow_id, "profile_id": profile_id,
                              "episode_id": episode_id}
                )
                if scope_conflict is not None:
                    return scope_conflict
                if not self._hydrate_session(session, draft):
                    return PendingDraftOutcome("state_conflict", {
                        "message": "当前现场不可水合草稿", "error": {"code": "hydrate_failed"},
                    })
            return PendingDraftOutcome("restored", {"draft": draft})

    # ---------------- 纯读（P3 §3.2；零副作用） ----------------

    def inspect(self, profile_id: str, episode_id: str) -> PendingDraftOutcome:
        """纯读草稿并投影回执；**零副作用**（合同 §3.1/§3.2）。

        禁止：创建会话、绑定 scope、水合状态机、写存储、写命令缓存、推进版本、
        取 ``draft_lock``。删除状态观测故障（抛异常）绝不判成 deleting。
        """
        violations: List[str] = []
        for field, value in (("profile_id", profile_id), ("episode_id", episode_id)):
            if not value or not str(value).strip():
                violations.append(f"缺少 {field}（必填）")
            elif str(value) in ("default_profile", "default_episode"):
                violations.append(f"{field} 不得为默认占位作用域")
        if violations:
            return PendingDraftOutcome("validation_failed", {"violations": violations})

        # 第 2 步：删除状态观测（故障 → 未知，绝不判成 deleting）
        try:
            from app.core.workbench_record_service import episode_delete_status

            delete_status = episode_delete_status(profile_id, episode_id)
            delete_status_known = True
        except Exception:  # noqa: BLE001
            delete_status = None
            delete_status_known = False

        # 第 3 步：严格读（失败 → 503，绝不返回 absent）
        try:
            draft = self.store.get_pending_draft(profile_id, episode_id)
        except DraftReadError as e:
            return PendingDraftOutcome("persistence_failed", draft_read_error_body(e))

        scope = {"profile_id": profile_id, "episode_id": episode_id}

        # 第 4 步：精确 404 → absent（所有字段均出现）
        if draft is None:
            return PendingDraftOutcome("inspected", {
                "schema_version": INSPECT_SCHEMA_VERSION,
                "status": "absent",
                "scope": scope,
                "draft": None,
                "receipt": None,
                "restorable": False,
                "block_reason": None,
                "delete_status_known": delete_status_known,
            })

        # 第 5 步：投影回执 + 按优先级计算 restorable / block_reason
        try:
            draft = self._project_generation_time(draft)
        except Exception:
            return PendingDraftOutcome("persistence_failed", {"message": "建议生成时间证据读取失败", "error": {"code": "draft_read_failed"}})
        receipt = receipt_from_draft(draft, profile_id, episode_id)
        restorable = True
        block_reason: Optional[str] = None
        if draft.get("status") != DRAFT_STATUS:
            restorable, block_reason = False, "invalid_draft_status"
        elif not receipt_is_valid(receipt):
            restorable, block_reason = False, "invalid_receipt"
        elif delete_status_known and delete_status == "deleting":
            restorable, block_reason = False, "deleting"

        return PendingDraftOutcome("inspected", {
            "schema_version": INSPECT_SCHEMA_VERSION,
            "status": "present",
            "scope": scope,
            "draft": draft,
            "receipt": receipt,
            "restorable": restorable,
            "block_reason": block_reason,
            "delete_status_known": delete_status_known,
        })

    # ---------------- 显式恢复（P3 §3.3；唯一水合入口） ----------------

    def restore_explicit(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        """按回执显式恢复草稿；12 步固定求值顺序，先命中先返回（合同 §3.3）。

        与兼容 GET ``restore`` 的差别：必须持有回执三元组、校验会话纯净或严格同源、
        幂等缓存为模块级；命中同载荷仍复核公开草稿与删除状态。
        """
        violations = self._validate_restore_payload(payload)
        if violations:
            return PendingDraftOutcome("validation_failed", {"violations": violations})

        profile_id = str(payload["profile_id"])
        episode_id = str(payload["episode_id"])
        command_id = str(payload["command_id"]).strip()

        with _facade_draft_lock(profile_id, episode_id):
            return self._restore_explicit_locked(payload, profile_id, episode_id, command_id)

    @staticmethod
    def _validate_restore_payload(payload: Dict[str, Any]) -> List[str]:
        """字段固定、7 键必填、未知字段 422。"""
        violations: List[str] = []
        extra = sorted(set(payload) - set(_RESTORE_PAYLOAD_KEYS))
        if extra:
            violations.append(f"不允许的字段：{', '.join(extra)}")
        for field in ("command_id", "profile_id", "episode_id", "workflow_id", "expected_draft_id"):
            value = payload.get(field)
            if not value or not str(value).strip():
                violations.append(f"缺少 {field}（必填）")
        for field in ("profile_id", "episode_id"):
            value = payload.get(field)
            if value and str(value) in ("default_profile", "default_episode"):
                violations.append(f"{field} 不得为默认占位作用域")
        version = payload.get("expected_state_version")
        if version is None:
            violations.append("缺少 expected_state_version（必填）")
        elif not isinstance(version, int) or isinstance(version, bool):
            violations.append("expected_state_version 必须是整数")
        elif version < 1:
            violations.append("expected_state_version 必须 >= 1")
        if "expected_generation_id" not in payload:
            violations.append("缺少 expected_generation_id（必填，可为 null）")
        elif payload["expected_generation_id"] is not None and not isinstance(
            payload["expected_generation_id"], str
        ):
            violations.append("expected_generation_id 必须是字符串或 null")
        return violations

    def _restore_explicit_locked(
        self, payload: Dict[str, Any], profile_id: str, episode_id: str, command_id: str
    ) -> PendingDraftOutcome:
        payload_hash = _restore_payload_hash(payload)

        # 同命令异载荷立即拒绝；同载荷仍须经过作用域、删除和严格回读验证。
        cached = _restore_cache_lookup(profile_id, episode_id, command_id)
        if cached is not None and cached.get("payload_hash") != payload_hash:
            return PendingDraftOutcome("command_conflict", {
                "message": "同一 command_id 已用于不同载荷，本次恢复被拒绝",
                "error": {"code": "draft_command_conflict"},
            })

        sealed = sealed_round_outcome(profile_id, episode_id, str(payload["workflow_id"]), self.store)
        if sealed is not None:
            return sealed

        # 第 4 步：此步才允许创建会话
        session = self._session_of(payload)
        if session is None:
            return PendingDraftOutcome("validation_failed", {
                "violations": ["profile_id 与 episode_id 必须为有效作用域，禁止默认占位"],
            })

        # 第 5 步：区分“仅因流预建、尚未绑定真实归属且纯净无结果的空占位会话”与
        # “已绑定其他档案/病程、半绑定或已有结果的会话”。
        # 前者交由 _scope_conflict（allow_first_bind=True）完成首次绑定；后者严格返回 scope_conflict。
        from app.core.workbench_scope import is_placeholder_episode, is_placeholder_profile

        session_profile = getattr(session, "profile_id", None)
        session_episode = getattr(session, "episode_id", None)
        is_unscoped_placeholder = (
            getattr(session, "workflow_id", None) == payload["workflow_id"]
            and is_placeholder_profile(session_profile)
            and is_placeholder_episode(session_episode)
            and self._is_pristine(session)
        )
        if not is_unscoped_placeholder and any(
            getattr(session, key, None) != payload[key]
            for key in ("workflow_id", "profile_id", "episode_id")
        ):
            return PendingDraftOutcome("state_conflict", {
                "message": "当前会话归属不一致或无法证明，未绑定或覆盖",
                "error": {"code": "scope_conflict"},
            })
        scope_conflict = self._scope_conflict(session, payload)
        if scope_conflict is not None:
            return scope_conflict

        # 第 6 步：删除状态（观测故障放行，绝不判成删除中，也不新造错误码）
        try:
            from app.core.workbench_record_service import episode_delete_status

            delete_status = episode_delete_status(profile_id, episode_id)
        except Exception:  # noqa: BLE001
            delete_status = None
        if delete_status == "deleting":
            return PendingDraftOutcome("state_conflict", {
                "message": "该病程删除进行中，不得恢复草稿",
                "error": {"code": "deleting"},
            })

        # 第 7/8 步：严格读
        draft, read_failure = self._read_draft(profile_id, episode_id)
        if read_failure is not None:
            return read_failure
        if draft is None:
            return PendingDraftOutcome("not_found", {
                "message": "该病程没有待确认草稿",
                "error": {"code": "draft_absent"},
            })

        # 已删除墓碑与仍存在的草稿矛盾时不能恢复；精确 absent 仍由上一步返回。
        if delete_status in ("partial", "deleted"):
            return PendingDraftOutcome("state_conflict", {
                "message": "该病程已删除或删除未完成，不得恢复草稿",
                "error": {"code": "deleting"},
            })

        if (draft.get("profile_id") != profile_id or draft.get("episode_id") != episode_id
                or draft.get("workflow_id") != payload["workflow_id"]):
            return PendingDraftOutcome("state_conflict", {
                "message": "草稿归属不一致或无法证明，不得恢复",
                "error": {"code": "draft_ownership_conflict"},
            })

        try:
            draft = self._project_generation_time(draft)
        except Exception:
            return PendingDraftOutcome("persistence_failed", {"message": "建议生成时间证据读取失败", "error": {"code": "draft_read_failed"}})

        # 第 9 步：回执三元组校验
        receipt = receipt_from_draft(draft, profile_id, episode_id)
        expected_generation = payload.get("expected_generation_id")
        mismatch = (
            not receipt_is_valid(receipt)
            or isinstance(draft.get("state_version"), bool)
            or draft.get("draft_id") != payload["expected_draft_id"]
            or draft.get("state_version") != payload["expected_state_version"]
            or draft.get("generation_id") != expected_generation
        )
        if mismatch:
            return PendingDraftOutcome("state_conflict", {
                "message": "草稿回执已变化，请重新查看后再恢复",
                "error": {"code": "draft_receipt_mismatch"},
                "actual": {
                    "draft_id": draft.get("draft_id"),
                    "state_version": draft.get("state_version"),
                    "generation_id": draft.get("generation_id"),
                },
                "expected": {
                    "draft_id": payload["expected_draft_id"],
                    "state_version": payload["expected_state_version"],
                    "generation_id": expected_generation,
                },
            })

        # 第 10 步：草稿状态
        if draft.get("status") != DRAFT_STATUS:
            return PendingDraftOutcome("state_conflict", {
                "message": "草稿状态不是待终审态，不可恢复",
                "error": {"code": "invalid_draft_status"},
                "actual_status": draft.get("status"),
            })

        if cached is not None and not _draft_content_matches((cached.get("body") or {}).get("draft"), draft):
            return PendingDraftOutcome("state_conflict", {
                "message": "原恢复命令对应的草稿内容已变化，请重新查看后再恢复",
                "error": {"code": "draft_receipt_mismatch"},
            })

        # 第 11 步：纯净态可水合；同源现场仅复用，不执行覆盖或水合。
        # 进程级任务计数不能证明同源只读复用存在冲突。
        from app.core.activity_registry import activity_registry

        sm = session.state_machine
        pristine = self._is_pristine(session)
        reused_session = not pristine and self._session_matches_draft(session, draft)
        process_busy = activity_registry.is_busy() and not reused_session
        if process_busy or (not pristine and not reused_session):
            return PendingDraftOutcome("state_conflict", {
                "message": ("当前进程仍有任务进行中，未恢复草稿" if process_busy
                            else "当前接诊现场与草稿不一致，未覆盖"),
                "error": {"code": "session_not_pristine"},
                "actual_state": sm.current_state.value,
                "actual_version": sm.version,
                **({"busy_scope": "process"} if process_busy else {}),
            })

        # 第 12 步：只有纯净态才调用水合；同源现场零水合、零会话变更。
        if not reused_session and not self._hydrate_session(session, draft):
            return PendingDraftOutcome("state_conflict", {
                "message": "草稿记录的状态无法恢复到待确认态，未覆盖当前现场",
                "error": {"code": "hydrate_failed"},
                "actual_state": session.state_machine.current_state.value,
            })

        body = {
            "schema_version": RESTORE_SCHEMA_VERSION,
            "draft": draft,
            "receipt": receipt,
            "hydrated": True,
            "reused_session": reused_session,
            "session_state": session.state_machine.current_state.value,
            "session_version": int(draft["state_version"]),
            "workflow_id": str(payload["workflow_id"]),
        }
        if cached is not None:
            return PendingDraftOutcome("idempotent_replay", body)
        _restore_cache_store(profile_id, episode_id, command_id, payload_hash, body)
        return PendingDraftOutcome("restored", body)

    # ---------------- 弃用（§3.3 / §7.4） ----------------

    def discard(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        violations = _validate_payload(payload, require_version=True)
        if violations:
            return PendingDraftOutcome("validation_failed", {"violations": violations})
        with _facade_draft_lock(str(payload["profile_id"]), str(payload["episode_id"])):
            return self._discard_locked(payload)

    def _discard_locked(self, payload: Dict[str, Any]) -> PendingDraftOutcome:
        command_id = str(payload["command_id"]).strip()
        session = self._session_of(payload)
        if session is None:
            return PendingDraftOutcome(
                "validation_failed",
                {"violations": ["profile_id 与 episode_id 必须为有效作用域，禁止默认占位"]},
            )

        scope_conflict = self._scope_conflict(session, payload)
        if scope_conflict is not None:
            return scope_conflict

        sealed = sealed_round_outcome(session.profile_id, session.episode_id, str(payload["workflow_id"]), self.store)
        if sealed is not None:
            return sealed

        cache = self._command_cache(session)
        previous = cache.get(command_id)
        if previous is not None:
            body = dict(previous["body"])
            body["message"] = "命令已处理过，执行幂等重放"
            return PendingDraftOutcome("idempotent_replay", body)

        existing, read_failure = self._read_draft(session.profile_id, session.episode_id)
        if read_failure is not None:
            return read_failure
        if existing is not None and existing.get("workflow_id") != payload["workflow_id"]:
            return PendingDraftOutcome("state_conflict", {
                "message": "现有草稿归属其他工作流或归属无法证明，未修改草稿",
                "error": {"code": "draft_ownership_conflict"},
            })
        draft_id = payload.get("expected_draft_id")
        generation_id = payload.get("expected_generation_id", payload.get("generation_id"))
        if ("expected_generation_id" in payload and "generation_id" in payload
                and payload["expected_generation_id"] != payload["generation_id"]):
            return PendingDraftOutcome("state_conflict", {
                "message": "请求中的草稿代次不一致，未弃用",
                "error": {"code": "draft_ownership_conflict"},
            })
        if existing is not None:
            valid = lambda value: isinstance(value, str) and bool(value.strip())
            if (not (valid(draft_id) or valid(generation_id))
                    or (draft_id is not None and (not valid(draft_id) or draft_id != existing.get("draft_id")))
                    or (generation_id is not None and (not valid(generation_id) or generation_id != existing.get("generation_id")))
                    or ("expected_generation_id" in payload and payload["expected_generation_id"] != existing.get("generation_id"))):
                return PendingDraftOutcome("state_conflict", {
                    "message": "草稿身份不匹配或无法证明，未弃用",
                    "error": {"code": "draft_ownership_conflict"},
                })
        self._hydrate_session(session, existing) if existing else None

        sm = session.state_machine
        if sm.current_state not in _AWAITING_STATES:
            return self._remember(session, command_id, "state_conflict", {
                "message": f"状态冲突：当前状态 [{sm.current_state.value}] 不是待终审态，弃用被拒绝",
                "actual_state": sm.current_state.value,
            })
        expected_state = str(payload.get("expected_state") or "")
        if expected_state and expected_state != sm.current_state.value:
            return self._remember(session, command_id, "state_conflict", {
                "message": f"状态冲突：期望 [{expected_state}]，实际 [{sm.current_state.value}]",
                "expected_state": expected_state,
                "actual_state": sm.current_state.value,
            })
        base_version = (existing or {}).get("state_version") or sm.version
        if payload["expected_version"] != base_version:
            return self._remember(session, command_id, "state_conflict", {
                "message": "页面版本已过期，弃用被拒绝",
                "expected_version": payload["expected_version"],
                "actual_version": base_version,
            })
        payload_generation = payload.get("generation_id")
        existing_generation = (existing or {}).get("generation_id")
        if (
            payload_generation
            and existing_generation
            and payload_generation != existing_generation
        ):
            return self._remember(session, command_id, "state_conflict", {
                "message": "推演代次已变更，弃用被拒绝",
            })

        # 先删后端草稿（失败即整体失败，前端现场保留可重试，§3.3.6 / §7.4）
        try:
            cleanup = self.delete_owned(
                session.profile_id, session.episode_id, payload["workflow_id"],
                generation_id=generation_id, draft_id=draft_id,
            )
            if cleanup == "conflict":
                return PendingDraftOutcome("state_conflict", {
                    "message": "草稿身份无法证明，未弃用",
                    "error": {"code": "draft_ownership_conflict"},
                })
        except PersistenceFailureError as e:
            return PendingDraftOutcome(
                "persistence_failed", {"message": f"弃用未完成：{e}"}
            )

        # 清理当前推理产物与交流上下文；健康档案与事实事件不在本服务触碰范围
        session.last_result = None
        session.last_decision = None
        session.generation_id = None
        if hasattr(session, "consult_results"):
            session.consult_results = {}
        if hasattr(session, "consult_history"):
            session.consult_history = []

        # 待终审态 → 纯净可编辑态：复位为 DRAFT/v1（等价于白名单 AWAITING → DRAFT
        # 并归零版本），保留档案与事实，可重新推演；复位后 submitCommand 既有
        # expected_state=DRAFT / expected_version=1 口径无需任何特判（§3.3.4-5）。
        # 弃用请求自身的 expected_version 校验已在上方完成，此处复位不影响防陈旧语义：
        # 陈旧页面随后续 confirm（期望 AWAITING）会因状态不符被 409 拒绝。
        session.state_machine = EncounterStateMachine()
        sm = session.state_machine

        session.broadcast_event("prescription_discarded", {
            "message": "已弃用当前方剂，健康档案与四诊事实保留",
        })
        body = {
            "state": sm.current_state.value,
            "version": sm.version,
            "message": "已弃用当前方剂与草稿，返回第一阶段",
        }
        return self._remember(session, command_id, "discarded", body)
