"""Workflow scope binding and command admission."""

import json
import logging
from typing import Optional

from app.core.agent_gateway import ModelSeatFailure
from app.core.intake_flow import continue_intake_review, run_intake_chain
from app.core.workbench_scope import is_placeholder_episode, is_placeholder_profile
from app.core.ledger_writer import ledger_writer
from app.core.confirm_stage_service import ConfirmStageError, check_round_sealed
from app.domain import (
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
from app.storage.local_document_store import StorageError
from app.write_lock import serialized_write


from .journal import _wf
from .session_events import OrchestratorSession

logger = logging.getLogger("app.core.orchestrator")


class ScopeMixin:
    # ---------------- 统一响应构造 ----------------

    def _restore_pending_draft_for_confirm(
        self, session, req: ConfirmRequest,
    ) -> Optional[CommandResponse]:
        """重启后确认前水合持久草稿；只恢复，不绕过确认与终审。

        触发条件极窄：会话必须是新建的纯净 DRAFT/v1。已有会话（哪怕状态
        过期）不在这里改写；它继续交给正常状态校验。草稿的归属、代次与
        state_version 由 ``PendingDraftService.restore`` 自己核验。
        """
        sm = session.state_machine
        if sm.current_state is not EncounterState.DRAFT or sm.version != 1:
            return None
        try:
            from app.core.pending_draft_service import pending_draft_service

            outcome = pending_draft_service.restore(
                req.profile_id, req.episode_id, req.workflow_id
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "[Orchestrator] 重启后读取待确认草稿失败 workflow=%s: %s",
                req.workflow_id, exc, exc_info=True,
            )
            return self._persistence_failed(session, req, PersistenceFailureError(
                "重启后无法读取待确认草稿；未提交终审", queued=False))

        if outcome.result in ("restored", "no_active_draft"):
            # 无草稿时保持原行为：确认入口会给出 confirm_state_unavailable。
            return None
        if outcome.result == "persistence_failed":
            return self._persistence_failed(session, req, PersistenceFailureError(
                str(outcome.body.get("message") or "待确认草稿恢复失败；未提交终审"),
                queued=False,
            ))
        error = outcome.body.get("error") if isinstance(outcome.body, dict) else None
        code = str((error or {}).get("code") or "confirm_recovery_incomplete")
        message = str(
            (outcome.body or {}).get("message")
            or "待确认草稿未能恢复，未提交终审"
        )
        return self._stage_conflict(req, code, message)

    def _binding_conflict(self, session, req: ConfirmRequest) -> Optional[CommandResponse]:
        """只读比较会话已绑定的真实作用域，不触发首次绑定。

        用于存储读取之前的快速判定：已完成绑定后换绑 profile/episode 属于
        身份冲突，必须稳定回报 409，而不是因为后续依赖不可用变成 503。
        """
        profile = getattr(session, "profile_id", None)
        episode = getattr(session, "episode_id", None)
        mismatch = (
            (not is_placeholder_profile(profile) and str(profile) != str(req.profile_id))
            or (not is_placeholder_episode(episode) and str(episode) != str(req.episode_id))
        )
        if not mismatch:
            return None
        # 复用既有通用码：这是「workflow 已绑定其他档案」的守卫语义，
        # 不是 P4 凭证作用域不符（后者才是 confirm_stage_scope_mismatch）。
        return self._stage_conflict(
            req, "scope_conflict",
            "workflow 已绑定其他接诊作用域，不能在此归档",
        )

    @staticmethod
    def _conflict(session, req, err: StateTransitionError) -> CommandResponse:
        return CommandResponse(
            command_id=req.command_id, workflow_id=req.workflow_id,
            result=CommandStatus.STATE_CONFLICT,
            current_state=session.state_machine.current_state,
            current_version=session.state_machine.version,
            message=str(err),
            conflict=StateConflictDetail(
                expected_state=err.expected_state, actual_state=err.actual_state,
                expected_version=getattr(req, "expected_version", None),
                actual_version=session.state_machine.version, reason=str(err),
            ),
        )

    @staticmethod
    def _persistence_failed(session, req, err: Exception) -> CommandResponse:
        return CommandResponse(
            command_id=req.command_id, workflow_id=req.workflow_id,
            result=CommandStatus.PERSISTENCE_FAILED,
            current_state=session.state_machine.current_state,
            current_version=session.state_machine.version,
            message=f"持久化失败，流程未完成且可重试: {err}",
        )

    @staticmethod
    def check_scope(
        session: OrchestratorSession,
        profile_id: Optional[str] = None,
        episode_id: Optional[str] = None,
        command_id: str = "",
        workflow_id: str = "",
        *,
        allow_first_bind: bool = True,
    ) -> Optional[CommandResponse]:
        """统一作用域守卫（SPEC §6.6）：返回 None 表示放行，否则返回 409。

        语义与既有 ``_bind_scope`` 完全一致：
        - 占位作用域（None / 空串 / default_profile / default_episode）**不算已绑定**，
          首次携带真实作用域的请求可以正常绑定（B1 铸造后自然会收敛到真实 id）；
        - 已绑定真实作用域后不同 scope 一律 409 ``scope_conflict``，
          不清空会话、不重绑、不返回旧 ``last_result``；
        - 纯 SSE 预连接建立的空 scope **只允许首次补齐，且不得已有结果**：
          会话已有 ``last_result`` 时禁止再补齐绑定（否则等于把别的作用域结果
          挂到新 scope 上）。
        """

        def _conflict(message: str) -> CommandResponse:
            return CommandResponse(
                command_id=command_id, workflow_id=workflow_id,
                result=CommandStatus.STATE_CONFLICT,
                current_state=session.state_machine.current_state,
                current_version=session.state_machine.version,
                message=message,
                data={"error": {"code": "scope_conflict"}},
            )

        bound_profile = not is_placeholder_profile(session.profile_id)
        bound_episode = not is_placeholder_episode(session.episode_id)
        requested_profile = profile_id or None
        requested_episode = episode_id or None

        if requested_profile:
            if not bound_profile:
                # 空 scope 预连接：未产生结果才允许首次补齐
                if getattr(session, "last_result", None):
                    return _conflict("空作用域会话已产生结果，禁止补齐绑定其他健康档案")
                if not allow_first_bind:
                    return _conflict("该 workflow 尚未绑定作用域，本次请求不允许首次绑定")
                session.profile_id = requested_profile
            elif requested_profile != session.profile_id:
                return _conflict("workflow 已绑定其他健康档案，不能换绑")

        if requested_episode:
            if not bound_episode:
                if getattr(session, "last_result", None):
                    return _conflict("空作用域会话已产生结果，禁止补齐绑定其他病程")
                if not allow_first_bind:
                    return _conflict("该 workflow 尚未绑定作用域，本次请求不允许首次绑定")
                session.episode_id = requested_episode
            elif requested_episode != session.episode_id:
                return _conflict("workflow 已绑定其他病程，不能换绑")

        return None

    @staticmethod
    def _bind_scope(session: OrchestratorSession, cmd) -> Optional[CommandResponse]:
        """命令入口的作用域守卫：委托 ``check_scope``，放行后同步通道。

        默认占位（default_profile / default_episode）不算已绑定，
        因此首次携带真实作用域的请求能够正常绑定。
        """
        conflict = _wf("WorkflowOrchestrator", ScopeMixin).check_scope(
            session, cmd.profile_id, cmd.episode_id, cmd.command_id, cmd.workflow_id
        )
        if conflict is not None:
            return conflict
        session.channel = cmd.channel.value
        return None

    # ---------------- 命令 ----------------

    async def handle_command(self, cmd: CommandRequest) -> CommandResponse:
        # 输入格式错误必须先于档案屏障、会话恢复和配置快照读取。
        if cmd.encounter_type not in ("first_visit", "follow_up"):
            existing = self.sessions.get(cmd.workflow_id)
            sm = existing.state_machine if existing else EncounterStateMachine()
            return CommandResponse(
                command_id=cmd.command_id, workflow_id=cmd.workflow_id,
                result=CommandStatus.REJECTED, current_state=sm.current_state,
                current_version=sm.version,
                message="encounter_type 只允许 first_visit 或 follow_up",
                data={"error": {"code": "validation_failed", "field": "encounter_type"}},
            )
        session = self.get_or_create_session(cmd.workflow_id, cmd.profile_id, cmd.episode_id)

        scope_conflict = self.check_scope(
            session, cmd.profile_id, cmd.episode_id, cmd.command_id, cmd.workflow_id
        )
        if scope_conflict is not None:
            return scope_conflict
        if cmd.profile_id and cmd.episode_id:
            try:
                if _wf("check_round_sealed", check_round_sealed)(cmd.profile_id, cmd.episode_id, cmd.workflow_id, ledger=ledger_writer.store):
                    return self._stage_conflict(cmd, "ENCOUNTER_ALREADY_SEALED", "本轮分析已归档，仅可查看")
            except ConfirmStageError as exc:
                return self._stage_failure(cmd, exc, session=session)

        if session.intake_command_running:
            return self._stage_conflict(cmd, "workflow_busy", "本轮分析正在处理，请等待结果")

        if (cmd.profile_id and cmd.episode_id and cmd.encounter_type == "first_visit"
                and cmd.expected_state in (EncounterState.REVIEW_1, EncounterState.REVIEW_2)):
            from app.core.review_resume_service import review_resume_service, ReviewResumeConflict
            from app.storage.review_resume_store import ReviewResumeError
            from app.core.intake_flow import _review_request_payload
            from app.core.security import get_current_principal_id
            try:
                restored = review_resume_service.verify_and_begin(
                    cmd.profile_id, cmd.episode_id, cmd.command_id, cmd.workflow_id,
                    get_current_principal_id(), _review_request_payload(cmd),
                    cmd.expected_state.value, cmd.expected_version)
            except ReviewResumeConflict as exc:
                return self._stage_conflict(cmd, "review_retry_context_mismatch", str(exc))
            except ReviewResumeError as exc:
                return self._persistence_failed(session, cmd, exc)
            if restored is not None:
                record, snapshot = restored
                if record["state"] == "reviewed":
                    receipt = CommandResponse.model_validate(record["result"])
                    return receipt.model_copy(update={"result": CommandStatus.IDEMPOTENT_REPLAY})
                try:
                    continuation = review_resume_service.continuation(record, snapshot)
                    sm = session.state_machine
                    if sm.current_state is EncounterState.DRAFT and sm.version == 1:
                        sm._current_state = cmd.expected_state
                        sm._version = cmd.expected_version
                        sm._retry_count = int(cmd.expected_state is EncounterState.REVIEW_2)
                    if not continuation.is_current(session):
                        raise ReviewResumeConflict("当前分析状态已变化")
                    session.intake_review_retry = continuation
                    session.intake_command_running = True
                    session.active_review_resume = record
                    rev = cmd.input.get("input_revision") if isinstance(cmd.input, dict) else None
                    session.current_fact_revision = rev if type(rev) is int else None
                    try:
                        response = await continue_intake_review(session, cmd, continuation)
                        active_record = session.active_review_resume
                    finally:
                        session.intake_command_running = False
                        session.active_review_resume = None
                        session.current_invocation_id = None
                        session.current_fact_revision = None
                    if response.result is CommandStatus.MODEL_FAILED:
                        return response
                    review_resume_service.finish(active_record, response)
                    return response
                except ReviewResumeConflict as exc:
                    return self._stage_conflict(cmd, "review_retry_context_mismatch", str(exc))
                except Exception as exc:
                    logger.exception("审核恢复结果不可核验")
                    return self._persistence_failed(session, cmd, exc)

        replayed = self._replay(session, cmd)
        if replayed is not None:
            return replayed

        if session.intake_command_running:
            return self._stage_conflict(cmd, "workflow_busy", "本轮分析正在处理，请等待结果")

        # Failed runs leave the encounter in a reasoning/review stage. Only a
        # fresh draft command may restart; running and sealed guards ran above.
        if (cmd.expected_state is EncounterState.DRAFT
                and session.state_machine.current_state in {
                    EncounterState.REASONING_1, EncounterState.REASONING_2,
                    EncounterState.REVIEW_1, EncounterState.REVIEW_2,
                }):
            from app.core.analysis_runs import analysis_runs
            from app.core.security import get_current_principal_id
            head = analysis_runs.store.get(
                principal_id=get_current_principal_id(), profile_id=session.profile_id,
                episode_id=session.episode_id, workflow_id=cmd.workflow_id,
            )
            if (head and head['snapshot']['state'] in {'failed', 'failed_reasoning', 'failed_review'}
                    and head['command_id'] != cmd.command_id):
                sm = session.state_machine
                sm._current_state = EncounterState.DRAFT
                sm._version += 1
                sm._retry_count = 0
                session.intake_review_retry = None
                session.last_result = None
                cmd = cmd.model_copy(update={'expected_version': sm.version})

        try:
            session.state_machine.validate_expected_state(cmd.expected_state, cmd.expected_version)
        except StateTransitionError as e:
            return self._conflict(session, cmd, e)

        continuation = session.intake_review_retry
        if continuation is not None and not continuation.is_current(session):
            # 弃用等显式状态变化使旧审核续办点失效，不得复活旧候选。
            session.intake_review_retry = continuation = None
        if continuation is not None:
            scope_conflict = self.check_scope(
                session, cmd.profile_id, cmd.episode_id, cmd.command_id, cmd.workflow_id,
                allow_first_bind=False,
            )
            if scope_conflict is not None:
                return scope_conflict
            if not continuation.authorizes(session, cmd):
                return self._stage_conflict(cmd, "review_retry_context_mismatch", "须由原操作者使用同一接诊和最新版本继续审核")
            if not continuation.has_same_input(cmd):
                if (cmd.profile_id, cmd.episode_id) != (session.profile_id, session.episode_id):
                    return self._stage_conflict(cmd, "scope_conflict", "重新分析必须明确提供原接诊作用域")
                if cmd.command_id == continuation.scope["command_id"]:
                    return self._stage_conflict(cmd, "review_restart_requires_new_command", "修改接诊输入后须使用新命令重新分析")
                try:
                    from app.core.review_resume_service import review_resume_service
                    from app.core.security import get_current_principal_id
                    review_resume_service.invalidate_for_restart(
                        session.profile_id, session.episode_id, continuation.scope["command_id"],
                        get_current_principal_id())
                except Exception as exc:
                    return self._persistence_failed(session, cmd, exc)
                session.state_machine.restart_failed_review()
                session.intake_review_retry = continuation = None
                session.last_result = None
        else:
            scope_conflict = self._bind_scope(session, cmd)
            if scope_conflict is not None:
                return scope_conflict

        # 先占用再 await：同接诊的并发命令不会重复触发审核或重推。
        session.intake_command_running = True
        try:
            return await self._execute_intake_command(session, cmd, continuation)
        finally:
            session.intake_command_running = False

    async def _execute_intake_command(self, session, cmd, continuation) -> CommandResponse:
        rev = cmd.input.get("input_revision") if isinstance(cmd.input, dict) else None
        session.current_fact_revision = rev if type(rev) is int else None
        try:
            resp = (await continue_intake_review(session, cmd, continuation) if continuation is not None
                    else await run_intake_chain(session, cmd))
        except ModelSeatFailure as e:
            logger.error(f"[Orchestrator] ModelSeatFailure on command {cmd.command_id}: seat={e.seat}, cat={e.category}, reason={e.reason}", exc_info=True)
            # 模型席位失败：状态机不推进、已提交事实不丢、允许重试或更换模型
            # （PRD 第 7 节故障表现）。绝不能把失败伪装成推进成功。
            session.broadcast_event("error", {
                "error_type": "model_unavailable", "seat": e.seat,
                "category": e.category, "message": e.reason,
            })
            return CommandResponse(
                command_id=cmd.command_id, workflow_id=cmd.workflow_id,
                result=CommandStatus.MODEL_FAILED,
                current_state=session.state_machine.current_state,
                current_version=session.state_machine.version,
                invocation_id=session.current_invocation_id,
                message=f"模型席位 [{e.seat}] 调用失败（{e.category}），流程未推进且可重试：{e.reason}",
                data={"error_type": "model_unavailable", "seat": e.seat, "category": e.category},
            )
        except PersistenceFailureError as e:
            logger.error(f"[Orchestrator] PersistenceFailureError on command {cmd.command_id}: {e}", exc_info=True)
            return self._persistence_failed(session, cmd, e)
        except StateTransitionError as e:
            logger.error(f"[Orchestrator] StateTransitionError on command {cmd.command_id}: {e}", exc_info=True)
            return self._conflict(session, cmd, e)
        except StorageError:
            # 历史依赖失败交给 API 错误映射，不得冒充模型失败或返回旧候选。
            raise
        except Exception:
            logger.exception("[Orchestrator] 接诊发生非模型异常 command=%s", cmd.command_id)
            raise
        finally:
            session.current_invocation_id = None
            session.current_fact_revision = None

        self._persist_command(session, cmd.command_id, resp)
        if cmd.encounter_type == 'first_visit':
            self._complete_analysis_publish(session, resp)
        return resp

    @serialized_write
    def _complete_analysis_publish(self, session, response, *, follow_up_receipt_verified=False):
        from app.core.analysis_runs import analysis_runs, evidence_view, inference_view, review_view
        from app.core.security import get_current_principal_id
        from app.storage.deletion_local import read_bytes

        data = response.data or {}
        snapshot = data.get('analysis_run') or {}
        if snapshot.get('state') != 'publishing':
            return
        raw = read_bytes(self._journal_file)
        receipt = json.loads(raw).get(response.command_id) if raw else None
        if ((not follow_up_receipt_verified and (
                not receipt or receipt.get('profile_id') != session.profile_id
                or receipt.get('response') != response.model_dump(mode='json')))
                or session.generation_id != data.get('generation_id')
                or session.state_machine.version != response.current_version):
            return
        key = (get_current_principal_id(), snapshot['workflow_id'], snapshot['run_id'],
               snapshot['generation'], analysis_runs.epoch)
        record = analysis_runs.store.get(**analysis_runs.scopes[key], run_id=key[2])
        review = review_view(data['review'])
        risk_required = review.get('band') in {'amber', 'yellow', 'red'} or review.get('decision') == 'low_confidence'
        if not record.get('input_snapshot_id') or not record.get('input_digest'):
            return
        risk_required = risk_required or snapshot.get('retry_resolution') == 'kept' or response.current_state.value == 'LOW_CONFIDENCE_AWAITING_CONFIRMATION'
        risk_summary_version = None
        if risk_required:
            from app.domain.feedback import canonical_json_rfc8785, sha256_hex

            risk_summary_version = sha256_hex(canonical_json_rfc8785(dict(
                generation_id=data['generation_id'], reasoning_version=snapshot['reasoning']['reasoning_version'],
                review=review, retry_resolution=snapshot.get('retry_resolution'),
            )))
        pack = {field: data[field] for field in ('generation_id', 'draft_persisted', 'awaiting_state', 'encounter_scope')}
        pack.update(inference=inference_view(data['inference'], session.encounter_type), review=review,
                    evidence=evidence_view(data['evidence']))
        confirm = dict(generation_id=data['generation_id'], reasoning_version=snapshot['reasoning']['reasoning_version'],
                       review_version=review['review_version'], current_state=response.current_state.value,
                       current_version=response.current_version, input_snapshot_id=record['input_snapshot_id'],
                       input_digest=record['input_digest'], risk_ack_required=risk_required,
                       risk_summary_version=risk_summary_version)
        data['analysis_run'] = analysis_runs.complete_publish(key, dict(final_pack=pack, confirm=confirm),
                                                              broadcast=session.broadcast_event)
