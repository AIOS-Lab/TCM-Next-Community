"""发布凭证纯验证与公开投影；不依赖Store或命令服务。"""
import copy
import json
import re

from app.domain.feedback import canonical_json_rfc8785, sha256_hex
from app.storage.local_document_store import StorageError
from app.storage.local_document_store import validate_id

FIELDS = {"schema_version", "command_id", "request_hash", "action", "profile_id", "episode_id",
          "state", "http_status", "response_body", "expected_record", "planned_record", "record_sha256", "storage_scope"}


def read_object(client, uri):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("重复JSON键")
            result[key] = value
        return result

    def reject(value):
        raise ValueError("非法JSON数值")

    try:
        record = json.loads(client.read_content(uri), object_pairs_hook=unique, parse_constant=reject)
        if not isinstance(record, dict):
            raise ValueError("JSON不是对象")
        canonical_json_rfc8785(record)
        return record
    except (ValueError, TypeError, OverflowError) as exc:
        raise StorageError("发布记录不可解析", code="persistence_failed", uri=uri) from exc


def seal(record):
    data = {k: v for k, v in record.items() if k != "record_sha256"}
    return {**data, "record_sha256": sha256_hex(canonical_json_rfc8785(data))}


def public_episode(record):
    result = copy.deepcopy(record)
    result.pop("publication_command_id", None)
    return result


def validate_command_record(record, cid, storage_scope, profile_id=None):
    try:
        v2 = isinstance(record, dict) and record.get("schema_version") == "profile_command.v2"
        if not isinstance(record, dict) or set(record) != (FIELDS | {"publication_phase"} if v2 else FIELDS):
            raise ValueError("字段不完整")
        if record["schema_version"] not in ("profile_command.v1", "profile_command.v2"):
            raise ValueError("版本错误")
        if record["command_id"] != cid or record["storage_scope"] != storage_scope or record != seal(record):
            raise ValueError("身份或摘要错误")
        for key in ("command_id", "profile_id"):
            validate_id(record[key], key)
        if profile_id is not None and record["profile_id"] != profile_id:
            raise ValueError("档案错误")
        if not re.fullmatch("[a-f0-9]{64}", record["request_hash"]):
            raise ValueError("请求摘要错误")
        if record["state"] not in ("prepared", "committed") or record["action"] not in ("create_profile", "patch_profile", "create_episode"):
            raise ValueError("状态错误")
        planned, body = record["planned_record"], record["response_body"]
        key = "episode" if record["action"] == "create_episode" else "profile"
        if not isinstance(planned, dict) or planned.get("profile_id") != record["profile_id"] or not isinstance(body, dict):
            raise ValueError("目标错误")
        if type(record["http_status"]) is not int or record["http_status"] not in (200, 201):
            raise ValueError("响应状态错误")
        if body.get(key) != (public_episode(planned) if v2 else planned) or body.get("version") != planned.get("version"):
            raise ValueError("响应不匹配")
        if key == "episode" and planned.get("episode_id") != record["episode_id"]:
            raise ValueError("病程错误")
        if v2:
            validate_id(record["episode_id"], "episode_id")
            if record["action"] != "create_episode" or (record["state"], record["publication_phase"]) not in {
                ("prepared", "preparing"), ("prepared", "publishing"), ("committed", "published")}:
                raise ValueError("发布阶段错误")
            if set(body) != {"result", "episode", "version"} or body["result"] not in ("created", "existing"):
                raise ValueError("公开响应错误")
            if type(body.get("version")) is not int:
                raise ValueError("公开版本类型错误")
            for field in ("source_episode_id", "publication_command_id"):
                if field in planned and planned[field] is not None:
                    validate_id(planned[field], field)
                elif field == "publication_command_id" and field in planned:
                    raise ValueError("发布指针类型错误")
            if type(planned.get("version")) is not int or planned["version"] < 1 or not isinstance(planned.get("chief_complaint"), str) or planned.get("encounter_type") not in ("first_visit", "follow_up"):
                raise ValueError("目标字段错误")
            expected = record["expected_record"]
            if expected is None:
                if planned.get("publication_command_id") != cid:
                    raise ValueError("创建指针错误")
            elif not isinstance(expected, dict) or expected != planned:
                raise ValueError("既有对象前后像错误")
            if expected is None and (body["result"] != "created" or record["http_status"] != 201):
                raise ValueError("创建响应错误")
            if expected is not None and (body["result"] != "existing" or record["http_status"] != 200):
                raise ValueError("既有响应错误")
        return record
    except (ValueError, TypeError, KeyError) as exc:
        raise StorageError("命令发布凭证结构、身份或完整性损坏", code="persistence_failed") from exc
