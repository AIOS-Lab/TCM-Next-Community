"""Non-L3 review checkpoints through the OpenViking public adapter."""

from app.domain.feedback import canonical_json_rfc8785
from app.storage.local_document_store import ResourceNotFound
from app.storage.local_document_store import validate_id
from app.storage.profile_barrier import assert_writable, storage_exclusive, strict_json
from app.write_lock import serialized_write


class ReviewResumeError(Exception):
    """A checkpoint could not be proven safe to use."""


def validate_review_resume(record, profile_id, episode_id, command_id):
    required = {"schema", "scope", "principal_id", "command_id", "operation_id",
                "config_snapshot_ref", "input_snapshot_id", "input_digest", "candidate",
                "pending_review", "state", "review_version", "result"}
    if not isinstance(record, dict) or set(record) != required or record.get("schema") != "review_resume.v1":
        raise ReviewResumeError("恢复记录结构不可核验")
    scope = record.get("scope")
    if not isinstance(scope, dict) or set(scope) != {"profile_id", "episode_id", "round_index", "workflow_id", "fact_revision", "invocation_id"}:
        raise ReviewResumeError("恢复记录作用域不可核验")
    for key in ("profile_id", "episode_id", "workflow_id", "invocation_id"):
        try:
            validate_id(scope[key], key)
        except (ValueError, TypeError) as exc:
            raise ReviewResumeError("恢复记录标识非法") from exc
    if (scope["profile_id"] != profile_id or scope["episode_id"] != episode_id
            or record["command_id"] != command_id or type(scope["round_index"]) is not int
            or scope["round_index"] < 0 or type(scope["fact_revision"]) is not int
            or scope["fact_revision"] < 0 or type(record["review_version"]) is not int
            or record["review_version"] < 1):
        raise ReviewResumeError("恢复记录路径或版本不一致")
    ref = record["config_snapshot_ref"]
    if (not isinstance(ref, dict) or set(ref) != {"mode", "operation_id", "runtime_revision", "prompt_pair_id"}
            or ref.get("mode") not in {"stub", "provider"}
            or not all(isinstance(ref[k], str) and ref[k] for k in ref)
            or (ref.get("mode") == "provider" and any(ref[k] == "stub" for k in ("runtime_revision", "prompt_pair_id")))
            or record["operation_id"] != ref["operation_id"]
            or not isinstance(record["principal_id"], str) or not record["principal_id"]
            or not isinstance(record["input_snapshot_id"], str) or not record["input_snapshot_id"]
            or not isinstance(record["input_digest"], str)
            or len(record["input_digest"].removeprefix("sha256:")) != 64
            or any(c not in "0123456789abcdef" for c in record["input_digest"].removeprefix("sha256:"))
            or not isinstance(record["candidate"], dict)
            or record["pending_review"] not in {"REVIEW_1", "REVIEW_2"}
            or record["state"] not in {"reason_retry", "reviewing", "reviewed", "invalidated"}
            or (record["state"] == "reviewed") != isinstance(record["result"], dict)):
        raise ReviewResumeError("恢复记录字段不可核验")
    return record


class ReviewResumeStore:
    def __init__(self, client=None, uri=None):
        from app.storage import local_document_client, local_uri
        self.client = client or local_document_client
        self.uri = uri or local_uri

    def read(self, profile_id, episode_id, command_id):
        try:
            with storage_exclusive(self.client, self.uri.user_root):
                assert_writable(self.client, self.uri.user_root, profile_id)
                raw = self.client.read_content(self.uri.review_resume(profile_id, episode_id, command_id))
                return validate_review_resume(strict_json(raw), profile_id, episode_id, command_id)
        except ResourceNotFound:
            return None
        except Exception as exc:
            raise ReviewResumeError("恢复记录读取或删除屏障不可核验") from exc

    @serialized_write
    def write(self, record, *, expected_state=None):
        with storage_exclusive(self.client, self.uri.user_root):
            return self._write_locked(record, expected_state=expected_state)

    def _write_locked(self, record, *, expected_state):
        scope = record["scope"]
        pid, eid, cid = scope["profile_id"], scope["episode_id"], record["command_id"]
        validate_review_resume(record, pid, eid, cid)
        previous = self.read(pid, eid, cid)
        if (previous is None and expected_state is not None) or (previous is not None and previous["state"] != expected_state):
            raise ReviewResumeError("恢复记录状态冲突")
        allowed = {None: {"reason_retry"}, "reason_retry": {"reviewing", "invalidated"},
                   "reviewing": {"reason_retry", "reviewing", "reviewed", "invalidated"},
                   "reviewed": {"invalidated"}, "invalidated": set()}
        if record["state"] not in allowed[expected_state]:
            raise ReviewResumeError("恢复记录状态转换非法")
        advanced = (previous is not None and expected_state == "reviewing"
                    and previous["pending_review"] == "REVIEW_1"
                    and record["pending_review"] == "REVIEW_2"
                    and record["state"] in {"reason_retry", "reviewing"}
                    and record["review_version"] > previous["review_version"])
        mutable = {"state", "result"}
        if advanced:
            mutable |= {"pending_review", "candidate", "review_version"}
            old_candidate = previous["candidate"]
            new_candidate = record["candidate"]
            if (set(new_candidate) != set(old_candidate) | {"replay_origin"}
                    or new_candidate["replay_origin"] != {"state": previous["pending_review"], "version": previous["review_version"]}
                    or any(old_candidate[k] != new_candidate[k] for k in old_candidate
                           if k not in {"inference", "inference_record"})):
                raise ReviewResumeError("二轮续审的原始输入或事实改变")
        elif previous is not None and record["state"] == expected_state == "reviewing":
            raise ReviewResumeError("审核中记录只允许合法推进至二轮")
        if previous is not None and any(previous[k] != record[k] for k in previous
                                        if k not in mutable):
            raise ReviewResumeError("恢复记录不可变字段改变")
        try:
            self.client.upsert_content(self.uri.review_resume(pid, eid, cid), canonical_json_rfc8785(record))
        except Exception as exc:
            raise ReviewResumeError("恢复记录写入未确认") from exc
        if self.read(pid, eid, cid) != record:
            raise ReviewResumeError("恢复记录回读不一致")
        return record
