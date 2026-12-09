"""Workflow session event cache and SSE delivery."""

import asyncio
import time
from typing import Any, AsyncGenerator, Dict, List, Optional

from app.core.config_manager import config_manager
from app.core.intake_flow import IntakeReviewContinuation
from app.domain import ChannelType, CommandResponse, EncounterStateMachine
from app.storage.openviking_client import OpenVikingError
from app.storage.profile_barrier import assert_profile_available

from .journal import _wf


class OrchestratorSession:
    """单个工作流的运行时活跃会话"""

    def __init__(self, workflow_id: str, profile_id: Optional[str] = None, episode_id: Optional[str] = None):
        self.workflow_id = workflow_id
        self.profile_id = profile_id or "default_profile"
        self.episode_id = episode_id or "default_episode"
        self.channel = ChannelType.WORKBENCH.value
        # 当前接诊类型（first_visit / follow_up）。由接诊链在收到命令时写入，
        # 供调整与研析等后续动作取用真实场景，避免一律退回初诊。
        self.encounter_type: Optional[str] = None
        self.state_machine = EncounterStateMachine()
        self.processed_commands: Dict[str, CommandResponse] = {}
        self.event_cache: List[Dict[str, Any]] = []
        self.event_subscribers: List[asyncio.Queue] = []
        self.last_result: Optional[Dict[str, Any]] = None
        self.last_decision: Optional[str] = None
        self.last_band: Optional[str] = None
        self.last_review_version: Optional[int] = None
        self.intake_review_retry: Optional[IntakeReviewContinuation] = None
        self.intake_command_running = False
        self.current_invocation_id: Optional[str] = None
        self.current_fact_revision: Optional[int] = None
        self._seq = 0

    def broadcast_event(self, event_type: str, data: Dict[str, Any]) -> Dict[str, Any]:
        _wf("assert_profile_available", assert_profile_available)(self.profile_id)
        enriched = dict(data) if isinstance(data, dict) else {"value": data}
        enriched.setdefault("workflow_id", self.workflow_id)
        if self.current_invocation_id:
            enriched.setdefault("invocation_id", self.current_invocation_id)
        if self.current_fact_revision is not None:
            enriched.setdefault("fact_revision", self.current_fact_revision)
        self._seq += 1
        payload = {"id": str(self._seq), "event": event_type, "data": enriched, "timestamp": int(time.time())}
        self.event_cache.append(payload)
        cap = config_manager.config.engineering_thresholds.get("event_cache_capacity", 100)
        if len(self.event_cache) > cap:
            self.event_cache = self.event_cache[-cap:]
        for q in self.event_subscribers:
            try:
                q.put_nowait(payload)
            except Exception:
                pass
        return payload


class SessionEventsMixin:
    async def stream(self, session: OrchestratorSession, last_event_id: Optional[str], replay_only: bool) -> AsyncGenerator[str, None]:
        import json
        _wf("assert_profile_available", assert_profile_available)(session.profile_id)

        # 1. 历史事件重放
        if last_event_id:
            try:
                last_seq = int(last_event_id)
                for cached in session.event_cache:
                    _wf("assert_profile_available", assert_profile_available)(session.profile_id)
                    if int(cached.get("id", 0)) > last_seq:
                        yield f"id: {cached['id']}\nevent: {cached['event']}\ndata: {json.dumps(cached['data'], ensure_ascii=False)}\n\n"
            except ValueError:
                pass

        # 2. 首帧握手帧：强制 ASGI 立即刷出 HTTP 200 响应头与首个 chunk，激活客户端 EventSource.onopen
        yield ": handshake-open\n\n"

        if replay_only:
            return

        q: asyncio.Queue = asyncio.Queue()
        session.event_subscribers.append(q)
        try:
            while True:
                try:
                    evt = await asyncio.wait_for(q.get(), timeout=15.0)
                    _wf("assert_profile_available", assert_profile_available)(session.profile_id)
                    yield f"id: {evt['id']}\nevent: {evt['event']}\ndata: {json.dumps(evt['data'], ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    _wf("assert_profile_available", assert_profile_available)(session.profile_id)
                    # 15s 保活心跳帧，防止代理、网关或操作系统因长连接空闲掐断流
                    yield ": ping\n\n"
        except OpenVikingError:
            yield ": stream-closed\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            if q in session.event_subscribers:
                session.event_subscribers.remove(q)
