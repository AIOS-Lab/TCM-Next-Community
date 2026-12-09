"""删除清单中的本地文件计划；原始字节、意图后原子替换与精确回读。"""
import hashlib
import json
import os
from pathlib import Path

from app.storage.profile_barrier import strict_json, content_profiles, owner_from_uri
from app.storage.local_document_store import validate_id


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def read_bytes(path):
    try:
        return Path(path).read_bytes()
    except FileNotFoundError:
        return None


def atomic_bytes(path, raw):
    """临时文件只属于当前写入者；原子替换后 fsync 文件，POSIX 另同步目录。"""
    import secrets
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    name = path.parent / (path.name + "." + secrets.token_hex(12) + ".tmp")
    try:
        with open(name, "xb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        with open(path, "r+b") as stream:
            os.fsync(stream.fileno())
        if os.name != "nt":
            descriptor = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        if path.read_bytes() != raw:
            raise ValueError("原子写入回读不一致")
    finally:
        if os.path.exists(name):
            os.unlink(name)


def plan_queue(raw, pid, root):
    lines = [] if raw is None else raw.splitlines(keepends=True)
    targets = []
    kept = []
    for ordinal, line in enumerate(lines):
        value = strict_json(line)
        if isinstance(value, dict) and 'event' in value:
            event = value['event']
            fields = {'event_id', 'event_type', 'workflow_id', 'command_id', 'invocation_id',
                      'profile_id', 'episode_id', 'timestamp', 'payload', 'config_versions'}
            if (set(value) != {'event', 'queued_reason'} or not isinstance(value['queued_reason'], str)
                    or not isinstance(event, dict) or set(event) != fields
                    or type(event['timestamp']) is not int or event['timestamp'] < 0
                    or not isinstance(event['payload'], dict) or not isinstance(event['config_versions'], dict)
                    or not isinstance(event['event_type'], str) or not event['event_type']):
                raise ValueError('旧队列结构不可核验')
            for key in ('event_id', 'workflow_id', 'command_id', 'invocation_id', 'profile_id', 'episode_id'):
                validate_id(event[key], key)
            owners = content_profiles(event)
            if len(owners) != 1 or pid in owners:
                raise ValueError('旧队列目标或作用域不可核验')
            # Identified non-target legacy rows are retained byte-for-byte,
            # never migrated, replayed, or given a fabricated storage scope.
            kept.append(line)
            continue
        if not isinstance(value, dict) or not isinstance(value.get("target_uri"), str) or not isinstance(value.get("canonical_content"), str):
            raise ValueError("队列行格式不可核验")
        target = value["target_uri"]
        if not target.startswith(root + "/"):
            raise ValueError("队列跨存储作用域")
        ids = content_profiles(strict_json(value["canonical_content"]))
        direct = owner_from_uri(target, root)
        if direct:
            ids.add(direct)
        if len(ids) != 1:
            raise ValueError("队列归属不唯一")
        if pid in ids:
            targets.append({"ordinal": ordinal, "line_sha256": sha(line)})
        else:
            kept.append(line)
    return b"".join(kept), targets


LEGACY_JOURNAL_FIELDS = frozenset({'command_id', 'conflict', 'current_state', 'current_version', 'data',
                                   'invocation_id', 'message', 'result', 'timestamp', 'workflow_id'})


def legacy_journal_is_foreign(value, created_at):
    """旧格式命令不携带档案字段，只能靠 workflow 归属。

    只有同时满足全部条件才可证明它不属于该档案：仍是无 schema_version 的旧十键结构、
    命令时间可核验、且早于该档案的创建时间。命令只能在档案建立后执行，故其归属
    不可能是该档案。其余无法反驳归属的情形一律阻断，不放行。
    """
    if value.get("schema_version") == "processed_command.v2":
        return False
    if set(value) != LEGACY_JOURNAL_FIELDS:
        return False
    stamp = value.get("timestamp")
    if type(stamp) is not int or stamp < 0:
        return False
    if type(created_at) is not int or created_at <= 0:
        return False
    created_ms = created_at if created_at > 10 ** 12 else created_at * 1000
    return stamp * 1000 < created_ms


def plan_journal(raw, pid, workflows, created_at=None):
    """返回 (计划字节, 目标命令, 保留的历史不可归属命令)。

    不可归属命令仅限可证明早于该档案创建且 workflow 不在任何存活档案中的旧格式记录；
    它们原字节保留、逐条登记，不参与改写，也不冒充已删除。
    """
    if raw is None:
        return b"", [], []
    data = strict_json(raw)
    if not isinstance(data, dict):
        raise ValueError("journal 不是对象")
    kept, targets, unattributed = {}, [], []
    for cid, value in data.items():
        if not isinstance(value, dict):
            raise ValueError("journal 命令损坏")
        response = value.get("response") if value.get("schema_version") == "processed_command.v2" else value
        if not isinstance(response, dict) or response.get("command_id") != cid or not isinstance(response.get("workflow_id"), str):
            raise ValueError("journal 响应身份不可核验")
        owners = content_profiles(value)
        known = workflows.get(response["workflow_id"])
        if known:
            owners.add(known)
        if not owners:
            if not legacy_journal_is_foreign(value, created_at):
                raise ValueError("journal 缺少唯一可信档案归属")
            kept[cid] = value
            unattributed.append(cid)
            continue
        if len(owners) != 1:
            if pid in owners:
                raise ValueError("journal 缺少唯一可信档案归属")
            # 历史脏数据若仅在两个非目标档案之间跨档，且与当前待删档案无关，
            # 保留原字节不改写，避免阻塞其他健康档案的正常删除。
            kept[cid] = value
            continue
        if pid in owners:
            targets.append(cid)
        else:
            kept[cid] = value
    unattributed = sorted(unattributed)
    if not targets:
        return raw, [], unattributed
    planned = json.dumps(kept, ensure_ascii=False, sort_keys=True, allow_nan=False).encode("utf-8")
    return planned, sorted(targets), unattributed


def local_item(kind, pid, raw, planned, targets, unattributed=None):
    key = "target_lines" if kind == "local_queue" else "target_command_ids"
    item = {"kind": kind, "object_id": "pending_events" if kind == "local_queue" else "processed_commands",
            "owner_profile_id": pid, "disposition": "delete" if targets else "retain", "exists": raw is not None,
            "original_sha256": sha(raw) if raw is not None else None, "original_length": len(raw) if raw is not None else None,
            "planned_sha256": sha(planned) if raw is not None else None, "planned_length": len(planned) if raw is not None else None,
            key: targets}
    if kind == "local_journal":
        item["retained_unattributed_command_ids"] = sorted(unattributed or [])
    return item


def verify_local(item, path, *, planned=False):
    raw = read_bytes(path)
    prefix = "planned" if planned else "original"
    if not item["exists"]:
        if raw is not None:
            raise ValueError("原不存在文件已出现")
    elif raw is None or sha(raw) != item[prefix + "_sha256"] or len(raw) != item[prefix + "_length"]:
        raise ValueError("本地文件版本已变化")
    return raw


def verify_local_settled(item, path, *, deleted=True):
    """续办终态的语义核验：允许删除提交后的合法追加写，绝不放过目标残留。

    `verify_local(planned=True)` 要求整文件字节等于冻结快照，用于删除当下的严格
    回读。删除完成后正常业务会向同一文件追加新命令（§10.7 R3 的"提交后合法更新"），
    此时再比整文件哈希会把合法追加误判成坏凭证。本函数只核验删除语义：
    目标命令确已不在（或保留项仍在）、文件结构仍合法。任一不满足仍拒绝。
    """
    raw = read_bytes(path)
    if not item["exists"]:
        if raw is not None:
            raise ValueError("原不存在文件已出现")
        return raw
    if raw is None:
        raise ValueError("删除后的本地文件缺失")
    if item["kind"] == "local_queue":
        existing = {sha(line) for line in raw.splitlines(keepends=True)}
        if deleted:
            if any(target["line_sha256"] in existing for target in item["target_lines"]):
                raise ValueError("已删队列行在续办时重现")
        # retain 项从未被本命令删除：原始完整性由冻结清单校验与执行独占锁保证，
        # 续办终态只需确认文件仍可读且结构合法（合法追加不属于本命令的核验范围）。
        return raw
    data = strict_json(raw)
    if not isinstance(data, dict):
        raise ValueError("journal 结构损坏")
    if deleted:
        if any(cid in data for cid in item["target_command_ids"]):
            raise ValueError("已删目标命令在续办时重现")
        if any(cid not in data for cid in item.get("retained_unattributed_command_ids") or []):
            raise ValueError("不可归属历史命令被误删")
    # retain 项从未被本命令删除，原始完整性由冻结清单校验与执行独占锁保证；
    # 续办终态确认结构合法即可，合法追加不属于本命令的核验范围。
    return raw


def execute_local(item, path, planner):
    """调用者必须已持久回读 intent_recorded，且持有项目 OS 独占锁。"""
    raw = read_bytes(path)
    if raw is not None and sha(raw) == item["planned_sha256"] and len(raw) == item["planned_length"]:
        return verify_local(item, path, planned=True)
    verify_local(item, path)
    planned, targets = planner(raw)
    key = "target_lines" if item["kind"] == "local_queue" else "target_command_ids"
    if targets != item[key] or sha(planned) != item["planned_sha256"] or len(planned) != item["planned_length"]:
        raise ValueError("本地改写计划不可重现")
    atomic_bytes(path, planned)
    return verify_local(item, path, planned=True)
