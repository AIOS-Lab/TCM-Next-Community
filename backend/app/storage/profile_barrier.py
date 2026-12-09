"""档案删除的持久屏障和项目 Adapter 共享 OS 写锁。

只控制遵守项目 Adapter 的本机进程；不声称隔绝绕过 Adapter 的外部凭据持有者。
锁不设置 TTL：文件句柄存活期间持有，进程退出由 OS 释放。
"""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import os
import threading

from app.write_lock import SIDECAR_WRITE_LOCK

_depth = threading.local()
_actor = ContextVar("profile_delete_actor", default=None)
_STORAGE_EXCLUSIVE_LOCK = threading.RLock()

DEFAULT_LEASE_TTL_SECONDS = 30
DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 10


class ExecutionLeaseError(RuntimeError):
    """租约操作被拒绝。"""


class StaleFencingTokenError(ExecutionLeaseError):
    """令牌无效或已失效。"""


@contextmanager
def _lease_transaction():
    """在本机持久 SQLite 上跨进程串行化租约操作。"""
    import sqlite3
    from app.core.config_manager import PROJECT_ROOT
    directory = PROJECT_ROOT / 'data' / 'run'
    directory.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(directory / 'profile-execution-leases.sqlite3'), timeout=30, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.execute('PRAGMA synchronous=FULL')
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS leases (scope TEXT PRIMARY KEY, high_water INTEGER NOT NULL, command_id TEXT NOT NULL, worker_id TEXT NOT NULL, lease_expires_at REAL NOT NULL, heartbeat_at REAL NOT NULL, state TEXT NOT NULL)')
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()


def _lease_check(scope, command_id, worker_id=None, fencing_token=None, ttl_seconds=None):
    import math
    for value in (scope, command_id):
        if not isinstance(value, str) or not value:
            raise ValueError('scope 和 command_id 必须是非空字符串')
    if worker_id is not None and (not isinstance(worker_id, str) or not worker_id):
        raise ValueError('worker_id 必须是非空字符串')
    if fencing_token is not None and (type(fencing_token) is not int or fencing_token <= 0):
        raise ValueError('fencing_token 必须是正整数')
    if ttl_seconds is not None and (isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, (int, float)) or not math.isfinite(ttl_seconds) or ttl_seconds <= 0):
        raise ValueError('ttl_seconds 必须是有限正数')


def _lease_record(row):
    return {'scope': row['scope'], 'command_id': row['command_id'], 'worker_id': row['worker_id'],
            'lease_expires_at': row['lease_expires_at'], 'heartbeat_at': row['heartbeat_at'],
            'fencing_token': row['high_water'], 'state': row['state']}


def acquire_execution_lease(scope, command_id, worker_id, ttl_seconds=DEFAULT_LEASE_TTL_SECONDS):
    """scope 必须绑定可信存储身份；接管先进入 fencing，不自动授予写权。"""
    import time
    _lease_check(scope, command_id, worker_id, ttl_seconds=ttl_seconds)
    if worker_id is None:
        raise ValueError('缺少 worker_id')
    with _lease_transaction() as db:
        now = time.time()
        row = db.execute('SELECT * FROM leases WHERE scope=?', (scope,)).fetchone()
        if row is None:
            db.execute('INSERT INTO leases VALUES (?, 1, ?, ?, ?, ?, ?)',
                       (scope, command_id, worker_id, now + ttl_seconds, now, 'active'))
        else:
            if row['state'] != 'closed':
                if row['command_id'] != command_id:
                    raise ExecutionLeaseError('未关闭租约只能由原命令接管')
                if row['lease_expires_at'] > now:
                    raise ExecutionLeaseError('租约尚未过期')
                state = 'fencing'
            else:
                state = 'active'
            db.execute('UPDATE leases SET high_water=?, command_id=?, worker_id=?, lease_expires_at=?, heartbeat_at=?, state=? WHERE scope=?',
                       (row['high_water'] + 1, command_id, worker_id, now + ttl_seconds, now, state, scope))
        return _lease_record(db.execute('SELECT * FROM leases WHERE scope=?', (scope,)).fetchone())


def renew_execution_lease(scope, command_id, worker_id, fencing_token, ttl_seconds=DEFAULT_LEASE_TTL_SECONDS):
    import time
    _lease_check(scope, command_id, worker_id, fencing_token, ttl_seconds)
    if worker_id is None or fencing_token is None:
        raise ValueError('缺少 worker_id 或 fencing_token')
    with _lease_transaction() as db:
        now = time.time()
        result = db.execute("UPDATE leases SET heartbeat_at=?, lease_expires_at=? WHERE scope=? AND command_id=? AND worker_id=? AND high_water=? AND state IN ('active','fencing') AND lease_expires_at>?",
                            (now, now + ttl_seconds, scope, command_id, worker_id, fencing_token, now))
        if result.rowcount != 1:
            raise ExecutionLeaseError('续租 CAS 失败或租约已过期')
        return _lease_record(db.execute('SELECT * FROM leases WHERE scope=?', (scope,)).fetchone())


def confirm_execution_lease_fencing(scope, command_id, worker_id, fencing_token, *, isolation_verified=False):
    """调用方须先证明旧执行者退出并排空，或所有写端已隔离旧令牌及在途操作。

    此接口不自行验证跨存储证据；调用方还须核验原命令、冻结及回执链。
    """
    import time
    _lease_check(scope, command_id, worker_id, fencing_token)
    if worker_id is None or fencing_token is None or isolation_verified is not True:
        raise ExecutionLeaseError('缺少隔离及排空证明')
    with _lease_transaction() as db:
        result = db.execute("UPDATE leases SET state='active' WHERE scope=? AND command_id=? AND worker_id=? AND high_water=? AND state='fencing' AND lease_expires_at>?",
                            (scope, command_id, worker_id, fencing_token, time.time()))
        if result.rowcount != 1:
            raise ExecutionLeaseError('接管激活 CAS 失败或租约已过期')
        return _lease_record(db.execute('SELECT * FROM leases WHERE scope=?', (scope,)).fetchone())


def release_execution_lease(scope, command_id, worker_id, fencing_token):
    """只关闭执行租约，不解除 owner 或 tombstone。"""
    import time
    _lease_check(scope, command_id, worker_id, fencing_token)
    if worker_id is None or fencing_token is None:
        raise ValueError('缺少 worker_id 或 fencing_token')
    with _lease_transaction() as db:
        result = db.execute("UPDATE leases SET state='closed' WHERE scope=? AND command_id=? AND worker_id=? AND high_water=? AND state='active' AND lease_expires_at>?",
                            (scope, command_id, worker_id, fencing_token, time.time()))
        if result.rowcount != 1:
            raise ExecutionLeaseError('关闭租约 CAS 失败或租约已过期')


def validate_fencing_token(scope, command_id, fencing_token):
    """校验活动租约；单独调用不能替代实际写端内的原子令牌校验。"""
    import time
    _lease_check(scope, command_id, fencing_token=fencing_token)
    if fencing_token is None:
        raise StaleFencingTokenError('缺少 fencing token')
    with _lease_transaction() as db:
        row = db.execute('SELECT * FROM leases WHERE scope=?', (scope,)).fetchone()
        if (row is None or row['command_id'] != command_id or row['high_water'] != fencing_token
                or row['state'] != 'active' or row['lease_expires_at'] <= time.time()):
            raise StaleFencingTokenError('令牌过期、已被接管或尚未激活')
        return _lease_record(row)



def strict_json(raw):
    def pairs(values):
        result = {}
        for key, value in values:
            if key in result:
                raise ValueError("重复 JSON 键")
            result[key] = value
        return result
    def invalid(value):
        raise ValueError("非法 JSON 数值")
    return json.loads(raw, object_pairs_hook=pairs, parse_constant=invalid)


def digest(value):
    from app.domain.feedback import canonical_json_rfc8785
    return hashlib.sha256(canonical_json_rfc8785(value).encode("utf-8")).hexdigest()


def seal(value):
    body = {k: v for k, v in value.items() if k != "record_sha256"}
    return {**body, "record_sha256": digest(body)}


def verified(value):
    if not isinstance(value, dict) or value != seal(value):
        raise ValueError("持久屏障或记录摘要不可核验")
    return value


def identity(client, root):
    return digest({"url": client.base_url, "account": client.account, "user": client.user, "scope": root})


@contextmanager
def storage_exclusive(client, root):
    """全程独占；递归调用同一身份复用句柄。不得跨 await 持有。"""
    from app.storage.local_document_store import LocalSQLiteClient
    if isinstance(client, LocalSQLiteClient):
        with client.db.transaction():
            yield
        return
    key = identity(client, root)
    from pathlib import Path
    PROJECT_ROOT = Path(__file__).resolve().parents[3]
    with _STORAGE_EXCLUSIVE_LOCK:
        held = getattr(_depth, "held", {})
        if key in held:
            yield
            return
        path = PROJECT_ROOT / "data" / "run" / ("storage-write-" + key + ".lock")
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a+b") as handle:
            handle.seek(0, os.SEEK_END)
            if handle.tell() == 0:
                handle.write(b"0"); handle.flush()
            handle.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                from app.storage.local_document_store import StorageError
                raise StorageError("另一项目进程正在写入，未取得存储独占", code="workflow_busy") from exc
            held[key] = handle
            _depth.held = held
            try:
                yield
            finally:
                held.pop(key)
                handle.seek(0)
                if os.name == "nt":
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def control_uri(root, kind, identifier):
    from app.storage.local_document_store import LocalURIBuilder
    return LocalURIBuilder(user_namespace=root).profile_deletion(kind, identifier)


def read_optional(client, uri):
    from app.storage.local_document_store import ResourceNotFound
    try:
        value = strict_json(client.read_content(uri))
    except ResourceNotFound:
        return None
    if not isinstance(value, dict):
        raise ValueError("持久对象不是 JSON 对象")
    return value


def assert_writable(client, root, profile_id):
    from app.storage.local_document_store import StorageError
    from app.storage.local_document_store import validate_id
    if not profile_id:
        return
    pid = validate_id(profile_id, "profile_id")
    try:
        for kind in ("tombstones", "owners"):
            record = read_optional(client, control_uri(root, kind, pid))
            if record is None:
                continue
            verified(record)
            if record.get("profile_id") != pid or record.get("storage_scope") != root or record.get("storage_identity") != identity(client, root):
                raise ValueError("屏障作用域错误")
            # 已释放的 owner 只作审计，不再阻断写入；它只能由删除协议在
            # 证明零删除后写入，且必须带释放时间与原因。
            if (kind == "owners" and record.get("schema_version") == "profile_delete_owner.v1"
                    and record.get("state") == "released" and type(record.get("released_at")) is int
                    and record.get("reason") == "no_object_deleted"):
                continue
            if _actor.get() == (pid, record.get("command_id")):
                continue
            raise StorageError("档案已删除或删除未完成，旧操作不可继续", code="profile_deleted" if kind == "tombstones" else "deleting")
    except StorageError:
        raise
    except Exception as exc:
        raise StorageError("档案屏障不可核验，操作未执行", code="persistence_failed") from exc


@contextmanager
def deleting(profile_id, command_id):
    token = _actor.set((profile_id, command_id))
    try:
        yield
    finally:
        _actor.reset(token)


@contextmanager
def deleting_batch(batch_id, member_commands):
    """批删除执行上下文：允许写本批命令记录及各成员档案控制记录。"""
    token = _actor.set(("__batch__", batch_id, dict(member_commands)))
    try:
        yield
    finally:
        _actor.reset(token)


def owner_from_uri(uri, root):
    if not isinstance(uri, str) or not uri.startswith(root + "/"):
        return None
    parts = uri[len(root) + 1:].split("/")
    if len(parts) > 1 and parts[0] in {"profiles", "feedback-note-index", "episode-claims"}:
        return parts[1]
    if len(parts) == 2 and parts[0] == "feedback-note-manifests":
        return parts[1].removesuffix(".json")
    return None


def content_profiles(value):
    """只采用结构字段作为归属，不按名字或内容子串推断。"""
    found = set()
    if isinstance(value, dict):
        pid = value.get("profile_id")
        if isinstance(pid, str) and pid:
            found.add(pid)
        for child in value.values():
            found.update(content_profiles(child))
    elif isinstance(value, list):
        for child in value:
            found.update(content_profiles(child))
    return found


def guard_mutation(client, root, uri, content=None, *, read_existing=False):
    """Adapter 最后一跳强制检查：路径、结构身份及已删除命令去重索引。"""
    if not isinstance(uri, str) or not uri.startswith(root + "/"):
        return
    if uri.startswith(root + "/profile-deletion/"):
        # 控制记录只能由删除执行上下文写；只读预览无此权限。
        actor = _actor.get()
        value = strict_json(content) if content is not None else read_optional(client, uri)
        if actor is not None and len(actor) == 3 and actor[0] == "__batch__" and isinstance(value, dict):
            batch_id, members = actor[1], actor[2]
            if value.get("batch_id") == batch_id and uri == control_uri(root, "commands", batch_id):
                return
            pid, cid = value.get("profile_id"), value.get("command_id")
            if isinstance(pid, str) and isinstance(cid, str) and members.get(pid) == cid:
                return
        allowed = actor is not None and len(actor) == 2 and isinstance(value, dict) and value.get('command_id') == actor[1]
        if allowed and '/profile-deletion/progress/' in uri:
            command = read_optional(client, control_uri(root, 'commands', actor[1]))
            allowed = command is not None and verified(command).get('profile_id') == actor[0]
        else:
            allowed = allowed and value.get('profile_id') == actor[0]
        if not allowed:
            from app.storage.local_document_store import StorageError
            raise StorageError("删除控制记录只允许协议服务写入", code="forbidden")
        return
    ids = set()
    direct = owner_from_uri(uri, root)
    if direct:
        ids.add(direct)
    if content is not None:
        try:
            ids.update(content_profiles(strict_json(content)))
        except (ValueError, TypeError):
            if direct:
                raise
    # 全局记录删除必须先读到其归属；缺失保持幂等语义。
    elif not direct and read_existing:
        # 目录没有可读内容；对目录调用 read_content 会以
        # "Directory URI is not readable as a file" 失败，从而阻断合法删除。
        directory = False
        try:
            directory = bool(client.stat_strict(uri).get("isDir"))
        except Exception:
            directory = False
        if not directory:
            existing = read_optional(client, uri)
            if existing:
                ids.update(content_profiles(existing))
    namespace = uri[len(root) + 1:].split("/")[0]
    if namespace in {"profile-commands", "follow-up-admissions", "feedback-complete-commands"}:
        cid = uri.rsplit("/", 1)[-1].removesuffix(".terminal").removesuffix(".json").removesuffix(".terminal")
        index = read_optional(client, control_uri(root, "command-index", cid))
        if index is not None:
            verified(index)
            ids.add(index["profile_id"])
    if namespace == "follow-up-admissions" and not ids and content is not None:
        value = strict_json(content)
        if value.get("schema_version") == "follow_up_terminal.v1":
            from app.storage.local_document_store import LocalURIBuilder
            admission = read_optional(client, LocalURIBuilder(user_namespace=root).follow_up_admission(value["command_id"]))
            if admission is None or digest(admission) != value.get("admission_sha256"):
                from app.storage.local_document_store import StorageError
                raise StorageError("终态缺少可信受理归属", code="persistence_failed")
            ids.update(content_profiles(admission))
    for pid in ids:
        assert_writable(client, root, pid)


def assert_profile_available(profile_id):
    """业务入口及旧重放共用；不写数据、不建立会话。"""
    if not profile_id:
        return
    from app.storage.local_document_store import local_document_client
    from app.storage.local_document_store import local_uri
    with storage_exclusive(local_document_client, local_uri.user_root):
        assert_writable(local_document_client, local_uri.user_root, profile_id)


def assert_command_available(client, root, command_id):
    record = read_optional(client, control_uri(root, "command-index", command_id))
    if record is not None:
        verified(record)
        assert_writable(client, root, record["profile_id"])
