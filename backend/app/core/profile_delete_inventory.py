"""公开存储全量盘点：文件级冻结、关联归属与本地日志计划。"""
import hashlib
from concurrent.futures import ThreadPoolExecutor

from app.storage.profile_barrier import strict_json, content_profiles, digest
from app.storage.openviking_client import ResourceNotFound, OpenVikingError
from app.storage.deletion_local import read_bytes, plan_queue, plan_journal, local_item
from app.storage.openviking_uri import validate_id


NAMESPACES = ("profiles", "feedback-notes", "feedback-note-index", "feedback-note-manifests",
              "feedback-complete-commands", "feedback-sessions", "follow-up-admissions", "follow-up-terminals",
              "episode-claims", "invocations", "profile-commands", "sessions", "chat-spaces",
              "profile-delete-commands", "operator-profile")
EXCLUSIONS = sorted(["其他档案与自由对话", "知识、规则、交互资产与配置", "未核验的离线设备与备份副本"])


def raw_digest(raw):
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _inventory_profile_version(profile):
    version = profile.get("version", 1)
    if type(version) is not int or version < 1:
        return None
    return version


def workflows_in(value):
    result = set()
    if isinstance(value, dict):
        wf = value.get("workflow_id")
        if isinstance(wf, str) and wf:
            result.add(wf)
        for child in value.values():
            result.update(workflows_in(child))
    elif isinstance(value, list):
        for child in value:
            result.update(workflows_in(child))
    return result


class InventoryBuilder:
    def __init__(self, client, uri, instance, queue_path, journal_path, max_objects=16000, max_bytes=2097152):
        self.client, self.uri, self.instance = client, uri, instance
        self.queue_path, self.journal_path = queue_path, journal_path
        self.max_objects, self.max_bytes = max_objects, max_bytes
        self.nodes = {}

    def walk(self, root):
        # Workers only fetch independent objects; inventory validation/mutation
        # remains single-threaded. One pool per namespace bounds concurrency.
        with ThreadPoolExecutor(max_workers=8) as pool:
            pending = [(root, None)]
            while pending:
                batch, pending = pending[:32], pending[32:]
                for (path, expected), result in zip(batch, pool.map(self._fetch_node, [p for p, _ in batch])):
                    if result is None:
                        if expected is not None:
                            raise ValueError('枚举期间对象消失')
                        continue
                    node, children = result
                    if path in self.nodes or len(self.nodes) >= self.max_objects:
                        raise ValueError('枚举重复对象或清单超出配置容量')
                    if expected is not None and node[0] != expected:
                        raise ValueError('枚举期间对象类型变化')
                    self.nodes[path] = node
                    seen = set()
                    for child in children:
                        uri = child.get('uri')
                        if (not isinstance(uri, str) or uri.rsplit('/', 1)[0] != path
                                or uri in seen or type(child.get('isDir')) is not bool):
                            raise ValueError('枚举路径、重复或类型无效')
                        if uri.rsplit('/', 1)[-1] not in {'.abstract.md', '.overview.md'}:
                            validate_id(uri.rsplit('/', 1)[-1])
                        seen.add(uri)
                        pending.append((uri, child['isDir']))
                    if len(pending) + len(self.nodes) > self.max_objects:
                        raise ValueError('清单超出配置容量')

    def _fetch_node(self, root):
        try:
            stat = self.client.stat_strict(root)
        except ResourceNotFound:
            return None
        directory = stat.get('isDir')
        if type(directory) is not bool:
            raise ValueError('状态缺少目录判据')
        raw = value = None
        children = []
        if directory:
            kwargs = {'show_all_hidden': True} if hasattr(self.client, 'prepare_profile_deletion') else {}
            children = self.client.list_children_strict(root, **kwargs)
        else:
            raw = self.client.read_content(root)
            value = {} if root.rsplit('/', 1)[-1] in {'.abstract.md', '.overview.md'} else strict_json(raw)
            if value is None:
                value = {}
            if not isinstance(value, dict):
                raise ValueError('健康关联对象不是 JSON 对象')
        return (directory, raw, value), children

    def discover_scope(self):
        """Root enumeration is the discovery authority, not the known-name list."""
        self.nodes = {}
        kwargs = {'show_all_hidden': True} if hasattr(self.client, 'prepare_profile_deletion') else {}
        rows = self.client.list_children_strict(self.uri.user_root, **kwargs)
        known = set(NAMESPACES) | {'.abstract.md', '.overview.md', 'profile-deletion'}
        seen = set()
        for row in rows:
            path = row.get('uri')
            if (not isinstance(path, str) or path.rsplit('/', 1)[0] != self.uri.user_root
                    or path in seen or type(row.get('isDir')) is not bool):
                raise ValueError('作用域根枚举不可核验')
            name = path.rsplit('/', 1)[-1]
            if name not in known or row['isDir'] != (name not in {'.abstract.md', '.overview.md'}):
                raise ValueError('作用域根发现未知对象或类型')
            seen.add(path)
            # Permanent deletion credentials are explicit control exclusions;
            # they never become clinical rebuild input or deletion inventory.
            if name != 'profile-deletion':
                self.walk(path)
        return self.nodes

    def build(self, pid, version):
        from app.storage.profile_barrier import owner_from_uri
        self.discover_scope()
        profile_uri = self.uri.profile(pid)
        if profile_uri not in self.nodes:
            raise ResourceNotFound("档案不存在")
        profile = self.nodes[profile_uri][2]
        if profile.get("profile_id") != pid or _inventory_profile_version(profile) != version:
            raise OpenVikingError("档案版本已变化", code="version_conflict")
        owners, workflows, command_ids = {}, {}, set()
        for path, (directory, raw, value) in self.nodes.items():
            if directory:
                continue
            ids = content_profiles(value)
            direct = owner_from_uri(path, self.uri.user_root)
            if direct:
                ids.add(direct)
            if len(ids) > 1:
                raise ValueError("对象跨档案或含共享引用")
            owners[path] = next(iter(ids), None)
            owner = owners[path]
            if owner:
                for wf in workflows_in(value):
                    if wf in workflows and workflows[wf] != owner:
                        # 只拒绝会波及本次删除目标的跨档案工作流；历史脏数据
                        # 若仅存在于两个非目标档案之间，不得让整库删除永久不可用。
                        if pid in {workflows[wf], owner}:
                            raise ValueError("工作流跨档案")
                        continue
                    workflows[wf] = owner
            if owner == pid:
                namespace = path[len(self.uri.user_root) + 1:].split("/")[0]
                if namespace in {"sessions", "chat-spaces", "profile-delete-commands", "operator-profile"}:
                    raise ValueError("目标含无法安全拆分的共享或旧删除引用")
                if namespace == "profile-commands" and value.get("state") == "prepared":
                    raise OpenVikingError("目标存在未提交档案命令", code="workflow_busy")
                if namespace == "feedback-complete-commands" and value.get("response") is None:
                    raise OpenVikingError("目标存在未完成反馈", code="workflow_busy")
                if "/confirm-stages/" in path and path.rsplit('/', 1)[-1] not in {'.abstract.md', '.overview.md'} and value.get("phase") not in {"completed", "done", "closed"}:
                    raise OpenVikingError("确认阶段尚未完成", code="workflow_busy")
                cid = value.get("command_id")
                if isinstance(cid, str):
                    command_ids.add(validate_id(cid))

        # 全局 terminal 没有 profile_id，优先以完整 admission 摘要证明归属。
        # 受理缺失或摘要不符时：若终态正文只引用本次目标，随目标删除；若还牵涉
        # 其他档案则无法判定归属，仍然阻断；若只涉及非目标或已消失档案，则保留，
        # 不得让历史残留使整库档案永久无法删除。
        for path, (_, _, value) in self.nodes.items():
            if value is None or value.get("schema_version") != "follow_up_terminal.v1":
                continue
            admission_path = self.uri.follow_up_admission(value.get("command_id"))
            admission = self.nodes.get(admission_path)
            if not admission or admission[2] is None or digest(admission[2]) != value.get("admission_sha256"):
                referenced = content_profiles(value)
                if referenced == {pid}:
                    owners[path] = pid
                elif pid in referenced:
                    raise ValueError("终态与受理不配对")
                continue
            owners[path] = owners.get(admission_path)
        self._feedback_closure(pid, owners)
        self._validate_global(owners, pid)
        deleted_paths = {path for path, owner in owners.items() if owner == pid}
        items = []
        for path, (directory, raw, value) in self.nodes.items():
            direct = owner_from_uri(path, self.uri.user_root)
            owner = direct if directory else owners.get(path)
            target = owner == pid
            relative = path[len(self.uri.user_root) + 1:].split("/")
            episode = relative[3] if len(relative) > 3 and relative[0] == "profiles" and relative[2] == "episodes" else None
            if target and relative[0] == "profiles":
                self._validate_profile_object(relative, directory, value)
            items.append({"kind": "ov", "object_id": path, "logical_uri": path, "storage_identity": self.instance,
                          "object_version": None, "is_directory": directory, "owner_profile_id": owner,
                          "episode_id": episode, "expected_digest": None if directory else raw_digest(raw),
                          "disposition": "delete" if target else "rebuild" if
                          path.rsplit('/', 1)[-1] in {'.abstract.md', '.overview.md'} and
                          any(p.startswith(path.rsplit('/', 1)[0] + '/') for p in deleted_paths) else "retain"})
        qraw, jraw = read_bytes(self.queue_path), read_bytes(self.journal_path)
        planned_q, lines = plan_queue(qraw, pid, self.uri.user_root)
        planned_j, ids, unattributed = plan_journal(jraw, pid, workflows, profile.get("created_at"))
        items.extend([local_item("local_queue", pid, qraw, planned_q, lines),
                      local_item("local_journal", pid, jraw, planned_j, ids, unattributed)])
        command_ids.update(ids)
        items.sort(key=lambda item: (item["kind"], item["object_id"]))
        envelope = {"schema_version": "profile_delete_inventory.v1", "instance_fingerprint": self.instance,
                    "storage_scope": self.uri.user_root, "profile_id": pid, "expected_version": version,
                    "items": items, "exclusions": EXCLUSIONS}
        from app.domain.feedback import canonical_json_rfc8785
        if len(items) > self.max_objects or len(canonical_json_rfc8785(envelope).encode("utf-8")) > self.max_bytes:
            raise ValueError("完整清单超过配置容量，未截断")
        return envelope, profile, workflows, sorted(command_ids)

    @staticmethod
    def _known_profile_path(parts, directory=True):
        groups = {'events', 'reasoning', 'reviews', 'confirmations', 'confirm-stages', 'analysis-invalidations', 'review-resumes', 'analysis-runs', 'round-consults'}
        if parts[-1] in {'.abstract.md', '.overview.md'}:
            return not directory and InventoryBuilder._known_profile_path(parts[:-1], True)
        if len(parts) == 2:
            return directory
        if parts[2] == 'profile.json':
            return len(parts) == 3 and not directory
        if parts[2] == 'delete-commands':
            return (len(parts) == 3 and directory) or (len(parts) == 4 and not directory and parts[3].endswith('.json'))
        if parts[2] != 'episodes':
            return False
        if len(parts) <= 4:
            return directory
        if len(parts) == 5:
            return parts[4] in groups if directory else parts[4] in {'episode.json', 'projection.json', 'round-index.json', 'pending-prescription-draft.json', 'draft-transfer-owner.json', 'draft-transfer-owner.json.intent'}
        return len(parts) == 6 and parts[4] in groups and not directory and parts[5].endswith('.json')

    @staticmethod
    def _validate_profile_object(parts, directory, value):
        if not InventoryBuilder._known_profile_path(parts, directory):
            raise ValueError('档案中发现未知路径或对象类型')
        if directory or parts[-1] in {'.abstract.md', '.overview.md'}:
            return
        pid = parts[1]
        eid = parts[3] if parts[2] == 'episodes' else None
        name = parts[-1]
        if name.startswith('draft-transfer-owner.'):
            # A transfer owner is an unresolved operation, never disposable data.
            raise OpenVikingError('档案含未决迁移屏障', code='workflow_busy')
        if len(parts) == 6 and parts[4] == 'events':
            from app.domain.events import LedgerEvent
            if value.get('schema_version') != '1.0.0' or not {'event_id', 'event_type', 'workflow_id', 'command_id', 'invocation_id', 'profile_id', 'episode_id', 'payload', 'config_versions'} <= set(value):
                raise ValueError('未知或不完整账本事件')
            LedgerEvent.model_validate(value)
            if value['event_id'] + '.json' != name or value['profile_id'] != pid or value['episode_id'] != eid:
                raise ValueError('账本事件路径身份不一致')
            return
        if len(parts) == 6 and parts[4] == 'confirm-stages':
            from app.core.confirm_stage_service import _validate_stage
            _validate_stage(value, name.removesuffix('.json'))
            if value['profile_id'] != pid or value['episode_id'] != eid:
                raise ValueError('确认阶段路径身份不一致')
            return
        if len(parts) == 6 and parts[4] == 'round-consults':
            from app.storage.round_consult_store import validate_round_consult
            validate_round_consult(value, pid, eid, name)
            return
        if len(parts) == 6 and parts[4] == 'analysis-runs':
            if (value.get('schema_version') != 'analysis_run.v1' or value.get('profile_id') != pid
                    or value.get('episode_id') != eid or value.get('run_id') != name.removesuffix('.json')
                    or not isinstance(value.get('snapshot'), dict) or not isinstance(value.get('events'), list)):
                raise ValueError('分析运行记录路径或结构不可核验')
            return
        if len(parts) == 6 and parts[4] == 'review-resumes':
            from app.storage.review_resume_store import validate_review_resume
            validate_review_resume(value, pid, eid, name.removesuffix('.json'))
            return
        if name == 'round-index.json':
            from app.storage.profile_store import validate_round_index
            validate_round_index(value, pid, eid)
            return
        if name == 'pending-prescription-draft.json':
            from app.core.pending_draft_service import DRAFT_SCHEMA_VERSION
            if value.get('schema_version') != DRAFT_SCHEMA_VERSION or not value.get('draft_id') or not value.get('workflow_id') or type(value.get('state_version')) is not int:
                raise ValueError('未知或不完整草稿格式')
        elif 'schema_version' in value and not (name == 'profile.json' and value['schema_version'] == 'sample_profile.v1'):
            raise ValueError('该文件出现未知schema')
        if name in {'profile.json', 'episode.json', 'projection.json', 'pending-prescription-draft.json'}:
            if value.get('profile_id') != pid or eid is not None and value.get('episode_id') != eid:
                raise ValueError('元数据路径身份不一致')
            if name == 'profile.json' and (not isinstance(value.get('name'), str) or _inventory_profile_version(value) is None):
                raise ValueError('档案格式不可核验')
            if name == 'projection.json' and (type(value.get('projection_version')) is not int or not isinstance(value.get('confirmed_facts'), dict)):
                raise ValueError('投影格式不可核验')
        elif parts[2] == 'delete-commands':
            if value.get('profile_id') != pid or value.get('command_id') + '.json' != name or value.get('state') != 'deleted':
                raise ValueError('旧病程删除凭证不可核验')
        elif parts[4] == 'analysis-invalidations':
            scope = value.get('scope')
            if (value.get('schema_version') != 'analysis_invalidation.v1' or value.get('state') != 'invalidated'
                    or not isinstance(scope, dict) or set(scope) != {'profile_id', 'episode_id', 'workflow_id'}
                    or scope.get('profile_id') != pid or scope.get('episode_id') != eid
                    or not isinstance(scope.get('workflow_id'), str) or not scope['workflow_id']
                    or str(value.get('input_snapshot_id')) + '.json' != name):
                raise ValueError('分析作废记录格式或作用域不可核验')
        elif parts[4] in {'reasoning', 'reviews'}:
            payload, identifier = ('inference', 'run_id') if parts[4] == 'reasoning' else ('review', 'review_id')
            if set(value) != {payload, identifier, 'round'} or type(value['round']) is not int or value['round'] not in {1, 2} or not isinstance(value[payload], dict) or value[identifier] + '.json' != name:
                raise ValueError('推理或审验记录格式不可核验')
        elif parts[4] == 'confirmations':
            if value.get('action') not in {'confirm', 'reject'} or not isinstance(value.get('accepted_candidate_ref'), dict):
                raise ValueError('确认记录格式不可核验')

    def _validate_global(self, owners, pid):
        from app.storage.episode_publication import validate_command_record
        from app.storage.feedback_note_store import FeedbackNoteStore
        store = FeedbackNoteStore(self.client, self.uri)
        for path, (directory, _, value) in self.nodes.items():
            if directory or path.rsplit('/', 1)[-1] in {'.abstract.md', '.overview.md'}:
                continue
            relative = path[len(self.uri.user_root) + 1:].split("/")
            namespace = relative[0]
            if namespace == "profile-commands":
                if value.get("schema_version") == "profile_command_target.v1":
                    from app.storage.profile_barrier import verified
                    verified(value)
                    parent = self.nodes.get(self.uri.profile_command(value.get("command_id")))
                    if not parent:
                        # 只有可核验的存活档案才受"未完成命令"约束：必须有匹配的
                        # profile_id、非空姓名与整数版本。历史测试遗留的残缺
                        # profile.json 不是存活档案，其目标屏障不构成未完成命令。
                        node = self.nodes.get(self.uri.profile(value.get("profile_id")))
                        alive = (node is not None and isinstance(node[2], dict)
                                 and node[2].get("profile_id") == value.get("profile_id")
                                 and isinstance(node[2].get("name"), str) and bool(node[2].get("name"))
                                 and type(node[2].get("version")) is int)
                        if not alive:
                            continue
                        if pid != value.get("profile_id"):
                            continue
                        raise ValueError("档案命令 owner 缺少配对")
                    if parent[2].get("profile_id") != value.get("profile_id") or parent[2].get("request_hash") != value.get("request_hash"):
                        # 仅当本次删除目标牵涉该命令时才阻断；非目标之间的
                        # 历史错配不得让其他档案的删除永久不可用。
                        if pid in {value.get("profile_id"), parent[2].get("profile_id")}:
                            raise ValueError(
                                "档案命令 owner 配对不一致: profile=%s command=%s parent_profile=%s"
                                % (value.get("profile_id"), value.get("command_id"), parent[2].get("profile_id")))
                        continue
                else:
                    validate_command_record(value, value.get("command_id"), self.uri.user_root)
            elif namespace == "feedback-notes":
                store._validate_note(value, path)
            elif namespace == "feedback-complete-commands":
                store._validate_complete_command(value, value.get("command_id"), path)
            elif namespace == "profiles" and "/confirm-stages/" in path:
                from app.core.confirm_stage_service import _validate_stage
                _validate_stage(value, value.get("command_id"))
            elif namespace in {"feedback-note-index", "feedback-note-manifests", "episode-claims", "follow-up-admissions"}:
                if not owners.get(path):
                    raise ValueError("全局关联对象缺少归属")

    def _feedback_closure(self, pid, owners):
        from app.storage.feedback_note_store import FeedbackNoteStore
        store = FeedbackNoteStore(self.client, self.uri)
        for path, (_, _, note) in self.nodes.items():
            if note is None or owners.get(path) != pid or not path.startswith(self.uri.feedback_notes_dir() + "/"):
                continue
            fid = note.get("feedback_id")
            index = self.nodes.get(self.uri.feedback_note_index(pid, fid))
            manifest = self.nodes.get(self.uri.feedback_note_manifest(pid))
            if not index or not manifest:
                raise ValueError("注记、索引和水位不闭合")
            store._validate_manifest(manifest[2], pid, self.uri.feedback_note_manifest(pid))
            if index[2].get("note_ref") != path or index[2].get("note_sha256") != digest(note):
                raise ValueError("注记索引内容不一致")
            if not any(e.get("feedback_id") == fid and e.get("note_sha256") == digest(note) for e in manifest[2]["entries"]):
                raise ValueError("注记水位内容不一致")
        for path, (_, _, value) in self.nodes.items():
            if value is None or owners.get(path) != pid:
                continue
            if path.startswith(self.uri.feedback_note_index_dir(pid) + "/"):
                if self.uri.feedback_note(value.get("feedback_id")) not in self.nodes:
                    raise ValueError("孤儿反馈索引")
