"""Coordination of follow-up admission, completed replay, and invocation records."""

import logging
import os
import time

from fastapi.responses import JSONResponse

from app.api.http_helpers import _HTTP_STATUS, ep
from app.core.feedback_session_manager import FeedbackSessionError, feedback_session_manager
from app.core.follow_up_admission import AdmissionConflict, follow_up_admission_store
from app.core.orchestrator import orchestrator
from app.core.profile_command_service import ProfileCommandError
from app.domain import CommandResponse, CommandStatus
from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    operator_profile_store,
)
from app.write_lock import SIDECAR_WRITE_LOCK


logger = logging.getLogger('app.api.endpoints')

def _follow_up_request_hash(cmd, session_id):
    return sha256_hex(canonical_json_rfc8785({
        "method": "POST", "route": "/api/v1/workbench/command",
        "scope": {"profile_id": cmd.profile_id, "episode_id": cmd.episode_id,
                  "workflow_id": cmd.workflow_id, "session_id": session_id},
        "body": cmd.model_dump(mode="json", exclude_unset=True),
    }))


def _follow_up_recovery_identity():
    from app.core.security import get_current_principal_id
    principal = get_current_principal_id()
    if not isinstance(principal, str) or not principal:
        raise FeedbackSessionError("当前可信认证主体不可证明", "dependency_unready", 503)
    return {"principal_id": principal,
            "identity_fingerprint": ep('feedback_session_manager', feedback_session_manager).get_current_identity_fingerprint(),
            "storage_root": ep('follow_up_admission_store', follow_up_admission_store).uri.user_root}


def _read_completed_follow_up(cmd):
    """已受理命令只读重放；缺证据时绝不回落内存冻结或重新计算。"""
    # AST-isolated callers supply stand-ins in the function globals.
    lookup = globals().get('ep', lambda _name, default: default)
    from app.storage.profile_barrier import assert_profile_available
    assert_profile_available(cmd.profile_id)
    identity = lookup('_follow_up_recovery_identity', _follow_up_recovery_identity)()
    record = lookup('follow_up_admission_store', follow_up_admission_store).read_admission(cmd.command_id)
    if record is None:
        if cmd.command_id in lookup('orchestrator', orchestrator)._persisted_commands:
            raise FeedbackSessionError("结果日志缺少可核验受理绑定，须核验", "recovery_verification_required")
        return None
    binding = record.get("recovery_binding")
    if not isinstance(binding, dict):
        raise FeedbackSessionError("旧受理记录缺少可信身份与完整冻结副本，须核验", "recovery_verification_required")
    if any(binding.get(k) != value for k, value in identity.items()):
        raise FeedbackSessionError("受理记录不属于当前身份或存储作用域", "scope_not_found", 404)
    if any(record.get(k) != getattr(cmd, k) for k in ("command_id", "profile_id", "episode_id", "workflow_id")):
        raise FeedbackSessionError("受理记录作用域不匹配", "scope_not_found", 404)
    lookup('feedback_session_manager', feedback_session_manager)._read_scope("profile", cmd.profile_id, cmd.profile_id)
    try:
        lookup('feedback_session_manager', feedback_session_manager)._read_scope("episode", cmd.profile_id, cmd.episode_id)
    except FeedbackSessionError as exc:
        if exc.code == "scope_not_found":
            raise FeedbackSessionError("已受理命令的目标病程不可证明，须核验", "recovery_verification_required") from exc
        raise
    if (record.get("request_hash") != lookup('_follow_up_request_hash', _follow_up_request_hash)(cmd, record.get("session_id"))
            or binding.get("request_body") != cmd.model_dump(mode="json", exclude_unset=True)):
        raise FeedbackSessionError("同命令已受理不同请求", "command_conflict")
    from app.domain.feedback import FeedbackFrozenInputModel
    try:
        frozen_data = binding["frozen_input"]
        frozen = FeedbackFrozenInputModel.model_validate(frozen_data)
        if ("source_revision" not in record or "source_revision" not in frozen_data
                or "source_revision" not in frozen_data.get("receipt", {})):
            raise ValueError("缺少来源基准")
        source_revision = frozen_data["source_revision"]
        if (record["source_revision"] != source_revision
                or frozen_data["receipt"]["source_revision"] != source_revision
                or (frozen.input.source_episode_id is None) != (source_revision is None)
                or source_revision is not None and (
                    source_revision.get("profile_id") != frozen.profile_id
                    or source_revision.get("episode_id") != frozen.input.source_episode_id)):
            raise ValueError("来源基准不一致")
        valid = (binding["frozen_sha256"] == sha256_hex(canonical_json_rfc8785(frozen_data))
                 and frozen.identity_fingerprint == identity["identity_fingerprint"]
                 and all(getattr(frozen, k) == record.get(k) for k in ("session_id", "profile_id", "episode_id", "workflow_id"))
                 and record.get("frozen_input_ref") == cmd.frozen_input_ref
                 and frozen.input_snapshot_id == cmd.frozen_input_ref["input_snapshot_id"]
                 and frozen.receipt.receipt_id == cmd.frozen_input_ref["confirmation_receipt_id"]
                 and frozen.fact_envelope_hash == cmd.frozen_input_ref["fact_envelope_hash"])
        terminal = lookup('follow_up_admission_store', follow_up_admission_store).read_terminal(cmd.command_id)
        if not valid or not terminal:
            raise ValueError("缺少可信完成记录")
        body = terminal["response_body"]
        response = CommandResponse.model_validate(body)
        journal = lookup('orchestrator', orchestrator)._persisted_commands.get(cmd.command_id)
        if (terminal.get("schema_version") != "follow_up_terminal.v1"
                or terminal.get("command_id") != cmd.command_id
                or terminal.get("response_sha256") != sha256_hex(canonical_json_rfc8785({
                    "status": terminal["response_status"], "body": body}))
                or terminal.get("admission_sha256") != sha256_hex(canonical_json_rfc8785(record))
                or response.command_id != cmd.command_id or response.workflow_id != cmd.workflow_id
                or response.result != CommandStatus.ACCEPTED
                or terminal["response_status"] != lookup('_HTTP_STATUS', _HTTP_STATUS).get(response.result, 200)
                or journal is None or journal.model_dump(mode="json") != body):
            raise ValueError("完成记录与受理或结果日志不一致")
    except (KeyError, ValueError, TypeError):
        raise FeedbackSessionError("受理后阶段或原响应不可证明，须核验；禁止重新调用模型", "recovery_verification_required")
    return JSONResponse(status_code=terminal["response_status"], content=body)


def _read_completed_follow_up_locked(cmd):
    with ep('SIDECAR_WRITE_LOCK', SIDECAR_WRITE_LOCK):
        response = ep('_read_completed_follow_up', _read_completed_follow_up)(cmd)
        if response is not None:
            from app.core.episode_history_service import EpisodeHistoryService
            from app.storage.fact_ledger_store import FactLedgerStore
            from app.domain.enums import EventType
            history = EpisodeHistoryService(
                ledger_store=FactLedgerStore(ep('operator_profile_store', operator_profile_store).client, ep('operator_profile_store', operator_profile_store).uri),
                profile_store=ep('operator_profile_store', operator_profile_store))
            events = history.get_events_strict(cmd.profile_id, cmd.episode_id)
            if any(e.workflow_id == cmd.workflow_id and e.event_type == EventType.CASE_CLOSED for e in events):
                raise FeedbackSessionError("该次分析已归档，请新起独立交流继续复诊", "workflow_closed", 409)
        return response


def _reconcile_promoted_from_admission(cmd):
    """同一 promote 命令重放时，补齐“分析已受理但会话未标记”的落点。

    不重新计算、不重新调用模型；只复用持久终态中的真实运行标识。
    """
    admission = ep('follow_up_admission_store', follow_up_admission_store).read_admission(cmd.command_id)
    terminal = ep('follow_up_admission_store', follow_up_admission_store).read_terminal(cmd.command_id)
    if not admission or not terminal:
        return
    body = terminal.get("response_body") or {}
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    run_id = body.get("run_id") or data.get("run_id") or body.get("invocation_id") or data.get("invocation_id")
    if not run_id:
        raise FeedbackSessionError(
            "分析已受理但缺少可证明的运行标识，须核验；禁止重新计算",
            "recovery_verification_required",
        )
    ep('feedback_session_manager', feedback_session_manager).mark_promoted(admission["session_id"], cmd.command_id, run_id)


def _ensure_invocation_recorded(cmd) -> None:
    """终态重放时补齐运行记录。

    上一轮可能在「终态已固定、运行标识未登记」之间被真实终止；重放必须让该
    run_id 仍可公开回读，而不是永久缺失。登记本身按 run_id create-only 幂等，
    因此正常重放不会产生第二条记录。
    """
    admission = ep('follow_up_admission_store', follow_up_admission_store).read_admission(cmd.command_id)
    terminal = ep('follow_up_admission_store', follow_up_admission_store).read_terminal(cmd.command_id)
    if not admission or not terminal:
        raise FeedbackSessionError(
            "缺少受理存根或固定终态，运行标识无法核验", "recovery_verification_required", 409,
        )
    ep('_record_invocation', _record_invocation)(cmd, terminal.get("response_body") or {}, admission.get("session_id"))


def _record_invocation(cmd, response_body: dict, session_id):
    """把已受理命令的独立运行标识登记为持久实体（ENG-OP-001）。

    同命令重放不新建第二条：先按 command_id 回查，命中即复用原 run_id。
    返回登记记录；登记失败抛 OpenVikingError，由调用方决定语义。
    """
    from app.core.invocation_registry import invocation_store

    # 同命令重放由持久终态/命令存根在上游短路，不会进入本函数；
    # 因此正常路径不做全目录回查（避免随运行数增长的全量枚举）。
    data = response_body.get("data") if isinstance(response_body.get("data"), dict) else {}
    run_id = (response_body.get("invocation_id") or data.get("invocation_id")
              or response_body.get("run_id") or data.get("run_id"))
    if not run_id:
        raise FeedbackSessionError(
            "分析已受理但缺少可证明的运行标识，须核验；禁止重新计算",
            "recovery_verification_required",
        )
    return ep('invocation_store', invocation_store).record(
        run_id=run_id, command_id=cmd.command_id, session_id=session_id,
        workflow_id=response_body.get("workflow_id") or cmd.workflow_id,
        profile_id=cmd.profile_id, episode_id=cmd.episode_id,
        encounter_type=cmd.encounter_type, created_at=int(time.time() * 1000),
    )


def _admit_follow_up_locked(cmd):
    """单机跨进程串行核验冻结作用域、持久受理及目标发布。"""
    # AST-isolated callers supply stand-ins in the function globals.
    lookup = globals().get('ep', lambda _name, default: default)
    from app.write_lock import cross_process_lock
    with lookup('SIDECAR_WRITE_LOCK', SIDECAR_WRITE_LOCK), cross_process_lock():
        replay = lookup('_read_completed_follow_up', _read_completed_follow_up)(cmd)
        if replay is not None:
            lookup('_reconcile_promoted_from_admission', _reconcile_promoted_from_admission)(cmd)
            return replay
        validator = getattr(lookup('feedback_session_manager', feedback_session_manager), "validate_frozen_command", None)
        if validator is None:
            raise FeedbackSessionError("完整冻结命令核验接口未就绪", "dependency_unready", 503)
        frozen = validator(cmd)
        if not cmd.profile_id or not cmd.episode_id:
            raise FeedbackSessionError("复诊命令必须携带档案与病程 ID", "validation_failed", 422)
        if frozen.scope_choice == "new_episode":
            checker = lookup('feedback_session_manager', feedback_session_manager)._new_episode_target_checker
            if checker is None:
                raise FeedbackSessionError("无法核验预留病程是否已占用", "dependency_unready", 503)
            try:
                checker(cmd.profile_id, cmd.episode_id)
            except FeedbackSessionError:
                raise
            except OpenVikingError as exc:
                if exc.code in ("workflow_busy", "recovery_verification_required", "episode_id_conflict"):
                    raise FeedbackSessionError("预留病程占用状态不可证", exc.code, 409) from exc
                raise FeedbackSessionError("预留病程占用状态不可证", "dependency_unready", 503) from exc
            except Exception as exc:
                raise FeedbackSessionError("预留病程占用状态不可证", "dependency_unready", 503) from exc
        else:
            lookup('feedback_session_manager', feedback_session_manager)._read_scope("episode", cmd.profile_id, cmd.episode_id)
        recovery_binding = lookup('_follow_up_recovery_identity', _follow_up_recovery_identity)()
        if recovery_binding["identity_fingerprint"] != frozen.identity_fingerprint:
            raise FeedbackSessionError("冻结后存储身份已变化", "scope_revision_changed")
        frozen_data = frozen.model_dump(mode="json", exclude_unset=True)
        if ("source_revision" not in frozen_data
                or "source_revision" not in frozen_data.get("receipt", {})
                or frozen_data["source_revision"] != frozen_data["receipt"]["source_revision"]
                or (frozen.input.source_episode_id is None) != (frozen_data["source_revision"] is None)):
            raise FeedbackSessionError("冻结来源基准不可证明，禁止受理", "dependency_unready", 503)
        recovery_binding.update({"request_body": cmd.model_dump(mode="json", exclude_unset=True),
                                 "frozen_input": frozen_data,
                                 "frozen_sha256": sha256_hex(canonical_json_rfc8785(frozen_data))})
        admitted_at = int(time.time() * 1000)
        admission = lookup('follow_up_admission_store', follow_up_admission_store).admit(
            cmd.command_id, frozen.session_id, cmd.profile_id, cmd.episode_id, cmd.workflow_id,
            dict(cmd.frozen_input_ref), lookup('_follow_up_request_hash', _follow_up_request_hash)(cmd, frozen.session_id), admitted_at,
            source_revision=frozen_data["source_revision"], recovery_binding=recovery_binding)
        if admission.get("result") == "idempotent_replay":
            # 受理存根已在、终态未固定 = 上一轮在模型调用与终态落库之间中断。
            # 此时重新推演会为同一命令产生第二次模型调用与第二个结果，
            # 因此只能返回可判定错误，交人工按受理存根核验（ENG-OP-002/003）。
            raise FeedbackSessionError(
                "该命令已有受理存根但缺少固定终态，禁止重新计算，须核验原运行结果",
                "recovery_verification_required", 409,
            )
        try:
            if frozen.scope_choice == "new_episode":
                lookup('follow_up_admission_store', follow_up_admission_store).claim_episode(cmd.profile_id, cmd.episode_id, cmd.workflow_id,
                    frozen.session_id, cmd.command_id, admitted_at)
                lookup('operator_profile_store', operator_profile_store).create_episode(cmd.profile_id, cmd.episode_id,
                    {"chief_complaint": frozen.input.chief_complaint or "", "encounter_type": "follow_up",
                     "source_episode_id": frozen.input.source_episode_id}, command_id=cmd.command_id)
            lookup('feedback_session_manager', feedback_session_manager).mark_episode_container_created(cmd.profile_id, cmd.episode_id)
        except (AdmissionConflict, ProfileCommandError, ResourceAlreadyExists, ResourceNotFound, OpenVikingError) as exc:
            raise FeedbackSessionError("受理后目标状态不可证明，禁止重新计算，须核验", "recovery_verification_required", 409) from exc
        return frozen, admission


def _fault_pause_after_terminal() -> None:
    """故障注入暂停点：仅在显式开启时生效，用于真实进程终止实验。

    `TCM_FAULT_INJECTION=1` + `TCM_FAULT_PAUSE_AFTER_TERMINAL_MS=N` 时，
    在「终态已固定、运行标识与会话推进尚未发生」的窗口内暂停 N 毫秒，
    便于用真实 `taskkill`/SIGTERM 终止 Sidecar 进程。默认不生效，
    不改变任何业务语义，也不替代真实依赖。
    """
    if os.environ.get("TCM_FAULT_INJECTION") != "1":
        return
    try:
        delay_ms = float(os.environ.get("TCM_FAULT_PAUSE_AFTER_TERMINAL_MS") or 0)
    except ValueError:
        delay_ms = 0
    if delay_ms > 0:
        logger.warning("[fault] 终态已固定，暂停 %.0fms 供真实进程终止注入", delay_ms)
        time.sleep(delay_ms / 1000)
