"""Community profile quota admission."""
from typing import Any, Dict, Optional

from app.core.config_manager import config_manager

MAX_ACTIVE_PROFILES = 8


class ProfileQuotaExceededError(Exception):
    def __init__(self, limit: int, current: int):
        self.limit, self.current = limit, current
        super().__init__(self.to_dict()["message"])

    def to_dict(self) -> Dict[str, Any]:
        return {
            "code": "PROFILE_QUOTA_EXCEEDED",
            "message": f"已达到社区版个人/家庭档案上限（{self.limit} 份）。您可安全删除不再需要的旧档案以释放名额，或了解面向机构/诊所的无上限商业版。",
            "limit": self.limit,
            "current": self.current,
        }


class ProfileQuotaGate:
    def __init__(self):
        self.limit = getattr(config_manager.config.community, "max_profiles", MAX_ACTIVE_PROFILES)

    def check_can_create(self, profile_store=None) -> Optional[Dict[str, Any]]:
        if profile_store is None:
            from app.storage import operator_profile_store
            profile_store = operator_profile_store
        current = profile_store.count_active_profiles()
        if current >= self.limit:
            raise ProfileQuotaExceededError(self.limit, current)
        return None
