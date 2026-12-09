"""Storage adapters for feedback scope and history reads."""

from app.storage.feedback_note_store import FeedbackNoteStore

from .facts import FeedbackSessionError


def read_feedback_scope(kind, profile_id, resource_id, *, profile_store=None, note_store=None):
    """使用项目公开 Adapter 读取原始对象，不以路径存在替代内容归属。"""
    from app.storage.profile_store import operator_profile_store
    store = profile_store if profile_store is not None else operator_profile_store
    from app.storage.profile_barrier import assert_writable
    assert_writable(store.client, store.uri.user_root, profile_id)
    if kind == "profile":
        return store.get_profile(resource_id)
    if kind == "episode":
        owner = store._target_episode_command(profile_id, resource_id)
        if owner is not None and owner.get("state") != "committed":
            raise FeedbackSessionError("病程存在未完成的发布命令", "workflow_busy", 409)
        return store.get_episode(profile_id, resource_id)
    if kind == "note":
        return (note_store if note_store is not None else FeedbackNoteStore()).get_feedback_note(profile_id, resource_id)
    raise ValueError("不支持的反馈来源类型")


def check_feedback_new_episode_target(profile_id, episode_id, *, profile_store=None):
    from app.storage.profile_store import operator_profile_store
    from app.storage.local_document_store import ResourceNotFound
    store = profile_store if profile_store is not None else operator_profile_store
    command = store._target_episode_command(profile_id, episode_id)
    if command is not None and command.get("state") != "committed":
        raise FeedbackSessionError("预留病程存在未完成的发布命令", "workflow_busy", 409)
    if store.get_episode(profile_id, episode_id) is not None:
        raise FeedbackSessionError("预留病程 ID 已被占用", "episode_id_conflict", 409)
    try:
        store.client.stat_strict(store.uri.episode_dir(profile_id, episode_id))
    except ResourceNotFound:
        return
    raise FeedbackSessionError("预留病程目录已存在，不能证明未占用", "recovery_verification_required", 409)


def read_feedback_history(profile_id, history_refs_max=20, *, profile_store=None, client=None, uri_builder=None):
    """公开枚举病程及事件，失败向上传播，不使用会吞掉缺项的投影读取。"""
    from app.domain.events import LedgerEvent
    from app.storage.profile_store import operator_profile_store
    from app.storage.local_document_store import local_document_client
    from app.storage.local_document_store import local_uri
    store = profile_store if profile_store is not None else operator_profile_store
    api = client if client is not None else local_document_client
    uris = uri_builder if uri_builder is not None else local_uri
    episodes = store.list_episodes(profile_id)
    refs = []
    for episode in episodes:
        episode_id = episode["episode_id"]
        if episode.get("profile_id") != profile_id:
            raise ValueError("历史病程跨档案")
        directory = uris.episode_events_dir(profile_id, episode_id)
        for uri in api.list_child_uris(directory):
            if not uri.endswith(".json"):
                continue
            event = LedgerEvent.model_validate_json(api.read_content(uri))
            if event.profile_id != profile_id or event.episode_id != episode_id:
                raise ValueError("历史事件跨档案或病程")
            if uri != uris.event(profile_id, episode_id, event.event_id):
                raise ValueError("历史事件路径与 ID 不一致")
            refs.append({"profile_id": profile_id, "episode_id": episode_id, "event_id": event.event_id,
                         "recommendation_id": event.payload.get("recommendation_id"),
                         "run_id": event.payload.get("run_id"), "recorded_at": event.recorded_at,
                         "occurred_at": event.occurred_at, "role": "historical_reference",
                         "current_fact_admitted": False})
    return sorted(refs, key=lambda ref: (ref["occurred_at"] if ref["occurred_at"] is not None else -1,
                                       ref["recorded_at"], ref["event_id"]), reverse=True)[:history_refs_max]
