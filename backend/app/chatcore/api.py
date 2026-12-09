"""app.chatcore.api

自由对话 HTTP API 路由（大纲 §8.6）：
前缀：/api/v1/chatcore
- POST   /api/v1/chatcore/topics
- GET    /api/v1/chatcore/topics
- PATCH  /api/v1/chatcore/topics/{topic_id}
- POST   /api/v1/chatcore/sessions
- GET    /api/v1/chatcore/sessions
- GET    /api/v1/chatcore/sessions/{session_id}
- PATCH  /api/v1/chatcore/sessions/{session_id}
- GET    /api/v1/chatcore/sessions/{session_id}/messages
- GET    /api/v1/chatcore/sessions/{session_id}/artifacts
- POST   /api/v1/chatcore/command
"""

from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Header, HTTPException, status
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from app.chatcore.service import ChatCoreServiceError, chatcore_service

router = APIRouter(prefix="/api/v1/chatcore", tags=["chatcore"])


class CreateTopicRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=80, description="话题标题")


class UpdateTopicRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=80, description="新话题标题")
    expected_revision: Optional[int] = None


class CreateSessionRequest(BaseModel):
    title: Optional[str] = Field(default="新对话", description="会话标题")
    topic_id: Optional[str] = None


class UpdateSessionRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=80, description="新会话标题")
    expected_revision: Optional[int] = None


class MoveSessionRequest(BaseModel):
    topic_id: Optional[str] = None
    expected_revision: Optional[int] = None


class SessionStateRequest(BaseModel):
    expected_revision: Optional[int] = None


class SessionDeleteRequest(BaseModel):
    expected_revision: Optional[int] = None


class ChatCommandRequest(BaseModel):
    command_id: str = Field(..., description="客户端生成的幂等命令标识")
    session_id: str = Field(..., description="会话标识")
    message: str = Field(..., min_length=1, description="用户自然语言输入")
    mentions: list[dict[str, str]] = Field(default_factory=list)


@router.get("/mentions/suggest")
async def suggest_mentions(q: str = "", kind: str = "all", limit: int = 10):
    return await run_in_threadpool(chatcore_service.suggest_mentions, q, kind, limit)


@router.post("/topics", status_code=status.HTTP_201_CREATED)
async def create_topic(req: CreateTopicRequest):
    try:
        topic = chatcore_service.create_topic(title=req.title)
        return {"result": "created", "topic": topic.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/topics")
async def list_topics(limit: int = 100):
    try:
        topics = chatcore_service.list_topics(limit=limit)
        return {"topics": [t.model_dump() for t in topics]}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.patch("/topics/{topic_id}")
async def update_topic(topic_id: str, req: UpdateTopicRequest):
    try:
        topic = chatcore_service.rename_topic(topic_id, req.title, expected_revision=req.expected_revision)
        return {"result": "updated", "topic": topic.model_dump() if topic else None}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/bootstrap")
async def get_bootstrap(limit: int = 50, offset: int = 0, session_status: str = "active"):
    try:
        data = chatcore_service.bootstrap(session_status=session_status, limit=limit, offset=offset)
        return {
            "sessions": [s.model_dump() for s in data["sessions"]],
            "topics": [t.model_dump() for t in data["topics"]],
            "counts": data["counts"],
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.post("/sessions", status_code=status.HTTP_201_CREATED)
async def create_session(req: CreateSessionRequest):
    try:
        sess = chatcore_service.create_session(title=req.title or "新对话", topic_id=req.topic_id)
        return {
            "result": "created",
            "session": sess.model_dump(),
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/sessions")
async def list_sessions(limit: int = 50, session_status: str = "active"):
    try:
        sessions = chatcore_service.list_sessions(limit=limit, status=session_status)
        return {
            "sessions": [s.model_dump() for s in sessions],
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/sessions/{session_id}")
async def get_session(session_id: str):
    try:
        sess = chatcore_service.get_session(session_id)
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e
    if not sess:
        raise HTTPException(status_code=404, detail="session_not_found")
    return {
        "session": sess.model_dump(),
    }


@router.patch("/sessions/{session_id}")
async def update_session(session_id: str, req: UpdateSessionRequest):
    try:
        sess = chatcore_service.rename_session(session_id, title=req.title, expected_revision=req.expected_revision)
        return {
            "result": "updated",
            "session": sess.model_dump() if sess else None,
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.patch("/sessions/{session_id}/topic")
async def move_session(session_id: str, req: MoveSessionRequest):
    try:
        sess = chatcore_service.update_session_topic(session_id, req.topic_id, expected_revision=req.expected_revision)
        return {"result": "updated", "session": sess.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.post("/sessions/{session_id}/archive")
async def archive_session(session_id: str, req: SessionStateRequest):
    try:
        sess = chatcore_service.update_session_status(session_id, "archived", expected_revision=req.expected_revision)
        return {"result": "updated", "session": sess.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.post("/sessions/{session_id}/restore")
async def restore_session(session_id: str, req: SessionStateRequest):
    try:
        sess = chatcore_service.update_session_status(session_id, "active", expected_revision=req.expected_revision)
        return {"result": "updated", "session": sess.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.delete("/sessions/{session_id}")
async def delete_session(
    session_id: str,
    req: SessionDeleteRequest,
    x_delete_confirmation: Optional[str] = Header(default=None, alias="X-Delete-Confirmation"),
):
    try:
        sess = chatcore_service.delete_session(session_id, x_delete_confirmation or "", expected_revision=req.expected_revision)
        return {"result": "deleted", "session": sess.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.post("/sessions/{session_id}/undelete")
async def undelete_session(session_id: str, req: SessionStateRequest):
    try:
        sess = chatcore_service.update_session_status(session_id, "active", expected_revision=req.expected_revision)
        return {"result": "restored", "session": sess.model_dump()}
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/sessions/{session_id}/messages")
async def get_messages(session_id: str):
    try:
        msgs = chatcore_service.get_messages(session_id)
        return {
            "messages": [m.model_dump() for m in msgs],
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.get("/sessions/{session_id}/artifacts")
async def get_artifacts(session_id: str):
    try:
        arts = chatcore_service.get_artifacts(session_id)
        return {
            "artifacts": arts,
        }
    except ChatCoreServiceError as e:
        raise HTTPException(status_code=e.code, detail=e.error_code) from e


@router.post("/command")
async def execute_command(req: ChatCommandRequest):
    try:
        return await run_in_threadpool(
            chatcore_service.execute_command,
            command_id=req.command_id,
            session_id=req.session_id,
            message=req.message,
            mentions=req.mentions,
        )
    except ChatCoreServiceError as e:
        detail = e.error_code
        if e.retryable:
            detail = {
                "error_code": e.error_code,
                "message": e.message,
                "command_id": e.command_id,
                "session_id": e.session_id,
                "operator_message_id": e.operator_message_id,
                "retryable": e.retryable,
                "editable": e.editable,
            }
        raise HTTPException(status_code=e.code, detail=detail) from e
