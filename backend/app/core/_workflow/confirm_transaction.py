"""Confirmation admission, durable stages, and replay."""

import time
from typing import Any, Dict, Optional

from app.core.ledger_writer import ledger_writer
from app.core.confirm_stage_service import (
    ConfirmStageError,
    compute_request_hash,
    read_confirm_stage,
    read_confirm_occupancy,
    seal_stage,
    verify_stage_events,
    write_confirm_stage,
)
from app.domain import (
    CommandResponse,
    CommandStatus,
    ConfirmRequest,
    EncounterState,
    StateTransitionError,
)
from app.storage import PersistenceFailureError
from app.storage.openviking_client import OpenVikingError
from app.write_lock import serialized_write
from app.storage.profile_barrier import assert_profile_available

from .journal import _wf
from .session_events import OrchestratorSession


class ConfirmTransactionMixin:
    def _analysis_confirm_gate(self, req):
        from app.core.analysis_runs import analysis_runs
        from app.core.security import get_current_principal_id

        principal = get_current_principal_id()
        if not principal:
            return None
        scope = dict(principal_id=principal, profile_id=req.profile_id, episode_id=req.episode_id,
                     workflow_id=req.workflow_id)
        record = analysis_runs.store.get(**scope)
        if record is None:
            return 'review_not_ready' if getattr(req, 'run_id', None) else None
        snapshot = record['snapshot']
        if snapshot['state'] == 'blocked':
            review = snapshot.get('review') or {}
            return 'review_hard_stop' if 'hard_stop' in (review.get('decision'), review.get('review_action')) else 'review_blocked'
        if snapshot['state'] == 'cancelled' and snapshot.get('restore'):
            restore = snapshot['restore']
            record = analysis_runs.store.get(**scope, run_id=restore['run_id'])
            if not record or record['generation'] != restore['generation']:
                return 'review_not_ready'
            snapshot = record['snapshot']
            if (snapshot.get('ready') or {}).get('confirm', {}).get('generation_id') != restore['generation_id']:
                return 'review_not_ready'
        if snapshot['state'] != 'ready' or not snapshot.get('ready'):
            return 'review_not_ready'
        target = snapshot['ready']['confirm']
        fields = dict(run_id=snapshot['run_id'], generation=snapshot['generation'],
                      generation_id=target['generation_id'], target_reasoning_version=target['reasoning_version'],
                      target_review_version=target['review_version'], expected_state=target['current_state'],
                      expected_version=target['current_version'], input_snapshot_id=target['input_snapshot_id'],
                      input_digest=target['input_digest'])
        if any(getattr(req, name, None) != value for name, value in fields.items()):
            return 'stale_target'
        if target['risk_ack_required']:
            if not req.risk_ack or not (req.risk_ack_text or '').strip():
                return 'risk_ack_required'
            if req.risk_summary_version != target['risk_summary_version']:
                return 'risk_summary_changed'
        return None

    # ---------------- 操作者终审 ----------------

    async def handle_confirm(self, req: ConfirmRequest) -> CommandResponse:
        """同步全段持锁，避免 RLock 在异步让出期间被同线程重入。"""
        return self._handle_confirm_locked(req)

    @serialized_write
    def _handle_confirm_locked(self, req: ConfirmRequest) -> CommandResponse:
        """操作者终审：持久占用先行，保留凭证与 legacy 身份校验。"""
        if req.action not in ("confirm", "reject"):
            return self._stage_conflict(
                req, "validation_failed", "action 只允许 confirm/reject",
                result=CommandStatus.VALIDATION_FAILED,
            )

        # 终审的唯一键是完整三元 scope。缺任一项都不得进入占用/重放判定：
        # 共用守卫 check_scope 对「未声明项」跳过比较，若在此放行，等于让
        # 「不声明作用域」变成绕过作用的捷径（合同 §1.2 F1、§3 步 7）。
        if not (req.profile_id or "").strip() or not (req.episode_id or "").strip():
            return self._stage_conflict(
                req, "confirm_stage_scope_mismatch",
                "终审必须携带完整接诊作用域（profile_id / episode_id），拒绝按缺省作用域归档",
            )

        # 身份冲突必须优先于任何存储读取：会话已绑定真实作用域时，换绑请求
        # 应当立刻 409，不能被「占用检查依赖不可用」掩盖成 503（诊断语义倒置）。
        # 这里只做只读比较，不触发首次绑定，也不改会话。
        existing_session = self.sessions.get(req.workflow_id)
        if existing_session is not None:
            binding_conflict = self._binding_conflict(existing_session, req)
            if binding_conflict is not None:
                return binding_conflict

        from app.core.feedback_session_manager import FeedbackSessionError, feedback_session_manager
        if existing_session is None or getattr(existing_session, "encounter_type", None) == "follow_up":
            try:
                completed_stage = _wf("read_confirm_stage", read_confirm_stage)(req.profile_id, req.episode_id, req.command_id)
                if completed_stage is not None and completed_stage.get("phase") == "completed":
                    return self._confirm_stage_path(req)
                if getattr(feedback_session_manager, "has_active_execution_edit", lambda *_: False)(
                    req.profile_id, req.episode_id, req.workflow_id
                ):
                    return self._stage_conflict(req, "execution_edit_busy", "执行情况正在更新，请稍后再确认")
            except (FeedbackSessionError, ConfirmStageError) as exc:
                return self._stage_failure(req, exc, session=existing_session)

        try:
            _wf("assert_profile_available", assert_profile_available)(req.profile_id)
            stage_commands, event_commands = _wf("read_confirm_occupancy", read_confirm_occupancy)(
                req.profile_id or "", req.episode_id or "", req.workflow_id
            )
            if (stage_commands | event_commands) - {req.command_id}:
                existing = self.sessions.get(req.workflow_id)
                state = existing.state_machine.current_state if existing else None
                version = existing.state_machine.version if existing else None
                # 已真正结案时按终态播报；占用但未结案（如确认已落账、结案失败）
                # 用专用码，绝不能复用 confirm_state_unavailable 谎报「已结案」。
                if state is EncounterState.CLOSED:
                    return self._stage_conflict(
                        req, "confirm_state_unavailable",
                        "当前接诊已结案，无需再次归档", state=state, version=version,
                    )
                return self._stage_conflict(
                    req, "confirm_transaction_occupied",
                    "该接诊已有终审事务在进行（可能已落账但未结案），请先核验归档状态，勿重复提交",
                    state=state, version=version,
                )
            # 步 2–6：同命令仍须验证凭证 scope/action/hash；续办异常如实失败。
            staged = self._confirm_stage_path(req)
            if staged is not None:
                return staged
            if req.command_id in event_commands:
                return self._stage_conflict(
                    req, "confirm_recovery_incomplete", "终审已落账但阶段凭证缺失，需人工核验"
                )
        except ConfirmStageError as exc:
            return self._stage_failure(req, exc, session=self.sessions.get(req.workflow_id))
        except PersistenceFailureError as exc:
            return self._persistence_failed(
                self.get_or_create_session(req.workflow_id, req.profile_id, req.episode_id), req, exc
            )

        # 步 7：legacy 重放——**先**校验 scope，绝不允许仅凭 command_id 回旧结果（修正 F1）。
        #
        # 关键顺序：此步只读**既有**会话，绝不以请求参数铸造会话。原实现先
        # `get_or_create_session(req.workflow_id, req.profile_id, ...)` 再比对，
        # 而会话构造会用请求值直接赋 profile_id/episode_id，使 `bound_profile`
        # 立即为真、`allow_first_bind=False` 形同虚设——重启后仅凭
        # command_id + workflow_id 即可拿到旧结果，并把该 workflow 绑到任意档案。
        previous = self._persisted_commands.get(req.command_id)
        if previous is not None:
            existing = self.sessions.get(req.workflow_id)
            if existing is None or str(previous.workflow_id) != str(req.workflow_id):
                return self._stage_conflict(
                    req, "legacy_replay_scope_unverifiable",
                    "该命令的既有结果无法证明属于当前作用域，未执行重放",
                )
            scope_conflict = self.check_scope(
                existing, req.profile_id, req.episode_id, req.command_id, req.workflow_id,
                allow_first_bind=False,
            )
            if scope_conflict is not None:
                return self._stage_conflict(
                    req, "legacy_replay_scope_unverifiable",
                    "该命令的既有结果无法证明属于当前作用域，未执行重放",
                )
            return previous.model_copy(update={
                "result": CommandStatus.IDEMPOTENT_REPLAY,
                "message": f"命令 [{req.command_id}] 已处理过，执行幂等重放",
            })

        if req.action == 'confirm':
            code = self._analysis_confirm_gate(req)
            if code:
                return self._stage_conflict(req, code, '本轮归档条件尚未满足')

        session = self.get_or_create_session(req.workflow_id, req.profile_id, req.episode_id)

        # 步 8：正常执行
        scope_conflict = self.check_scope(
            session, req.profile_id, req.episode_id, req.command_id, req.workflow_id
        )
        if scope_conflict is not None:
            return scope_conflict

        # 重启恢复：进程重启后会话是纯净 DRAFT/v1，但持久草稿仍记录着
        # AWAITING_OPERATOR_CONFIRMATION 与真实 state_version。确认前必须先
        # 用同一草稿把待终审现场水合回来，否则会误报 confirm_state_unavailable，
        # 并把一份完整、可归档的分析说成“已变更或已重新开始”。
        # 只对纯净会话执行；已在运行的会话绝不覆盖。
        restore_conflict = self._restore_pending_draft_for_confirm(session, req)
        if restore_conflict is not None:
            return restore_conflict

        # E1a：确认/否决只允许从两个待确认态发起（合同 §3.1）。
        # 必须早于 validate_expected_state：新命令命中已结案会话时应固定回报
        # confirm_state_unavailable，而不是笼统的「期望状态不符」。
        sm = session.state_machine
        if sm.current_state not in _wf("_CONFIRM_ALLOWED_STATES", self._CONFIRM_ALLOWED_STATES):
            return CommandResponse(
                command_id=req.command_id, workflow_id=req.workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=sm.current_state, current_version=sm.version,
                message="当前接诊已不在待确认态，无法再次归档",
                data={"error": {"code": "confirm_state_unavailable"},
                      "current_state": sm.current_state.value},
            )

        try:
            session.state_machine.validate_expected_state(req.expected_state, req.expected_version)
        except StateTransitionError as e:
            return self._conflict(session, req, e)

        from app.core.analysis_invalidation import InvalidationError, analysis_invalidation_service
        if req.action == "confirm":
            try:
                candidate_input = (session.last_result or {}).get("analysis_input") or {}
                if req.input_snapshot_id or candidate_input.get("input_snapshot_id"):
                    if req.input_snapshot_id:
                        if candidate_input.get("input_snapshot_id") != req.input_snapshot_id or candidate_input.get("input_digest") != req.input_digest:
                            return self._stage_conflict(req, "stale_analysis_input", "候选冻结输入标识不匹配")
                        invalidated = analysis_invalidation_service.read(
                            req.input_snapshot_id, req.profile_id, req.episode_id, req.workflow_id)
                    else:
                        invalidated = analysis_invalidation_service.read(
                            candidate_input["input_snapshot_id"], req.profile_id, req.episode_id, req.workflow_id)
                else:
                    inference = (session.last_result or {}).get("inference") or {}
                    ref = inference.get("_ledger_ref") if isinstance(inference, dict) else None
                    ref = ref if isinstance(ref, dict) else {}
                    reasoning_version = req.target_reasoning_version
                    if reasoning_version is None:
                        reasoning_version = ref.get("reasoning_round")
                    review_version = req.target_review_version
                    if review_version is None:
                        review_version = ref.get("review_version")
                    if type(reasoning_version) is int and type(review_version) is int:
                        invalidated = analysis_invalidation_service.find_for_candidate(
                            {"profile_id": req.profile_id, "episode_id": req.episode_id,
                             "workflow_id": req.workflow_id},
                            reasoning_version, review_version,
                        )
                    else:
                        invalidated = None
                if invalidated is not None:
                    return self._stage_conflict(req, "stale_analysis_input", "候选已作废，禁止采纳")
            except InvalidationError as exc:
                return CommandResponse(
                    command_id=req.command_id, workflow_id=req.workflow_id,
                    result=CommandStatus.PERSISTENCE_FAILED,
                    current_state=session.state_machine.current_state,
                    current_version=session.state_machine.version,
                    message=exc.message, data={"error": {"code": exc.code}},
                )

        try:
            resp = self._apply_operator_decision(session, req)
        except ConfirmStageError as e:
            return self._stage_failure(req, e, session=session)
        except OpenVikingError as e:
            return self._persistence_failed(session, req, PersistenceFailureError(
                "归档关联无法核验；未提交终审", queued=False))
        except PersistenceFailureError as e:
            return self._persistence_failed(session, req, e)
        except StateTransitionError as e:
            return self._conflict(session, req, e)

        if resp.result is CommandStatus.ACCEPTED:
            self._persist_command(session, req.command_id, resp)
        return resp

    # ---------------- P4 阶段凭证（凭证优先路径） ----------------

    def _confirm_stage_path(self, req: ConfirmRequest) -> Optional[CommandResponse]:
        """步 2–6：凭证存在时按凭证分流；无凭证返回 None。"""
        try:
            stage = _wf("read_confirm_stage", read_confirm_stage)(
                req.profile_id or "", req.episode_id or "", req.command_id
            )
        except ConfirmStageError as e:
            return self._stage_failure(req, e)
        if stage is None:
            return None
        if (
            str(stage.get("workflow_id")) != str(req.workflow_id)
            or str(stage.get("profile_id")) != str(req.profile_id or "")
            or str(stage.get("episode_id")) != str(req.episode_id or "")
            or str(stage.get("action")) != str(req.action)
        ):
            return self._stage_conflict(
                req, "confirm_stage_scope_mismatch", "阶段凭证作用域与本次请求不一致"
            )
        try:
            expected_hash = compute_request_hash(req)
        except Exception as e:  # noqa: BLE001
            return self._stage_failure(
                req, ConfirmStageError("confirm_stage_corrupt", f"请求摘要无法计算: {e}")
            )
        if str(stage.get("request_hash")) != expected_hash:
            return self._stage_conflict(
                req, "confirm_command_conflict",
                "同一命令已用于不同载荷，本次请求被拒绝",
                result=CommandStatus.COMMAND_CONFLICT,
            )
        verify_stage_events(stage)
        if stage.get("phase") == "completed":
            return self._replay_from_stage(req, stage)
        return self._resume_from_stage(req, stage)

    def _stage_failure(
        self, req: ConfirmRequest, exc: ConfirmStageError, session=None
    ) -> CommandResponse:
        """阶段凭证不可读/不可写 → 503；不重放、不写账、不改状态。"""
        state = session.state_machine.current_state if session is not None else EncounterState.DRAFT
        version = session.state_machine.version if session is not None else 1
        data: Dict[str, Any] = {"error": {"code": exc.code, "message": str(exc)}}
        if exc.code == "confirm_stage_corrupt":
            data["recovery_hint"] = "credential_corrupt_manual_review"
        return CommandResponse(
            command_id=req.command_id,
            workflow_id=req.workflow_id,
            result=CommandStatus.PERSISTENCE_FAILED,
            current_state=state,
            current_version=version,
            message="归档凭证状态不可核验，需人工核验后再决定",
            data=data,
        )

    def _stage_conflict(
        self,
        req: ConfirmRequest,
        code: str,
        message: str,
        *,
        result: CommandStatus = CommandStatus.STATE_CONFLICT,
        state=None,
        version: Optional[int] = None,
    ) -> CommandResponse:
        # 顶层状态是权威值（合同 §3.4）：调用方未显式给出时按既有会话回填。
        # 否则「已绑定 AWAITING/5」的现场会被谎报成 DRAFT/1，误导操作者与排障。
        if state is None:
            existing = self.sessions.get(req.workflow_id)
            if existing is not None:
                state = existing.state_machine.current_state
                if version is None:
                    version = existing.state_machine.version
        state = state or EncounterState.DRAFT
        return CommandResponse(
            command_id=req.command_id,
            workflow_id=req.workflow_id,
            result=result,
            current_state=state,
            current_version=int(version if version is not None else 1),
            message=message,
            data={"error": {"code": code}, "current_state": state.value},
        )

    def _replay_from_stage(self, req: ConfirmRequest, stage: Dict[str, Any]) -> CommandResponse:
        """步 5：已完成凭证的幂等重放；顺带重试未完成的后处理（§5.2）。"""
        stage = self._retry_postprocess(stage)
        return CommandResponse(
            command_id=req.command_id,
            workflow_id=req.workflow_id,
            result=CommandStatus.IDEMPOTENT_REPLAY,
            current_state=EncounterState.CLOSED,
            current_version=int(stage["closed_version"]),
            invocation_id=stage.get("invocation_id"),
            message=f"命令 [{req.command_id}] 已处理过，执行幂等重放",
            data={
                "archived_state": (
                    stage.get("final_state") if stage.get("action") == "confirm" else None
                ),
                "recovered": False,
                "pending_cleanup": bool(stage.get("pending_cleanup")),
                "projection_rebuild_required": bool(stage.get("projection_rebuild_required")),
            },
            timestamp=int(stage.get("updated_at") or time.time()),
        )

    def _resume_from_stage(self, req: ConfirmRequest, stage: Dict[str, Any]) -> CommandResponse:
        """步 6：按 phase 向前续办（§4）。"""
        session = self.get_or_create_session(req.workflow_id, req.profile_id, req.episode_id)
        sm = session.state_machine
        closed_version = int(stage["closed_version"])
        entry_version = int(stage["entry_version"])

        if not (
            (sm.current_state is EncounterState.CLOSED and sm.version == closed_version)
            or (sm.current_state is EncounterState.DRAFT and sm.version == 1)
            or (sm.current_state in _wf("_CONFIRM_ALLOWED_STATES", self._CONFIRM_ALLOWED_STATES) and sm.version == entry_version)
        ):
            return self._stage_conflict(
                req,
                "confirm_recovery_incomplete",
                "当前接诊现场与归档凭证不一致，未覆盖现场",
                state=sm.current_state,
                version=sm.version,
            )

        phase = str(stage.get("phase"))
        if phase == "prepared":
            stage = self._stage_write_decision(session, stage)
            phase = "decision_recorded"
        if phase == "decision_recorded":
            stage = self._stage_write_closure(session, stage)
            phase = "closure_recorded"
        if phase == "closure_recorded":
            sm.restore_closed(EncounterState.CLOSED, closed_version)
            stage = self._stage_postprocess(session, stage)
        return self._accepted_confirm_response(req, session, stage, recovered=True)

    def _stage_write_closure(self, session, stage: Dict[str, Any]) -> Dict[str, Any]:
        """E6：写结案事件并一次性把内存置为终态（`closed_version` 已在 E2 算出）。"""
        ledger_writer.record_case_closed(
            workflow_id=stage["workflow_id"],
            profile_id=stage["profile_id"],
            episode_id=stage["episode_id"],
            command_id=stage["command_id"],
            invocation_id=stage["invocation_id"],
            final_state=stage["final_state"],
            archived_with_risk=bool(stage["archived_with_risk"]),
            confirm_stage_time=stage["created_at"] * 1000,
        )
        from app.storage.profile_store import (
            ARCHIVE_STATE_ARCHIVED,
            ARCHIVE_STATE_UNFINISHED,
            operator_profile_store,
        )
        operator_profile_store.set_archive_state(
            stage["profile_id"],
            ARCHIVE_STATE_ARCHIVED if stage["action"] == "confirm" else ARCHIVE_STATE_UNFINISHED,
        )
        session.state_machine.restore_closed(
            EncounterState.CLOSED, int(stage["closed_version"])
        )
        updated = seal_stage({**stage, "phase": "closure_recorded", "updated_at": int(time.time())})
        write_confirm_stage(updated)
        return updated

    def _accepted_confirm_response(
        self, req: ConfirmRequest, session, stage: Dict[str, Any], *, recovered: bool
    ) -> CommandResponse:
        confirmed = stage.get("action") == "confirm"
        is_low = bool(stage.get("archived_with_risk"))
        session.broadcast_event("final_prescription", {
            "status": "archived_and_closed" if confirmed else "rejected_and_closed",
            "archived_with_risk": is_low,
        })
        return CommandResponse(
            command_id=req.command_id,
            workflow_id=req.workflow_id,
            result=CommandStatus.ACCEPTED,
            current_state=session.state_machine.current_state,
            current_version=session.state_machine.version,
            invocation_id=stage.get("invocation_id"),
            message="操作者已终审确认并归档" if confirmed else "操作者已否决本轮方案",
            data={
                "archived_state": stage.get("final_state") if confirmed else None,
                "recovered": recovered,
                "pending_cleanup": bool(stage.get("pending_cleanup")),
                "projection_rebuild_required": bool(stage.get("projection_rebuild_required")),
            },
        )

    @staticmethod
    def _review_status_of(session: OrchestratorSession) -> str:
        """只依据会话当前候选判断审核状态；归档另行严格核验其账本引用。"""
        # 门禁只认当前候选，不能由更旧的可变草稿覆盖。
        result = session.last_result or {}
        status = result.get("review_status") or ((result.get("review") or {}).get("review_status"))
        if status:
            return str(status)
        review = result.get("review") or {}
        if review:
            if review.get("review_action") == "hard_stop" or review.get("decision") == "hard_stop":
                return "blocked"
            return "completed"
        return "pending"
