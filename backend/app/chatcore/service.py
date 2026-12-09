"""app.chatcore.service

自由对话应用核心服务（ChatCoreService）：
- 实现洋葱心与第一层皮交流闭环（Phase 1，大纲 §8）
- 落地极简现实危重症直接拒聊底线（Phase 2，大纲 §9）
- 空间化右栏客观卡片与 Review Agent 审验嫁接（Phase 3，大纲 §10）
- 严格遵循幂等、单写锁、sequence_no 递增与无假成功原则（大纲 §11）
"""

import hashlib
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from app.chatcore.evidence import EvidenceOrchestrator, evidence_orchestrator
from app.chatcore.review_bridge import ReviewBridge, review_bridge
from app.chatcore.schemas import (
    ChatCoreCommand,
    ChatCoreMessage,
    ChatCoreSession,
    ChatCoreTopic,
    ChatMentionRef,
    FreeDialogueEvidenceBundleV1,
)
from app.chatcore.store import ChatCoreStore, chatcore_store
from app.core.agent_gateway import AgentGateway, ModelSeatFailure, agent_gateway

# 现实急危重症现场求助的高确定性识别要素（大纲 §9.1 / §9.3）
_REALTIME_URGENT_SUBJECTS = ("我现在", "我目前", "正在", "突发", "突然", "刚刚", "快救命", "快帮我救命", "家人刚刚", "家人突然", "急救现场")
_REALTIME_CRITICAL_SYMPTOMS = ("剧烈胸痛", "剧烈绞痛", "胸口剧烈", "喘不上气", "大出血", "呼吸骤停", "呼吸不正常", "大量出血", "昏迷", "不省人事", "抽搐不止", "失去意识")
_ACADEMIC_EXCLUSIONS = ("《", "》", "如何辨证", "病机", "学术", "医案", "源流", "篇", "理论", "治法探讨", "如何理解")

EMERGENCY_REFUSAL_TEXT = (
    "当前症状高度疑似急性危重病情，线上程序无法进行现场急救处理，"
    "请立即拨打 120 呼叫急救或由家属立即送往最近医院急诊科，切勿等待线上答复延误救治时间！"
)


class ChatCoreServiceError(Exception):
    """ChatCore 业务异常基类"""

    def __init__(
        self,
        code: int,
        error_code: str,
        message: str,
        *,
        command_id: Optional[str] = None,
        session_id: Optional[str] = None,
        operator_message_id: Optional[str] = None,
        retryable: bool = False,
        editable: bool = False,
    ):
        self.code = code
        self.error_code = error_code
        self.message = message
        self.command_id = command_id
        self.session_id = session_id
        self.operator_message_id = operator_message_id
        self.retryable = retryable
        self.editable = editable
        super().__init__(f"[{code}] {error_code}: {message}")


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


_GREETING_PREFIX_RE = re.compile(
    r"^(请问一下|请问|我想问一下|我想问|我想了解|我想知道|请教一下|请解答|麻烦问一下|咨询一下|请教|你好|您好|在吗|老师好|大夫好|医生好|帮我看下|帮我分析一下|帮我分析下|如何看待|请分析|请辨析|那个|我想讨论一下)[，,、：:\s]*"
)
_QUESTION_SUFFIX_RE = re.compile(
    r"(是什么|有哪些|怎么看|怎么治|怎么办|如何理解|如何鉴别|有何异同|为什么|呢|吗|呀|吧|啊|[？?！!。，,、\s])+$"
)


def _derive_natural_title(user_messages: List[str], formula_names: Optional[List[str]] = None) -> Optional[str]:
    """保留首轮主诉，后续方药焦点出现时演进为最多 80 字的会话语义标题。"""
    cleaned_msgs: List[str] = []
    for raw in user_messages:
        text = (raw or "").strip()
        for _ in range(3):
            text = _GREETING_PREFIX_RE.sub("", text).strip()
        text = _QUESTION_SUFFIX_RE.sub("", text).strip()
        text = re.sub(r"[^\u4e00-\u9fa5A-Za-z0-9《》]", "", text)
        if len(text) >= 3:
            cleaned_msgs.append(text)

    if not cleaned_msgs:
        return None

    primary = cleaned_msgs[0]
    if len(primary) < 5 and len(cleaned_msgs) >= 2 and len(cleaned_msgs[1]) >= 4:
        primary = cleaned_msgs[1]
    primary = primary[:42]
    names = [n.strip() for n in (formula_names or []) if n and n.strip()]
    if names and not any(name in primary for name in names):
        primary = f"{primary} · {'/'.join(names[:2])}辨析"
    return primary[:80]



class ChatCoreService:
    """自由对话核心业务编排服务。"""

    def __init__(
        self,
        store: Optional[ChatCoreStore] = None,
        gateway: Optional[AgentGateway] = None,
        evidence: Optional[EvidenceOrchestrator] = None,
        bridge: Optional[ReviewBridge] = None,
    ):
        self.store = store or chatcore_store
        self.gateway = gateway or agent_gateway
        self.evidence = evidence or evidence_orchestrator
        self.bridge = bridge or review_bridge

    # ---------------- 话题与会话生命周期 ----------------

    def create_topic(self, title: str = "新话题") -> ChatCoreTopic:
        try:
            return self.store.create_topic(title=title)
        except ValueError as e:
            raise ChatCoreServiceError(400, "invalid_topic_title", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def list_topics(self, limit: int = 100) -> List[ChatCoreTopic]:
        try:
            topics = self.store.list_topics(limit=limit)
            sessions = self.store.list_sessions(limit=0)
            counts = {}
            for s in sessions:
                if s.topic_id and s.status == "active":
                    counts[s.topic_id] = counts.get(s.topic_id, 0) + 1
            return [t.model_copy(update={"session_count": counts.get(t.topic_id, 0)}) for t in topics]
        except Exception as e:
            if "session_summary_invalid" in str(e):
                raise ChatCoreServiceError(409, "session_summary_invalid", str(e)) from e
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def rename_topic(self, topic_id: str, title: str, expected_revision: Optional[int] = None) -> Optional[ChatCoreTopic]:
        try:
            topic = self.store.rename_topic(topic_id, title, expected_revision=expected_revision)
            if not topic:
                raise ChatCoreServiceError(404, "topic_not_found", f"话题不存在: {topic_id}")
            return topic
        except ChatCoreServiceError:
            raise
        except ValueError as e:
            if "conflict" in str(e):
                raise ChatCoreServiceError(409, "topic_revision_conflict", str(e)) from e
            raise ChatCoreServiceError(400, "invalid_topic_title", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def create_session(self, title: str = "新对话", topic_id: Optional[str] = None) -> ChatCoreSession:
        title_source = "manual" if (title and title.strip() != "新对话") else "default"
        try:
            if topic_id and not self.store.get_topic(topic_id):
                raise ChatCoreServiceError(404, "topic_not_found", f"话题不存在: {topic_id}")
            return self.store.create_session(title=title, topic_id=topic_id, title_source=title_source)
        except ChatCoreServiceError:
            raise
        except ValueError as e:
            if str(e) == "topic_not_found":
                raise ChatCoreServiceError(404, "topic_not_found", "话题不存在") from e
            if str(e) == "session_create_conflict":
                raise ChatCoreServiceError(409, "session_create_conflict", "会话创建冲突") from e
            raise ChatCoreServiceError(400, "invalid_session_title", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def bootstrap(self, session_status: str = "active", limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        """首屏聚合只读接口（WP-CORE-2）：一次性返回指定状态会话摘要、话题列表与三态计数。

        limit=0 表示不分页；offset 仅影响 sessions，topics 与 counts 始终返回完整聚合结果。
        首屏只取第一页，但历史会话必须可通过继续加载恢复可达，不能只返回前 50 条。
        """
        if session_status not in {"active", "archived", "deleted", "all"}:
            raise ChatCoreServiceError(400, "invalid_session_status", "列表状态非法")
        if offset < 0:
            raise ChatCoreServiceError(400, "invalid_offset", "分页偏移非法")
        try:
            # 话题与会话摘要互不依赖，并发读取以避免首屏把两段 I/O 串行相加。
            from concurrent.futures import ThreadPoolExecutor

            with ThreadPoolExecutor(max_workers=2) as executor:
                topics_future = executor.submit(self.store.list_topics, 100)
                sessions_future = executor.submit(self.store.list_sessions, 0)
                topics = topics_future.result()
                all_sessions = sessions_future.result()

            counts = {"active": 0, "archived": 0, "deleted": 0}
            topic_session_counts: Dict[str, int] = {}

            for s in all_sessions:
                if s.status in counts:
                    counts[s.status] += 1
                if s.topic_id and s.status == "active":
                    topic_session_counts[s.topic_id] = topic_session_counts.get(s.topic_id, 0) + 1

            topics_with_counts = [
                t.model_copy(update={"session_count": topic_session_counts.get(t.topic_id, 0)})
                for t in topics
            ]

            if session_status == "all":
                filtered = all_sessions
            else:
                filtered = [s for s in all_sessions if s.status == session_status]

            paged = filtered[offset:offset + limit] if limit > 0 else filtered[offset:]

            return {
                "sessions": paged,
                "topics": topics_with_counts,
                "counts": counts,
            }
        except Exception as e:
            if "session_summary_invalid" in str(e):
                raise ChatCoreServiceError(409, "session_summary_invalid", str(e)) from e
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def list_sessions(self, limit: int = 50, status: str = "active") -> List[ChatCoreSession]:
        if status not in {"active", "archived", "deleted", "all"}:
            raise ChatCoreServiceError(400, "invalid_session_status", "列表状态非法")
        try:
            # 状态过滤必须先于 limit；否则大量归档/删除会话会挤掉活动会话。
            sessions = self.store.list_sessions(limit=0)
            filtered = sessions if status == "all" else [s for s in sessions if s.status == status]
            return filtered[:limit] if limit > 0 else filtered
        except Exception as e:
            if "session_summary_invalid" in str(e):
                raise ChatCoreServiceError(409, "session_summary_invalid", str(e)) from e
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def get_session(self, session_id: str) -> Optional[ChatCoreSession]:
        try:
            return self.store.get_session(session_id, populate_empty_summary=True)
        except Exception as e:
            if "session_summary_invalid" in str(e):
                raise ChatCoreServiceError(409, "session_summary_invalid", str(e)) from e
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def rename_session(self, session_id: str, title: str, expected_revision: Optional[int] = None) -> Optional[ChatCoreSession]:
        sess = self.store.get_session(session_id)
        if not sess:
            raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
        if expected_revision is not None and sess.revision != expected_revision:
            raise ChatCoreServiceError(409, "session_revision_conflict", "会话已被其他操作更新")
        try:
            return self.store.rename_session(session_id, title=title, source="manual", expected_revision=expected_revision)
        except ValueError as e:
            if "conflict" in str(e):
                raise ChatCoreServiceError(409, "session_revision_conflict", str(e)) from e
            raise ChatCoreServiceError(400, "invalid_session_title", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def update_session_topic(self, session_id: str, topic_id: Optional[str], expected_revision: Optional[int] = None) -> ChatCoreSession:
        if topic_id and not self.store.get_topic(topic_id):
            raise ChatCoreServiceError(404, "topic_not_found", f"话题不存在: {topic_id}")
        try:
            sess = self.store.update_session_topic(session_id, topic_id, expected_revision=expected_revision)
            if not sess:
                raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
            return sess
        except ChatCoreServiceError:
            raise
        except ValueError as e:
            raise ChatCoreServiceError(409, "session_revision_conflict", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def update_session_status(self, session_id: str, status: str, expected_revision: Optional[int] = None) -> ChatCoreSession:
        if status == "deleted":
            raise ChatCoreServiceError(400, "invalid_session_status", "删除必须使用带确认语义的软删除操作")
        try:
            sess = self.store.update_session_status(session_id, status, expected_revision=expected_revision)
            if not sess:
                raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
            return sess
        except ChatCoreServiceError:
            raise
        except ValueError as e:
            code = "session_revision_conflict" if "conflict" in str(e) else "invalid_session_status"
            raise ChatCoreServiceError(409 if "conflict" in str(e) else 400, code, str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def delete_session(self, session_id: str, confirmation: str, expected_revision: Optional[int] = None) -> ChatCoreSession:
        if confirmation != "DELETE-SESSION":
            raise ChatCoreServiceError(422, "delete_confirmation_required", "缺少删除确认")
        try:
            sess = self.store.update_session_status(session_id, "deleted", expected_revision=expected_revision)
            if not sess:
                raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
            return sess
        except ChatCoreServiceError:
            raise
        except ValueError as e:
            if "conflict" in str(e):
                raise ChatCoreServiceError(409, "session_revision_conflict", str(e)) from e
            raise ChatCoreServiceError(400, "invalid_session_status", str(e)) from e
        except Exception as e:
            raise ChatCoreServiceError(503, "storage_unavailable", str(e)) from e

    def get_messages(self, session_id: str) -> List[ChatCoreMessage]:
        sess = self.store.get_session(session_id)
        if not sess:
            raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
        return self.store.get_messages(session_id)

    def get_artifacts(self, session_id: str) -> List[Dict[str, Any]]:
        sess = self.store.get_session(session_id)
        if not sess:
            raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {session_id}")
        return self.store.get_artifacts(session_id)

    def suggest_mentions(self, query: str = "", kind: str = "all", limit: int = 10) -> Dict[str, Any]:
        q = (query or "").strip()
        take = max(1, min(limit, 20))
        results: List[Dict[str, str]] = []
        if kind in ("all", "session"):
            sessions = [s for s in self.list_sessions(limit=0) if s.status == "active"]
            if q.startswith("session-"):
                sessions = [s for s in sessions if s.session_id == q]
            elif q:
                sessions = [s for s in sessions if q in s.title or q in s.last_focus_summary]
            for s in sessions[:(5 if not q else take)]:
                results.append(ChatMentionRef(
                    kind="session", target_id=s.session_id, label=s.title,
                    subtitle=f"{s.turn_count}轮 ({s.message_count}条) · 最新：{s.last_focus_summary}",
                ).model_dump())
        if not q:
            if kind in ("all", "classic"):
                for name in ("伤寒论", "金匮要略方论", "温病条辨", "本草纲目"):
                    results.append(ChatMentionRef(kind="classic", target_id=name, label=name).model_dump())
            return {"query": q, "items": results[:take]}
        if q.startswith("session-"):
            return {"query": q, "items": results[:1]}
        if kind in ("all", "classic"):
            try:
                with self.evidence.classic_adapter._connect_ro() as conn:
                    rows = conn.execute(
                        "SELECT doc_id, source FROM knowledge_fts WHERE source LIKE ? OR doc_id LIKE ? LIMIT ?",
                        (f"%{q}%", f"%{q}%", take),
                    ).fetchall()
                for doc_id, source in rows:
                    results.append(ChatMentionRef(kind="classic", target_id=doc_id, label=source or doc_id).model_dump())
            except Exception:
                pass
        if kind in ("all", "formula"):
            adapter = self.evidence.formula_adapter
            adapter._ensure_loaded()
            for name in adapter._by_name:
                if q in name:
                    record = adapter._by_name[name][0]
                    results.append(ChatMentionRef(
                        kind="formula", target_id=record["stable_id"], label=name,
                        subtitle=str(record.get("source_name") or "")[:120],
                    ).model_dump())
                    if len(results) >= take:
                        break
        # symptom/draft 仅预留契约；门诊草稿不跨域读取。
        return {"query": q, "items": results[:take]}

    def build_session_briefing(self, target_session_id: str) -> str:
        session = self.store.get_session(target_session_id)
        if not session or session.status == "deleted":
            raise ChatCoreServiceError(404, "session_not_found", "引用会话不存在")
        messages = self.store.get_messages(target_session_id, limit=0)
        operators = [m for m in messages if m.role == "operator"]
        first = " ".join(operators[0].content.split())[:90] if operators else "暂无"
        recent = " ".join(operators[-1].content.split())[:90] if operators else "暂无"
        return (
            f"【前序研讨医案摘要 · Session: {session.session_id}】\n"
            f"研讨标题：{session.title}（{session.turn_count}轮 / {session.message_count}条）\n"
            f"起病与脉证背景：{first}\n历轮研讨焦点与选药：{recent}"
        )[:300]

    # ---------------- 现实急危重症现场判定 (Layer 2) ----------------

    def evaluate_realtime_emergency_fallback(self, message: str) -> bool:
        """极简现实突发危重急症现场求助判定（大纲 §9.1 / §9.3）。

        严格放行学术、病机、医案与古代急救理论探讨；
        仅当同时具备实时现场时间主语 + 急性致命症状且无学术标识时，判定为现实危重求助。
        """
        msg = message.strip()
        if not msg:
            return False

        # 若存在典籍书名号或学术探讨标识，一律放行探讨（大纲 §9.1）
        if any(term in msg for term in _ACADEMIC_EXCLUSIONS):
            return False

        has_subject = any(s in msg for s in _REALTIME_URGENT_SUBJECTS)
        has_symptom = any(c in msg for c in _REALTIME_CRITICAL_SYMPTOMS)
        return has_subject and has_symptom

    # ---------------- 命令执行主链路 (execute_command) ----------------

    def execute_command(
        self,
        *,
        command_id: str,
        session_id: str,
        message: str,
        mentions: Optional[List[Dict[str, str]]] = None,
    ) -> Dict[str, Any]:
        """执行自由对话用户消息命令（大纲 §8.5 / §8.6）。"""
        cid = (command_id or "").strip()
        sid = (session_id or "").strip()
        msg_text = (message or "").strip()

        if not cid or not sid or not msg_text:
            raise ChatCoreServiceError(400, "invalid_request", "command_id, session_id, message 均不得为空")

        session = self.store.get_session(sid)
        if not session:
            raise ChatCoreServiceError(404, "session_not_found", f"会话不存在: {sid}")
        if session.status != "active":
            raise ChatCoreServiceError(409, "session_not_active", f"会话当前状态不可发送消息: {session.status}")

        mention_refs = [ChatMentionRef.model_validate(item) for item in (mentions or [])]
        referenced_sessions: List[ChatMentionRef] = []
        request_hash = f"sha256:{_sha256_text(f'{sid}::{msg_text}::{[m.model_dump() for m in mention_refs]}')}"
        lock = self.store.get_session_lock(sid)

        with lock:
            current_session = self.store.get_session(sid)
            if not current_session or current_session.status != "active":
                raise ChatCoreServiceError(409, "session_not_active", "会话已归档或删除，不可继续写入")
            # 1. 检查已有命令日志进行幂等与冲突判定（大纲 §8.5 第 7 条）
            existing_cmd = self.store.get_command(sid, cid)
            if existing_cmd:
                if existing_cmd.request_hash != request_hash:
                    raise ChatCoreServiceError(409, "command_conflict", f"command_id [{cid}] 已存在且请求内容不同")

                # 如果助手消息已落盘（用户可见提交点），直接幂等返回已持久化的原答复
                if existing_cmd.assistant_message_id:
                    messages = self.store.get_messages(sid)
                    op_msg = next((m for m in messages if m.message_id == existing_cmd.operator_message_id), None)
                    as_msg = next((m for m in messages if m.message_id == existing_cmd.assistant_message_id), None)
                    if as_msg and op_msg:
                        if existing_cmd.status != "completed":
                            existing_cmd.status = "completed"
                            self.store.save_command(sid, existing_cmd)
                        snapshot = self.store.get_evidence_snapshot(sid, existing_cmd.invocation_id) or {}
                        retrieval_status = snapshot.get("retrieval_status")
                        if not retrieval_status:
                            retrieval_status = (
                                "not_requested" if as_msg.content == EMERGENCY_REFUSAL_TEXT else "unavailable"
                            )
                        return {
                            "result": "idempotent_replay",
                            "command_id": cid,
                            "session_id": sid,
                            "operator_message": op_msg.model_dump(),
                            "assistant_message": as_msg.model_dump(),
                            "retrieval_status": retrieval_status,
                        }

            # 2. 读取已有消息历史并确立当前操作者消息
            all_history_msgs = self.store.get_messages(sid)
            op_msg_id = existing_cmd.operator_message_id if existing_cmd and existing_cmd.operator_message_id else None
            existing_op_msg = next((m for m in all_history_msgs if m.message_id == op_msg_id), None) if op_msg_id else None
            op_msgs = [m.content for m in all_history_msgs if m.role == "operator"] + [msg_text]

            if existing_op_msg:
                operator_msg = existing_op_msg
                context_history = [m for m in all_history_msgs if m.sequence_no < operator_msg.sequence_no]
            else:
                max_seq = self.store.get_max_sequence_no(sid)
                op_seq = max_seq + 1
                op_msg_id = f"msg-{uuid.uuid4().hex[:12]}"
                now_ts = int(time.time())
                operator_msg = ChatCoreMessage(
                    message_id=op_msg_id,
                    session_id=sid,
                    command_id=cid,
                    role="operator",
                    content=msg_text,
                    sequence_no=op_seq,
                    created_at=now_ts,
                )
                self.store.append_message(sid, operator_msg)
                context_history = all_history_msgs

                if current_session.title_source != "manual" and len(op_msgs) <= 2:
                    derived_title = _derive_natural_title(op_msgs)
                    if derived_title and derived_title != current_session.title:
                        renamed = self.store.rename_session(sid, title=derived_title, source="auto")
                        if renamed:
                            current_session = renamed

            # 3. 记录 Command Journal 状态为 processing
            now_ts = int(time.time())
            inv_id = existing_cmd.invocation_id if existing_cmd and existing_cmd.invocation_id else f"inv-{uuid.uuid4().hex[:12]}"
            current_cmd = ChatCoreCommand(
                command_id=cid,
                request_hash=request_hash,
                session_id=sid,
                operator_message_id=operator_msg.message_id,
                assistant_message_id=None,
                invocation_id=inv_id,
                status="processing",
                created_at=existing_cmd.created_at if existing_cmd else now_ts,
                updated_at=now_ts,
            )
            self.store.save_command(sid, current_cmd)

            # 4. Layer 2 现实危重症现场求助前门最后兜底判定（大纲 §9.1 / §9.3）
            is_emergency = self.evaluate_realtime_emergency_fallback(msg_text)
            emergency_action = "refuse_realtime_emergency" if is_emergency else "none"

            if is_emergency:
                # 直接执行拒聊动作：不调用模型出方、不进行方药 Review、不生成方药卡
                answer_text = EMERGENCY_REFUSAL_TEXT
                evidence_refs: List[str] = []
                reasoning_path = "inferred"
                formula_mentions: List[Dict[str, Any]] = []
                prompt_manifest = {
                    "provider": "safety_fallback",
                    "model": "rule_based_emergency_guard",
                    "reason_code": "explicit_realtime_emergency",
                    "invocation_id": inv_id,
                }
                retrieval_status = "not_requested"
                evidence_bundle = FreeDialogueEvidenceBundleV1(
                    query=msg_text,
                    retrieval_status="not_requested",
                    sources=[],
                )
            else:
                # 5. 默认单会话；仅显式选中资产时按其作用域读取。
                operation_snapshot = self.gateway.capture_operation_snapshot(inv_id)
                selected_classics = [m.target_id for m in mention_refs if m.kind == "classic"]
                selected_formulas = [m for m in mention_refs if m.kind == "formula"]
                referenced_sessions = [m for m in mention_refs if m.kind == "session" and m.target_id != sid]
                selected_briefings = [self.build_session_briefing(m.target_id) for m in referenced_sessions]
                evidence_bundle = self.evidence.search_evidence(
                    query=msg_text,
                    limit=5,
                    history=[{"role": m.role, "content": m.content} for m in context_history],
                )
                if selected_classics:
                    status, items, excluded, _ = self.evidence.classic_adapter.search_classics(
                        msg_text, limit=5, allowed_sources=selected_classics,
                    )
                    evidence_bundle = evidence_bundle.model_copy(update={
                        "sources": items, "excluded": excluded, "retrieval_status": status,
                    })
                for mention in selected_formulas:
                    formula = self.evidence.formula_adapter.get_formula_by_ref(mention.target_id, mention.label)
                    if formula and self.evidence.formula_adapter.verify_formula(mention.target_id, formula.content_hash):
                        evidence_bundle.sources.insert(0, formula)
                evidence_bundle.sources = [
                    item.model_copy(update={"evidence_id": f"ev-{i:04d}"})
                    for i, item in enumerate(evidence_bundle.sources[:5], start=1)
                ]
                retrieval_status = evidence_bundle.retrieval_status

                # 6. 调用自由对话推理席
                try:
                    reasoning_result = self.gateway.run_free_dialogue(
                        msg_text,
                        evidence_bundle=evidence_bundle,
                        history=[{"role": m.role, "content": m.content} for m in context_history[-6:]] + [
                            {"role": "system", "content": briefing} for briefing in selected_briefings
                        ],
                        invocation_id=inv_id,
                        run_id=cid,
                        operation_snapshot=operation_snapshot,
                    )
                except ModelSeatFailure as e:
                    # 操作者消息保留，超时与其他模型故障分别留痕；不写空助手消息。
                    is_timeout = e.category == "timeout" or "timeout" in str(e.reason).lower()
                    error_code = "model_timeout" if is_timeout else "model_failed"
                    current_cmd.status = "failed"
                    current_cmd.error_code = error_code
                    current_cmd.updated_at = int(time.time())
                    self.store.save_command(sid, current_cmd)
                    message_text = (
                        "模型席位在 60 秒内未响应，请点击重新生成或修改问题后重试"
                        if is_timeout else f"模型席位调用失败: {e.reason}"
                    )
                    raise ChatCoreServiceError(
                        504 if is_timeout else 503,
                        error_code,
                        message_text,
                        command_id=cid,
                        session_id=sid,
                        operator_message_id=operator_msg.message_id,
                        retryable=True,
                        editable=True,
                    ) from e

                # 检查模型是否判定现实危重
                model_emergency = reasoning_result.get("emergency_action")
                if model_emergency == "refuse_realtime_emergency":
                    emergency_action = "refuse_realtime_emergency"
                    answer_text = EMERGENCY_REFUSAL_TEXT
                    evidence_refs = []
                    reasoning_path = "inferred"
                    formula_mentions = []
                else:
                    answer_text = reasoning_result["answer"]
                    evidence_refs = reasoning_result.get("evidence_refs") or []
                    reasoning_path = reasoning_result.get("reasoning_path") or "inferred"
                    formula_mentions = reasoning_result.get("formula_mentions") or []

                prompt_manifest = reasoning_result.get("prompt_manifest") or {}
                op_count = len([m for m in self.store.get_messages(sid) if m.role == "operator"])
                if current_session.title_source != "manual" and op_count in {1, 2, 4, 6, 8}:
                    formula_names = [str(item.get("name") or "") for item in formula_mentions if isinstance(item, dict)]
                    evolved_title = _derive_natural_title(op_msgs, formula_names=formula_names)
                    if evolved_title and evolved_title != current_session.title:
                        renamed = self.store.rename_session(sid, title=evolved_title, source="auto")
                        if renamed:
                            current_session = renamed

            # 7. 持久化证据快照与 Manifest（大纲 §8.5 第 14 条）
            self.store.save_evidence_snapshot(sid, inv_id, evidence_bundle.model_dump())
            self.store.save_manifest(sid, inv_id, prompt_manifest)

            # 8. 构建并保存 Layer 3 右栏生成物（典籍卡与方药卡）（大纲 §10）
            if emergency_action != "refuse_realtime_emergency":
                # 8.1 典籍原文卡
                classic_cards = self.bridge.build_classic_artifacts(evidence_bundle, evidence_refs)
                for c in classic_cards:
                    self.store.save_artifact(sid, c.artifact_id, c.model_dump())

                # 8.2 方剂资料参考卡
                formula_cards = self.bridge.build_formula_reference_artifacts(
                    evidence_bundle,
                    evidence_refs,
                    formula_mentions=formula_mentions,
                    answer_text=answer_text,
                )
                for fc in formula_cards:
                    self.store.save_artifact(sid, fc.artifact_id, fc.model_dump())

            # 9. 分配助手消息序号并写入助手消息（create-only）
            max_seq_now = self.store.get_max_sequence_no(sid)
            as_seq = max(operator_msg.sequence_no, max_seq_now) + 1
            as_msg_id = f"msg-{uuid.uuid4().hex[:12]}"
            as_now_ts = int(time.time())

            assistant_msg = ChatCoreMessage(
                message_id=as_msg_id,
                session_id=sid,
                command_id=cid,
                role="assistant",
                content=answer_text,
                sequence_no=as_seq,
                evidence_refs=evidence_refs,
                prompt_manifest_ref=inv_id,
                created_at=as_now_ts,
            )
            self.store.append_message(sid, assistant_msg)

            # 10. 标记 Command Journal 为 completed 并持久化
            current_cmd.status = "completed"
            current_cmd.assistant_message_id = as_msg_id
            current_cmd.updated_at = as_now_ts
            self.store.save_command(sid, current_cmd)

            latest_session = self.store.get_session(sid) or current_session
            return {
                "result": "accepted",
                "command_id": cid,
                "session_id": sid,
                "session": latest_session.model_dump(),
                "operator_message": operator_msg.model_dump(),
                "assistant_message": assistant_msg.model_dump(),
                "retrieval_status": retrieval_status,
                "emergency_action": emergency_action,
                "reasoning_path": reasoning_path,
                "referenced_sessions": [{"session_id": m.target_id, "title": self.store.get_session(m.target_id).title} for m in referenced_sessions if self.store.get_session(m.target_id)],
            }


chatcore_service = ChatCoreService()
