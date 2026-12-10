"""单可信操作者实例的持久签名身份；只在正常启动时初始化。"""
import base64
import hashlib
import hmac
import json
import secrets
import time
import uuid

import os
from pathlib import Path

from app.core.config_manager import PROJECT_ROOT
from app.storage.profile_barrier import strict_json, digest


def _key_file() -> Path:
    data_dir = os.environ.get("TCM_COMMUNITY_DATA_DIR") or os.environ.get("TCM_DATA_DIR")
    if data_dir:
        data_root = Path(data_dir)
    else:
        try:
            from app.storage.sqlite_db import get_default_db
            data_root = get_default_db().db_path.resolve().parent
        except Exception:
            data_root = PROJECT_ROOT / "data"
    return data_root / "config" / "profile-deletion-identity.json"


def initialize():
    key_file = _key_file()
    if not key_file.exists():
        value = {"schema_version": "profile_deletion_identity.v1", "instance_id": str(uuid.uuid4()),
                 "key_id": "v1", "keys": {"v1": secrets.token_hex(32)}}
        key_file.parent.mkdir(parents=True, exist_ok=True)
        try:
            with open(key_file, "x", encoding="utf-8") as stream:
                json.dump(value, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
        except FileExistsError:
            pass
    return read_identity()


def read_identity():
    data = strict_json(_key_file().read_bytes())
    if set(data) != {"schema_version", "instance_id", "key_id", "keys"} or data["schema_version"] != "profile_deletion_identity.v1":
        raise ValueError("删除签名身份损坏")
    uuid.UUID(data["instance_id"])
    key = bytes.fromhex(data["keys"][data["key_id"]])
    if len(key) != 32:
        raise ValueError("删除签名密钥无效")
    return data


def mac(value, identity, key_id=None):
    from app.domain.feedback import canonical_json_rfc8785
    key_id = key_id or identity["key_id"]
    return hmac.new(bytes.fromhex(identity["keys"][key_id]), canonical_json_rfc8785(value).encode("utf-8"), hashlib.sha256).hexdigest()


def token(payload, identity):
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") + "." + mac(payload, identity)


def verify_token(encoded, identity, *, expiry=True):
    if not isinstance(encoded, str) or len(encoded) > 8192:
        raise ValueError("预览令牌无效")
    raw, signature = encoded.split(".")
    payload = strict_json(base64.b64decode(raw + "=" * (-len(raw) % 4), altchars=b"-_", validate=True))
    if not isinstance(payload, dict) or not hmac.compare_digest(mac(payload, identity, payload.get("key_id")), signature):
        raise ValueError("预览签名不匹配")
    if set(payload) not in ({"version", "key_id", "subject", "instance_fingerprint", "storage_scope", "profile_id", "profile_version", "inventory_digest", "issued_at", "expires_at"}, {"version", "key_id", "subject", "instance_fingerprint", "storage_scope", "profile_ids", "expected_versions", "inventories", "closure_digest", "issued_at", "expires_at"}):
        raise ValueError("预览字段不完整")
    now = int(time.time())
    if type(payload["issued_at"]) is not int or type(payload["expires_at"]) is not int or payload["expires_at"] - payload["issued_at"] != 600 or payload["issued_at"] > now:
        raise ValueError("预览时间无效")
    if expiry and payload["expires_at"] <= now:
        raise ValueError("预览已过期")
    return payload


def fingerprint(client, root, identity):
    from app.storage.profile_barrier import identity as storage_identity
    return digest({"deployment_id": identity["instance_id"], "storage": storage_identity(client, root)})
