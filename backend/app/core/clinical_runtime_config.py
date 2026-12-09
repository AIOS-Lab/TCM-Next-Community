"""core.clinical_runtime_config

临床与 GenUI 运行时参数加载器（第二轮修复 SPEC §3、§5、§4.10）。

硬约束：
- 唯一事实源 = `config/clinical/genui-runtime.json`；前端不得另抄一份数字。
- 加载失败**显式报错**，绝不静默回退默认值（AGENTS.md「失败不假成功」）。
- 未标定参数保留 `calibration_status` 标记，不得当作已标定阈值使用。
"""

import json
from pathlib import Path
from typing import Any, Dict

from app.core.config_manager import PROJECT_ROOT

GENUI_RUNTIME_FILE = PROJECT_ROOT / "config" / "clinical" / "genui-runtime.json"


class ClinicalConfigError(Exception):
    """临床运行时配置缺失或非法：必须指出文件与原因。"""

    def __init__(self, file_path: str, reason: str):
        self.file_path = str(file_path)
        self.reason = reason
        super().__init__(f"临床运行时配置错误 [{self.file_path}]: {self.reason}")


class ClinicalRuntimeConfig:
    """临床运行时配置访问器（只读）"""

    def __init__(self, path: Path = GENUI_RUNTIME_FILE):
        self.path = path
        self._data: Dict[str, Any] = {}

    def load(self) -> Dict[str, Any]:
        if not self.path.exists():
            raise ClinicalConfigError(str(self.path), "配置文件不存在")
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise ClinicalConfigError(str(self.path), f"JSON 解析失败: {e}") from e
        if not isinstance(data, dict):
            raise ClinicalConfigError(str(self.path), "配置根节点必须是对象")
        self._data = data
        return data

    @property
    def data(self) -> Dict[str, Any]:
        if not self._data:
            return self.load()
        return self._data

    # ---------------- 布局（SPEC §5） ----------------

    def layout(self) -> Dict[str, Any]:
        layout = self.data.get("layout")
        if not isinstance(layout, dict):
            raise ClinicalConfigError(str(self.path), "缺少 layout 配置段")
        return layout

    def center_min_by_step(self) -> Dict[int, int]:
        """各 Step 的中栏最小保证宽度（拖拽总宽约束与 resize 收敛的唯一来源）。"""
        raw = self.layout().get("center_min_by_step")
        if not isinstance(raw, dict):
            raise ClinicalConfigError(str(self.path), "layout.center_min_by_step 缺失或非法")
        out: Dict[int, int] = {}
        for step in (1, 2, 3):
            val = raw.get(str(step))
            if not isinstance(val, int) or val <= 0:
                raise ClinicalConfigError(str(self.path), f"layout.center_min_by_step.{step} 缺失或非法")
            out[step] = val
        return out

    def rail_bounds(self) -> Dict[str, int]:
        layout = self.layout()
        return {
            "min": layout["rail_min_px"],
            "max": layout["rail_max_px"],
            "default": layout["rail_default_px"],
        }

    def artifact_bounds(self) -> Dict[str, int]:
        layout = self.layout()
        return {
            "min": layout["artifact_min_px"],
            "max": layout["artifact_max_px"],
            "default": layout["artifact_default_px"],
        }

    def handle_px(self) -> int:
        return int(self.layout().get("handle_px", 4))

    def rail_icon_bar_px(self) -> int:
        """折叠态图标栏宽度（R3-2 §3.3.2 唯一真源：layout.narrow_breakpoints.rail_icon_bar_px）。

        禁止在任何一端写死该数值。
        """
        narrow = self.layout().get("narrow_breakpoints")
        if not isinstance(narrow, dict):
            raise ClinicalConfigError(str(self.path), "layout.narrow_breakpoints 缺失或非法")
        val = narrow.get("rail_icon_bar_px")
        if not isinstance(val, int) or val <= 0:
            raise ClinicalConfigError(
                str(self.path), "layout.narrow_breakpoints.rail_icon_bar_px 缺失或非法"
            )
        return val

    def folded_split(self) -> Dict[str, int]:
        """折叠态双栏 fr 权重（R3-2 §3.4.2 定案 6:4）。

        返回 {"center": 6, "artifact": 4}；缺失或非法即显式报错，
        绝不静默使用某个「看起来合理」的默认比例。
        """
        raw = self.layout().get("folded_split")
        if not isinstance(raw, dict):
            raise ClinicalConfigError(str(self.path), "layout.folded_split 缺失或非法")
        out: Dict[str, int] = {}
        for key in ("center", "artifact"):
            val = raw.get(key)
            if not isinstance(val, (int, float)) or isinstance(val, bool) or val <= 0:
                raise ClinicalConfigError(str(self.path), f"layout.folded_split.{key} 缺失或非法")
            out[key] = val
        return out

    # ---------------- 装配（SPEC §4.10） ----------------

    def jit_timeout_ms(self) -> int:
        val = self.data.get("jit_timeout_ms")
        if not isinstance(val, int) or val <= 0:
            raise ClinicalConfigError(str(self.path), "jit_timeout_ms 缺失或非法")
        return val

    def max_retry(self) -> int:
        return int(self.data.get("max_retry", 0))


clinical_runtime_config = ClinicalRuntimeConfig()
