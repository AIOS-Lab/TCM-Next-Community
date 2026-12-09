"""复诊会话仅保存在当前进程；能力未证明时明确阻断，不模拟持久化成功。"""

import copy
import functools
import hashlib
import inspect
import logging
import threading
import time
import uuid
from typing import Any, Dict, Optional

from pydantic import ValidationError

from app.core.config_manager import config_manager
from app.core.security import get_current_principal_id
from app.core.authorization_service import authorization_service
from app.core.config_generation_engine import config_generation_engine
from app.domain.feedback import (
    canonical_json_rfc8785, sha256_hex, compute_identity_fingerprint,
    compute_selected_hash, compute_scope_hash, compute_execution_binding_sha256,
    MessageModel, CandidateModel, SummaryModel, ExecutionModel, FeedbackSessionModel, ChiefComplaintBindingModel,
    FactItemModel, FactEnvelopeModel, ConfirmationReceiptModel,
    FrozenExecutionBindingModel, FeedbackFrozenInputModel, FeedbackNoteModel,
    FeedbackSessionDocumentModel,
)
from app.storage.feedback_note_store import FeedbackNoteStore
from app.write_lock import serialized_write

from ._feedback_manager.collection import CollectionMixin
from ._feedback_manager.facts import (
    FeedbackSessionError, _answer_from_option, _canonical_fact_key, _command,
    _follow_up_fact_whitelist, _is_exclusive_option, _is_third_state_option,
    _merge_fact_items, _sanitize_follow_up_questions, logger,
)
from ._feedback_manager.freeze import FreezeMixin
from ._feedback_manager.messaging import MessagingMixin
from ._feedback_manager.scope_readers import (
    check_feedback_new_episode_target, read_feedback_history, read_feedback_scope,
)


class FeedbackSessionManager(CollectionMixin, MessagingMixin, FreezeMixin):
    # Bind the outer write lock here so every command shares the facade lock.
    confirm_baseline = serialized_write(CollectionMixin.confirm_baseline)
    confirm_prior_execution = serialized_write(CollectionMixin.confirm_prior_execution)
    replace_time_events = serialized_write(CollectionMixin.replace_time_events)
    replace_answers = serialized_write(CollectionMixin.replace_answers)
    assemble_surface = serialized_write(CollectionMixin.assemble_surface)
    finalize_review = serialized_write(CollectionMixin.finalize_review)
    add_message = serialized_write(MessagingMixin.add_message)
    record_execution_report = serialized_write(MessagingMixin.record_execution_report)
    update_scope = serialized_write(MessagingMixin.update_scope)
    freeze_session = serialized_write(FreezeMixin.freeze_session)
    complete_session = serialized_write(FreezeMixin.complete_session)
    discard_session = serialized_write(FreezeMixin.discard_session)
    validate_frozen_command = serialized_write(FreezeMixin.validate_frozen_command)

    def __init__(self, *, scope_reader=None, history_reader=None, runtime_manifest_reader=None,
                 analysis_entitlement_reader=None, principal_id_reader=None, new_episode_target_checker=None,
                 session_store=None):
        self.server_instance_id = str(uuid.uuid4())
        self._lock = threading.RLock()
        self._condition = threading.Condition(self._lock)
        self._sessions: Dict[str, FeedbackSessionModel] = {}
        self._frozen_snapshots = {}
        self._frozen_selected = {}
        self._command_records = {}
        self._active_commands = {}
        self._episode_reservations = {}
        self._operators = {}
        self._principals = {}
        self._session_store = session_store
        self._scope_reader = scope_reader
        self._new_episode_target_checker = new_episode_target_checker
        self._history_reader = history_reader
        self._runtime_manifest_reader = runtime_manifest_reader
        self._analysis_entitlement_reader = analysis_entitlement_reader
        self._principal_id_reader = principal_id_reader

    def get_current_identity_fingerprint(self):
        cfg = config_manager.config.openviking
        return compute_identity_fingerprint(account=getattr(cfg, "account", "community"), host="localhost", port=0,
                                            user=getattr(cfg, "user", "community"), user_namespace="local://user")

    def _store(self):
        return self._session_store

    def _restore_session(self, session_id):
        """从持久文档恢复会话、冻结快照和最后一条完整命令回执。

        服务重启后内存为空；只信任已通过公开回读校验的服务端文档。
        """
        store = self._store()
        if store is None:
            return None
        document = store.read(session_id)
        if document is None:
            return None
        if document.owner_identity_fingerprint != self.get_current_identity_fingerprint():
            raise FeedbackSessionError("会话所属存储身份已变化", "scope_revision_changed")
        session = document.session
        self._sessions[session.feedback_session_id] = session
        self._principals[session.feedback_session_id] = document.owner_principal_id
        self._operators[session.feedback_session_id] = getattr(config_manager.config.openviking, "user", "community")
        for snapshot_id, record in document.frozen_snapshots.items():
            frozen = FeedbackFrozenInputModel.model_validate(record["frozen"])
            if frozen.session_id != session.feedback_session_id or frozen.input_snapshot_id != snapshot_id:
                raise FeedbackSessionError("冻结快照与会话不一致", "dependency_unready", 503)
            self._frozen_snapshots[snapshot_id] = frozen
            self._frozen_selected[snapshot_id] = copy.deepcopy(record.get("selected") or [])
        if document.last_command:
            command = document.last_command
            self._command_records[(session.feedback_session_id, command["command_id"])] = {
                "request_hash": command["request_hash"],
                "response_body": copy.deepcopy(command["response"]),
            }
        return session

    def _persist_session(self, session_id, *, command_id=None, request_hash=None, response=None):
        """成功命令的提交点：先写服务端文档并公开回读，再返回调用方。"""
        if not session_id:
            return
        store = self._store()
        if store is None:
            return
        session = self._sessions.get(session_id)
        if session is None:
            # 命令已在内存会话上执行却取不到会话：这是状态不一致，不能静默跳过，
            # 否则调用方会误以为文档已持久化。
            raise FeedbackSessionError("会话状态不存在，无法提交持久文档", "session_not_found", 404)
        if not session.profile_id:
            # 未归属会话（仅创建）没有档案归属，合同上不产生 durable 文档；
            # 该分支只在此处可达，后续任何命令都必须先完成归属。
            logger.warning("[feedback-session] 未归属会话不写持久文档 session=%s", session_id)
            return
        frozen = {}
        for snapshot_id, value in self._frozen_snapshots.items():
            if value.session_id != session_id:
                continue
            frozen[snapshot_id] = {
                "frozen": value.model_dump(mode="json", exclude_unset=True),
                "selected": copy.deepcopy(self._frozen_selected.get(snapshot_id) or []),
            }
        last_command = None
        if command_id and request_hash is not None and response is not None:
            last_command = {
                "command_id": command_id,
                "request_hash": request_hash,
                "response": copy.deepcopy(response),
                "resulting_version": (response or {}).get("version", session.version),
            }
        previous_document = store.read(session_id)
        is_create = bool(response and response.get("result") == "created")
        document = FeedbackSessionDocumentModel(
            schema_version="feedback-session-document.v1",
            owner_principal_id=self._principals.get(session_id) or "",
            owner_identity_fingerprint=session.identity_fingerprint,
            profile_id=session.profile_id,
            session=session.model_copy(deep=True),
            last_command=last_command,
            frozen_snapshots=frozen,
            execution_edit_intent=copy.deepcopy(previous_document.execution_edit_intent) if previous_document else None,
            execution_edit_receipts=copy.deepcopy(previous_document.execution_edit_receipts) if previous_document else {},
            create_command_id=command_id if is_create else (previous_document.create_command_id if previous_document else None),
            create_request_hash=request_hash if is_create else (previous_document.create_request_hash if previous_document else None),
            create_receipt=copy.deepcopy(response) if is_create else (copy.deepcopy(previous_document.create_receipt) if previous_document else None),
            updated_at=int(time.time() * 1000),
        )
        self._store().write(document)

    @serialized_write
    def has_active_execution_edit(self, profile_id, episode_id, workflow_id):
        from app.storage.local_document_store import ResourceNotFound

        for session in self._sessions.values():
            if (session.profile_id == profile_id and session.workflow_id == workflow_id
                    and episode_id in (session.source_episode_id, session.target_episode_id)
                    and getattr(session, "execution_edit_intent", None) is not None):
                return True
        store = self._store()
        if store is None:
            return False
        try:
            matches = [doc for doc in store.list_by_profile(profile_id)
                       if doc.session.workflow_id == workflow_id
                       and episode_id in (doc.session.source_episode_id, doc.session.target_episode_id)]
        except ResourceNotFound:
            matches = []
        except Exception as exc:
            raise FeedbackSessionError("无法核验执行回改状态", "dependency_unready", 503) from exc
        if len(matches) > 1:
            raise FeedbackSessionError("执行回改作用域不唯一", "dependency_unready", 503)
        return bool(matches and matches[0].execution_edit_intent is not None)

    def hydrate(self, session_id, profile_id=None):
        """B v2 服务端水合：文档是唯一权威，客户端快照不参与。"""
        with self._lock:
            session = self._sessions.get(session_id) or self._restore_session(session_id)
            if session is None:
                raise FeedbackSessionError("会话文档不存在", "resource_not_found", 404)
            if session.schema_version != "feedback_session.v2":
                raise FeedbackSessionError("旧会话缺少持久文档，须重新建立", "session_rehydrate_required")
            self._verify_session(session, profile_id if profile_id is not None else session.profile_id)
            frozen_ref = None
            if session.frozen_snapshot_id:
                frozen = self.get_frozen_snapshot(session.frozen_snapshot_id)
                if frozen is not None:
                    frozen_ref = {
                        "input_snapshot_id": frozen.input_snapshot_id,
                        "confirmation_receipt_id": frozen.receipt.receipt_id,
                        "fact_envelope_hash": frozen.fact_envelope_hash,
                    }
            return {"result": "hydrated", "session": session.model_dump(exclude_unset=True),
                    "version": session.version, "summary_version": session.summary_version,
                    "frozen_ref": frozen_ref}

    def _scope(self, session, command_id=None):
        if self._principal_id_reader is None:
            raise FeedbackSessionError("稳定认证主体尚未绑定，禁止受理请求", "dependency_unready", 503)
        try:
            principal_id = self._principal_id_reader()
        except Exception as exc:
            raise FeedbackSessionError("认证主体读取不可用", "dependency_unready", 503) from exc
        if not isinstance(principal_id, str) or not principal_id:
            raise FeedbackSessionError("稳定认证主体不可证明", "dependency_unready", 503)
        if session is not None and self._principals.get(session.feedback_session_id) != principal_id:
            if command_id and (session.feedback_session_id, command_id) in self._command_records:
                raise FeedbackSessionError("主体已切换，原会话命令禁止跨主体重放", "scope_revision_changed", 409)
            raise FeedbackSessionError("会话不属于当前认证主体", "scope_not_found", 404)
        return {"principal_id": principal_id,
                "session_id": session.feedback_session_id if session else None,
                "profile_id": session.profile_id if session else None,
                "source_episode_id": session.source_episode_id if session else None,
                "source_note_id": session.source_note_id if session else None}

    def _read_scope(self, kind, profile_id, resource_id):
        if self._scope_reader is None:
            raise FeedbackSessionError("缺少已验证的档案/病程/注记公开读取适配器", "dependency_unready", 503)
        try:
            resource = self._scope_reader(kind, profile_id, resource_id)
        except FeedbackSessionError:
            raise
        except Exception as exc:
            code = getattr(exc, "code", None)
            if code in ("workflow_busy", "recovery_verification_required"):
                raise FeedbackSessionError("病程发布尚待核验", code, 409) from exc
            raise FeedbackSessionError("无法公开核验作用域", "dependency_unready", 503) from exc
        id_key = {"profile": "profile_id", "episode": "episode_id", "note": "feedback_id"}[kind]
        if not resource or resource.get("profile_id") != profile_id or resource.get(id_key) != resource_id:
            raise FeedbackSessionError("资源不存在或不属于当前档案", "scope_not_found", 404)
        return resource

    def _verify_session(self, session, profile_id, command_id=None, *, source_conflict_code="scope_revision_changed"):
        FeedbackSessionModel.model_validate(session.model_dump(mode="python", exclude_unset=True))
        self._scope(session, command_id)
        if session.profile_id != profile_id:
            raise FeedbackSessionError("会话作用域不匹配", "scope_not_found", 404)
        if self.get_current_identity_fingerprint() != session.identity_fingerprint:
            raise FeedbackSessionError("当前存储身份已变化", "scope_revision_changed")
        if session.profile_id:
            self._read_scope("profile", profile_id, profile_id)
            if session.source_episode_id:
                source = self._read_scope("episode", profile_id, session.source_episode_id)
                revision = session.source_revision
                if revision is None or revision.profile_id != profile_id or revision.episode_id != session.source_episode_id:
                    raise FeedbackSessionError("来源版本基准不可证明，请重新创建会话", "dependency_unready", 503)
                try:
                    current_revision = sha256_hex(canonical_json_rfc8785(source))
                except (ValueError, TypeError, OverflowError) as exc:
                    raise FeedbackSessionError("来源元数据不可规范化", "dependency_unready", 503) from exc
                if current_revision != revision.metadata_sha256:
                    raise FeedbackSessionError("来源病程元数据已变化，请重新选择", source_conflict_code)
            if session.source_note_id:
                self._read_scope("note", profile_id, session.source_note_id)

    @staticmethod
    def _temporary(session):
        if session.status not in ("open", "collecting", "summary_ready"):
            raise FeedbackSessionError("当前状态不允许修改", "invalid_transition")

    @serialized_write
    @_command("create")
    def create_session(self, command_id, expected_version=0, profile_id=None,
                       source_episode_id=None, source_note_id=None, follow_up_mode=False):
        if expected_version != 0:
            raise FeedbackSessionError("创建 expected_version 必须为 0", "version_conflict")
        if profile_id is None and (source_episode_id is not None or source_note_id is not None):
            raise FeedbackSessionError("未归属会话不得携带历史来源", "validation_failed", 422)
        history = []
        source_revision = None
        if profile_id:
            self._read_scope("profile", profile_id, profile_id)
            if source_episode_id:
                source = self._read_scope("episode", profile_id, source_episode_id)
                try:
                    source_revision = {"schema_version": "source_episode_revision.v1", "profile_id": profile_id,
                                       "episode_id": source_episode_id, "metadata_sha256": sha256_hex(canonical_json_rfc8785(source))}
                except (ValueError, TypeError, OverflowError) as exc:
                    raise FeedbackSessionError("来源元数据不可规范化", "dependency_unready", 503) from exc
            if source_note_id:
                self._read_scope("note", profile_id, source_note_id)
            if self._history_reader is None:
                raise FeedbackSessionError("历史引用读取能力未就绪", "dependency_unready", 503)
            try:
                history = self._history_reader(profile_id, 20)
                if not isinstance(history, list) or any(h.get("profile_id") != profile_id for h in history):
                    raise ValueError("历史作用域不一致")
                history = sorted(history, key=lambda h: h.get("occurred_at") or 0, reverse=True)[:20]
            except Exception as exc:
                raise FeedbackSessionError("历史引用无法读取", "dependency_unready", 503) from exc
        now = int(time.time() * 1000)
        sid = f"fs_{uuid.uuid4().hex}"
        workflow_id = str(uuid.uuid4())
        round_index = None
        if follow_up_mode:
            if not profile_id or not source_episode_id or self._store() is None:
                raise FeedbackSessionError("复诊轮次持久化依赖未就绪", "dependency_unready", 503)
            from app.storage.profile_store import operator_profile_store
            from app.core.episode_history_service import episode_history_service
            from app.core.follow_up_engine import round_history_projection
            from app.storage.local_document_store import StorageError
            try:
                summary = episode_history_service.get_history_summary(profile_id, source_episode_id)
                round_history_projection(profile_id, source_episode_id, summary, operator_profile_store, self._store())
                request_hash = self._command_records[("", command_id)]["request_hash"]
                row = operator_profile_store.allocate_round_index(profile_id, source_episode_id,
                    command_id=command_id, request_hash=request_hash, workflow_id=workflow_id,
                    session_id=sid, created_at=now, legacy_rounds=[])
                sid, workflow_id, now, round_index = row["session_id"], row["workflow_id"], row["created_at"], row["round_index"]
                document = self._store().read(sid)
                if document is not None:
                    restored = self._restore_session(sid)
                    self._verify_session(restored, profile_id, command_id)
                    receipt = document.last_command
                    if (document.create_command_id == command_id and document.create_request_hash == request_hash
                            and document.create_receipt is not None):
                        return copy.deepcopy(document.create_receipt)
                    if receipt and receipt.get("command_id") == command_id and receipt.get("request_hash") == request_hash:
                        return copy.deepcopy(receipt["response"])
                    raise FeedbackSessionError("原创建回执不可证明", "session_rehydrate_required")
            except FeedbackSessionError:
                raise
            except StorageError as exc:
                if exc.code == "command_conflict":
                    raise FeedbackSessionError("同 command_id 请求内容不一致", "command_conflict") from exc
                raise FeedbackSessionError("轮次索引无法核验", "dependency_unready", 503) from exc
            except Exception as exc:
                raise FeedbackSessionError("轮次索引无法核验", "dependency_unready", 503) from exc
        session = FeedbackSessionModel(
            identity_fingerprint=self.get_current_identity_fingerprint(),
            schema_version="feedback_session.v2" if follow_up_mode else "feedback_session.v1",
            feedback_session_id=sid, workflow_id=workflow_id, round_index=round_index, profile_id=profile_id,
            source_episode_id=source_episode_id, source_revision=source_revision, source_note_id=source_note_id, target_episode_id=None,
            status="open", version=1, summary_version=0, messages=[], candidate_changes=[],
            execution_report=None, execution_report_message_id=None, execution_report_version=None,
            scope_choice=None, frozen_snapshot_id=None, run_id=None, summary=None, created_at=now, updated_at=now,
            follow_up_stage="baseline_review" if follow_up_mode else None)
        with self._lock:
            self._sessions[sid] = session
            self._operators[sid] = getattr(config_manager.config.openviking, "user", "community")
            self._principals[sid] = self._scope(None)["principal_id"]
        return {"result": "created", "session": session.model_dump(exclude_unset=True), "history_refs": history, "version": 1}

    def get_session_unscoped(self, session_id):
        with self._lock:
            session = self._sessions.get(session_id)
            return session.model_copy(deep=True) if session else None

    @serialized_write
    def get_session(self, session_id, profile_id=None):
        with self._lock:
            session = self._sessions.get(session_id) or self._restore_session(session_id)
            if session is None:
                return None
            self._verify_session(session, profile_id)
            return session.model_copy(deep=True)

    @serialized_write
    def get_verified_session(self, session_id):
        """仅从服务端会话取得写请求作用域，不接受客户端另报档案。"""
        with self._lock:
            session = self._sessions.get(session_id) or self._restore_session(session_id)
            if session is None:
                raise FeedbackSessionError("会话不存在或已失效", "resource_not_found", 404)
            self._verify_session(session, session.profile_id)
            return session.model_copy(deep=True)

    def is_command_known(self, session_id, command_id):
        with self._lock:
            return self._command_records.get((session_id, command_id), {}).get("response_body") is not None

    def reserve_episode_id(self, profile_id, episode_id, session_id, workflow_id):
        with self._lock:
            existing = self._episode_reservations.get((profile_id, episode_id))
            if existing and existing["session_id"] != session_id:
                raise FeedbackSessionError("病程预留身份冲突", "episode_id_conflict")
            self._episode_reservations[(profile_id, episode_id)] = {"session_id": session_id, "workflow_id": workflow_id}

    def assert_episode_reservation_owner(self, profile_id, episode_id, workflow_id):
        with self._lock:
            owner = self._episode_reservations.get((profile_id, episode_id))
            return bool(owner and owner["workflow_id"] == workflow_id)

    def mark_episode_container_created(self, profile_id, episode_id):
        with self._lock:
            owner = self._episode_reservations.get((profile_id, episode_id))
            if owner:
                owner["created"] = True


feedback_session_manager = FeedbackSessionManager(
    scope_reader=read_feedback_scope,
    new_episode_target_checker=check_feedback_new_episode_target,
    history_reader=read_feedback_history,
    principal_id_reader=get_current_principal_id,
    analysis_entitlement_reader=lambda: authorization_service.is_feature_entitled("analysis"),
    runtime_manifest_reader=config_generation_engine.get_runtime_manifest,
)
