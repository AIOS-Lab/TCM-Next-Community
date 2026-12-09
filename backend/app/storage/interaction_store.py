"""storage.interaction_store

L2 交互会话资产存储实现（A.1 纠偏版）：
- 全部经 OpenViking 公开 API 读写，一消息一文件 create-only。
- 会话落在 user sessions 命名空间，默认不进入健康档案（ADR-005 门禁 6）。
"""

import json
from typing import Any, Dict, List, Optional

from app.domain.events import content_hash
from app.storage.interfaces import IInteractionAssetStore
from app.storage.openviking_client import (
    OpenVikingError,
    ResourceAlreadyExists,
    ResourceNotFound,
    openviking_client,
)
from app.storage.openviking_uri import openviking_uri


class InteractionAssetStore(IInteractionAssetStore):
    """会话交互资产存储（OpenViking Adapter 实现）"""

    MAX_MESSAGES = 500

    def __init__(self, client=None, uri=None):
        self.client = client or openviking_client
        self.uri = uri or openviking_uri

    def _message_uri(self, session_id: str, message_id: str) -> str:
        return self.uri.session_message(session_id, message_id)

    def append_message(self, session_id: str, message: Dict[str, Any]) -> str:
        """追加一条消息（create-only）。message 必须含 message_id 作为幂等键。"""
        message_id = message.get("message_id")
        if not message_id:
            raise ValueError("会话消息必须携带 message_id 作为 create-only 幂等键")

        uri = self._message_uri(session_id, message_id)
        content = json.dumps(message, ensure_ascii=False, sort_keys=True)
        try:
            self.client.write_content(uri, content, mode="create", wait=False)
            return "created"
        except ResourceAlreadyExists:
            existing = self.client.read_content(uri)
            if content_hash(json.loads(existing)) == content_hash(message):
                return "idempotent_replay"
            raise ValueError(f"会话消息冲突：{uri} 已存在且内容不同")
        except OpenVikingError as e:
            raise RuntimeError(f"会话消息写入失败: {e}") from e

    def get_messages(self, session_id: str, limit: int = 100) -> List[Dict[str, Any]]:
        """按 message_id 排序回读会话消息。"""
        directory = f"{self.uri.session_dir(session_id)}/messages"
        items: List[Dict[str, Any]] = []
        for child in self.client.list_children(directory):
            if child.get("isDir") or not child.get("uri", "").endswith(".json"):
                continue
            try:
                items.append(json.loads(self.client.read_content(child["uri"])))
            except (ResourceNotFound, OpenVikingError, ValueError):
                continue
        items.sort(key=lambda m: (m.get("created_at", 0), str(m.get("message_id", ""))))
        return items[-min(limit, self.MAX_MESSAGES):]

    # ---------------- 规则资产（SPEC §11.3 / 附录 B.1） ----------------

    def save_rule_asset(self, disease_id: str, version: str, asset: Dict[str, Any]) -> str:
        """保存版本化规则资产至 shared interaction-assets。"""
        uri = self.uri.rule_asset(disease_id, version)
        content = json.dumps(asset, ensure_ascii=False, sort_keys=True, indent=2)
        try:
            self.client.upsert_content(uri, content, wait=False)
            return "saved"
        except OpenVikingError as e:
            raise RuntimeError(f"规则资产持久化失败 [{uri}]: {e}") from e

    def get_rule_asset(self, disease_id: str, version: str) -> Optional[Dict[str, Any]]:
        """回读指定版本的规则资产。"""
        uri = self.uri.rule_asset(disease_id, version)
        try:
            raw = self.client.read_content(uri)
            return json.loads(raw)
        except (ResourceNotFound, OpenVikingError, ValueError):
            return None

    def list_rule_asset_versions(self, disease_id: str) -> List[str]:
        """列出该病症下的全部可用规则版本。"""
        directory = self.uri.rule_asset_dir(disease_id)
        versions: List[str] = []
        try:
            children = self.client.list_children(directory)
            for child in children:
                name = child.get("name") or child.get("uri", "").split("/")[-1]
                if name.startswith("v") and name.endswith(".json"):
                    versions.append(name[1:-5])
        except (ResourceNotFound, OpenVikingError):
            pass
        return sorted(versions)


# 全局实例
interaction_asset_store = InteractionAssetStore()
