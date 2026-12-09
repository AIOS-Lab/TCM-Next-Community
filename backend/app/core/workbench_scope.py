"""工作台作用域容器。

容器只在前门通过后建立，不代表正式健康档案。
持久字段严格限于计划 §2.3.3。

作用域标识铸造（2026-09-29 本工程 SPEC §6.6 / 缺陷 B1）：
- ``default_profile`` / ``default_episode`` 只是占位，绝不允许在其下创建或写入
  任何业务容器。省略 ``profile_id`` / ``episode_id`` 的请求共享同一个占位容器，
  会把 B 患者的事实写进 A 的档案（跨患者串档）。
- 因此容器建立前必须先为占位作用域铸造真实标识（``profile-<hex>`` /
  ``episode-<hex>``）并写回会话，之后的所有读写都落在真实标识下。
"""
from __future__ import annotations

import time
import uuid
from typing import Any

from app.storage.profile_store import OperatorProfileStore, profile_timestamp_ms


_ALLOWED_PROFILE_FIELDS = {
    "profile_id", "name", "gender", "birth_year",
    "relationship_tag", "constitution", "created_at", "updated_at", "version",
}

# 占位作用域：不是真实作用域，禁止承载任何业务容器。
PLACEHOLDER_PROFILE_IDS = frozenset({"", "default_profile"})
PLACEHOLDER_EPISODE_IDS = frozenset({"", "default_episode"})

PROFILE_ID_PREFIX = "profile-"
EPISODE_ID_PREFIX = "episode-"


def _birth_year(age: Any) -> int | None:
    if not isinstance(age, int):
        return None
    return time.localtime().tm_year - age


def is_placeholder_profile(profile_id: Any) -> bool:
    """占位档案标识判定（None / 空串 / default_profile 均视为未绑定）。"""
    return profile_id is None or str(profile_id) in PLACEHOLDER_PROFILE_IDS


def is_placeholder_episode(episode_id: Any) -> bool:
    """占位病程标识判定（None / 空串 / default_episode 均视为未绑定）。"""
    return episode_id is None or str(episode_id) in PLACEHOLDER_EPISODE_IDS


def mint_scope_ids(session) -> tuple[str, str]:
    """为占位作用域铸造真实标识并写回会话。

    返回 ``(profile_id, episode_id)``：已是真实标识的原样返回，
    占位的按 ``profile-<hex>`` / ``episode-<hex>`` 铸造后写回会话。
    """
    if is_placeholder_profile(getattr(session, "profile_id", None)):
        session.profile_id = f"{PROFILE_ID_PREFIX}{uuid.uuid4().hex[:12]}"
    if is_placeholder_episode(getattr(session, "episode_id", None)):
        session.episode_id = f"{EPISODE_ID_PREFIX}{uuid.uuid4().hex[:12]}"
    return session.profile_id, session.episode_id


def ensure_scope_container(session, cmd, store: OperatorProfileStore | None = None) -> dict[str, Any]:
    """创建或复用 Profile，并幂等补建 Episode。

    进入本函数时必须已经通过前门；但作用域可能仍是占位（前端省略了
    profile_id / episode_id，或纯 SSE 预连接先建了会话）。任何占位标识
    **先铸造真实标识**再建容器，绝不在占位 id 下写入姓名、主诉等业务内容。
    """
    store = store or OperatorProfileStore()
    mint_scope_ids(session)
    snapshot = (cmd.input or {}).get("profile_snapshot") or {}
    existing = store.get_profile(session.profile_id)
    if existing is None:
        now = profile_timestamp_ms(int(time.time() * 1000))
        profile = {
            "profile_id": session.profile_id,
            "name": snapshot.get("name") or "",
            "gender": snapshot.get("gender") or "unknown",
            "birth_year": _birth_year(snapshot.get("age")),
            "relationship_tag": "",
            "constitution": "",
            "created_at": now,
            "updated_at": now,
            "version": 1,
        }
        unexpected = set(profile) - _ALLOWED_PROFILE_FIELDS
        if unexpected:
            raise ValueError(f"容器字段超出白名单：{sorted(unexpected)}")
        store.save_profile(session.profile_id, profile)
        existing = profile

    from app.core.profile_command_service import ProfileCommandService
    service = ProfileCommandService(store)
    original = service._read(store.uri.profile_command(cmd.command_id))
    episode = None if original is not None else store.get_episode(session.profile_id, session.episode_id)
    if episode is None:
        payload = {"chief_complaint": cmd.chief_complaint or "",
                   "encounter_type": "follow_up" if cmd.encounter_type == "follow_up" else "first_visit"}
        if original is not None:
            service._validate_record(original, cmd.command_id, session.profile_id)
            if original["action"] != "create_episode" or original["episode_id"] != session.episode_id:
                raise ValueError("命令容器作用域不匹配")
            planned = original["planned_record"]
            if "source_episode_id" in planned:
                payload["source_episode_id"] = planned["source_episode_id"]
        episode = store.create_episode(session.profile_id, session.episode_id, payload, command_id=cmd.command_id)
    # profile_id / episode_id 一并给出：调用方与测试据此断言真实作用域，
    # 不允许再从 session 读回一个可能是占位的旧值。
    return {
        "profile": existing,
        "episode": episode,
        "profile_id": session.profile_id,
        "episode_id": session.episode_id,
    }
