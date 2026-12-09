import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator


def canonical_json_rfc8785(data: Any) -> str:
    """委托成熟 RFC 8785 实现，非法数值或非 JSON 类型直接拒绝。"""
    return rfc8785.dumps(data).decode("utf-8")


def sha256_hex(data: str) -> str:
    """计算 UTF-8 字符串的 SHA-256 小写十六进制摘要。"""
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def compute_identity_fingerprint(
    account: str,
    host: str,
    port: int,
    user: str,
    user_namespace: str,
) -> str:
    """按 SPEC §7.6-6 计算存储身份指纹。
    
    固定字面量对象：{"account":<str>,"host":<str>,"port":<int>,"user":<str>,"user_namespace":<str>}
    RFC 8785 canonical JSON, UTF-8, SHA-256 小写十六进制。
    """
    payload = {
        "account": str(account),
        "host": str(host),
        "port": int(port),
        "user": str(user),
        "user_namespace": str(user_namespace),
    }
    return sha256_hex(canonical_json_rfc8785(payload))


def compute_selected_hash(selected_candidates: List[Dict[str, Any]]) -> str:
    """按 SPEC §15.3 计算冻结 selected_hash。
    
    规则：
    - 每项严格投影为 {id, status, value, denial_evidence}；
    - 直接取已校验选项，按 id 的 UTF-8 字节升序排序；
    - denial_evidence 在非 denied 时必须为 null，denied 时为 {message_id, source_snippet, operator_confirmed: true}；
    - 空数组对 "[]" 计算哈希；
    - 对投影排序后的数组做 RFC 8785 UTF-8 SHA-256。
    """
    if not selected_candidates:
        return sha256_hex("[]")

    projected: List[Dict[str, Any]] = []
    seen_ids = set()
    for item in selected_candidates:
        cid = str(item["id"])
        if cid in seen_ids:
            raise ValueError(f"重复 candidate_id: {cid}")
        seen_ids.add(cid)

        status = item["status"]
        denial_evidence = item.get("denial_evidence")
        if status == "denied":
            if not denial_evidence or not isinstance(denial_evidence, dict):
                raise ValueError("denied 候选必须提供 denial_evidence 对象")
            ev = {
                "message_id": str(denial_evidence["message_id"]),
                "source_snippet": str(denial_evidence["source_snippet"]),
                "operator_confirmed": True,
            }
        else:
            ev = None

        projected.append({
            "id": cid,
            "status": status,
            "value": item.get("value"),
            "denial_evidence": ev,
        })

    # 按 id 的 UTF-8 字节升序排序
    projected.sort(key=lambda x: x["id"].encode("utf-8"))
    return sha256_hex(canonical_json_rfc8785(projected))


def compute_scope_hash(
    identity_fingerprint: str,
    session_id: str,
    profile_id: Optional[str] = None,
    source_episode_id: Optional[str] = None,
    source_note_id: Optional[str] = None,
    scope_choice: Optional[str] = None,
    target_episode_id: Optional[str] = None,
    source_revision: Optional[Dict[str, Any]] = None,
) -> str:
    """按 SPEC §15.3 计算冻结 scope_hash。
    
    严格投影为：
    {identity_fingerprint, session_id, profile_id, source_episode_id, source_note_id, scope_choice, target_episode_id}
    缺失项显式为 null。
    """
    payload = {
        "identity_fingerprint": identity_fingerprint,
        "session_id": session_id,
        "profile_id": profile_id,
        "source_episode_id": source_episode_id,
        "source_revision": source_revision,
        "source_note_id": source_note_id,
        "scope_choice": scope_choice,
        "target_episode_id": target_episode_id,
    }
    return sha256_hex(canonical_json_rfc8785(payload))


def compute_execution_binding_sha256(execution_binding: Optional[Dict[str, Any]]) -> str:
    """按 SPEC §7.6 / §15.5 计算 receipt.execution_binding_sha256。
    
    规则：
    - 若 execution_binding 为 None / null，对字面量 "null" 计算 SHA-256；
    - 否则对其 canonical JSON 字符串计算 SHA-256。
    """
    if execution_binding is None:
        return sha256_hex("null")
    return sha256_hex(canonical_json_rfc8785(execution_binding))
