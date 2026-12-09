"""storage.interfaces

四 Store 抽象防腐接口 (Anti-Corruption Layer)：
- 严格遵循 SPEC 6.2 与 ADR-005。
- 上层业务代码只依赖本层抽象，严禁直接绑定底层具体存储 SDK 或物理路径。
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence

from app.domain.events import LedgerEvent


@dataclass
class RetrievalResult:
    """知识检索结果：必须区分「检索失败」与「检索成功但未命中」。"""

    status: str  # ok | no_match | failure
    items: List[Dict[str, Any]] = field(default_factory=list)
    error: Optional[str] = None

    @property
    def is_ok(self) -> bool:
        return self.status == "ok"

    @property
    def is_failure(self) -> bool:
        return self.status == "failure"


class IKnowledgeEngine(ABC):
    """L1: 中医客观知识与经典检索引擎防腐接口"""

    @abstractmethod
    def search_classics(self, query: str, limit: int = 5) -> RetrievalResult:
        """检索经方与古籍条文（如《伤寒论》《金匮要略》）"""
        pass

    @abstractmethod
    def check_contraindications(self, herbs: List[str]) -> List[Dict[str, Any]]:
        """返回常规配伍警示（十八反、十九畏），不作审核裁决。"""
        pass

    def search_evidence(
        self,
        query: str,
        kinds: Optional[List[str]] = None,
        limit: int = 5,
        history: Optional[Sequence[Dict[str, Any]]] = None,
    ) -> Any:
        """自由对话洋葱心检索证据扩展接口（ADR-005 扩展说明与重构大纲 §8.2）。"""
        raise NotImplementedError("IKnowledgeEngine 子类必须实现 search_evidence")



class IInteractionAssetStore(ABC):
    """L2: 交互会话消息与规则资产存储防腐接口"""

    @abstractmethod
    def append_message(self, session_id: str, message: Dict[str, Any]) -> str:
        """追加一条交互消息（create-only，message 须含 message_id）"""
        pass

    @abstractmethod
    def get_messages(self, session_id: str, limit: int = 100) -> List[Dict[str, Any]]:
        """获取指定 session 的历史消息列表"""
        pass

    @abstractmethod
    def save_rule_asset(self, disease_id: str, version: str, asset: Dict[str, Any]) -> str:
        """保存版本化规则资产（SPEC §11.3 / 附录 B.1）"""
        pass

    @abstractmethod
    def get_rule_asset(self, disease_id: str, version: str) -> Optional[Dict[str, Any]]:
        """获取指定病症与版本的规则资产"""
        pass

    @abstractmethod
    def list_rule_asset_versions(self, disease_id: str) -> List[str]:
        """列出指定病症的所有可用规则资产版本号"""
        pass


class IFactLedgerStore(ABC):
    """L3: 不可变事实账本与投影防腐接口（核心账本）"""

    @abstractmethod
    def append_event(self, event: LedgerEvent) -> str:
        """创建不可变事件；返回 created / idempotent_replay，冲突须抛错"""
        pass

    @abstractmethod
    def get_events(self, profile_id: str, episode_id: str) -> List[LedgerEvent]:
        """按时间顺序回读指定作用域下的全量事件流"""
        pass

    @abstractmethod
    def save_projection(self, profile_id: str, episode_id: str, snapshot: Dict[str, Any]) -> None:
        """持久化可重建的事实投影（允许 replace）"""
        pass

    @abstractmethod
    def get_snapshot(self, profile_id: str, episode_id: str) -> Optional[Dict[str, Any]]:
        """读取当前事实投影；不存在返回 None"""
        pass


class IOperatorProfileStore(ABC):
    """L4: 操作者与受众画像存储防腐接口"""

    @abstractmethod
    def get_profile(self, profile_id: str) -> Optional[Dict[str, Any]]:
        """读取受众健康档案与关系标签画像"""
        pass

    @abstractmethod
    def save_profile(self, profile_id: str, profile_data: Dict[str, Any]) -> None:
        """保存或更新受众健康档案画像"""
        pass

    @abstractmethod
    def list_profiles(self) -> List[Dict[str, Any]]:
        """获取全部档案简表列表"""
        pass
