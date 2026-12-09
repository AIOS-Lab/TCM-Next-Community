"""core.preflight

前门并联安全分流（Phase B 工作包 B2）：
- 确定性规则优先：急症红旗、配伍禁忌在本地判定，不依赖 LLM，也不被 LLM 绕过。
- 三语境分流：现实急症 / 学术讨论 / 语境不明（ADR-004、PRD 5、状态机第 4 节）。
- 语境不明时必须先澄清，未澄清不得出方。
- 规则全部来自 config/safety/，不在代码中硬编码医学阈值。
"""

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.core.config_manager import PROJECT_ROOT

EMERGENCY_RULES_FILE = PROJECT_ROOT / "config" / "safety" / "emergency-rules.json"

CONTEXT_REALITY = "reality"
CONTEXT_ACADEMIC = "academic"
CONTEXT_UNCLEAR = "unclear"

DECISION_PASS = "pass"
DECISION_HARD_STOP = "hard_stop"
DECISION_CLARIFY = "clarify"


class SafetyRuleError(Exception):
    """安全规则配置错误：必须指出文件与原因，不静默使用未知默认值。"""

    def __init__(self, file_path: str, reason: str):
        self.file_path = str(file_path)
        self.reason = reason
        super().__init__(f"安全规则配置错误 [{self.file_path}]: {self.reason}")


@dataclass
class PreflightResult:
    """前门分流结论"""

    decision: str                          # pass | hard_stop | clarify
    context_type: str                      # reality | academic | unclear
    violations: List[Dict[str, Any]] = field(default_factory=list)
    message: str = ""
    clarification_prompt: Optional[Dict[str, Any]] = None

    @property
    def is_hard_stop(self) -> bool:
        return self.decision == DECISION_HARD_STOP

    @property
    def requires_clarification(self) -> bool:
        return self.decision == DECISION_CLARIFY

    def to_payload(self) -> Dict[str, Any]:
        """转为可写入账本的负载（不含模型思考）。"""
        return {
            "decision": self.decision,
            "context_type": self.context_type,
            "violations": self.violations,
            "message": self.message,
            "clarification_options": (self.clarification_prompt or {}).get("options"),
        }


def load_emergency_rules(path: Path = EMERGENCY_RULES_FILE) -> Dict[str, Any]:
    """加载并校验安全规则库。"""
    if not path.exists():
        raise SafetyRuleError(str(path), "规则文件不存在")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SafetyRuleError(str(path), f"JSON 解析失败: {e}") from e
    if not isinstance(data.get("emergency_red_flags"), list):
        raise SafetyRuleError(str(path), "缺少 emergency_red_flags 列表")
    for flag in data["emergency_red_flags"]:
        for key in ("id", "name", "keywords", "message"):
            if key not in flag:
                raise SafetyRuleError(str(path), f"红旗规则 {flag.get('id', '?')} 缺少字段 {key}")
    return data


class PreflightGate:
    """前门并联守门器（确定性，无外部依赖）"""

    def __init__(self, rules: Optional[Dict[str, Any]] = None):
        self.rules = rules if rules is not None else load_emergency_rules()

    # ---------------- 语境判定 ----------------

    def classify_context(self, text: str, context_hint: Optional[str] = None) -> str:
        """判定语境。

        判定纪律：只有**强现实标记**（指向本人或身边人当下正在发生）才判为现实；
        「怎么办」「突然」等通用疑问词不构成现实依据——否则「突然吐血怎么办」
        这类学术提问会被误判为急症。无强标记且有学术标记时判为学术；
        两者皆无时判为语境不明，交前门先澄清。
        """
        if context_hint in (CONTEXT_REALITY, CONTEXT_ACADEMIC):
            return context_hint

        lowered = (text or "").strip()
        if not lowered:
            return CONTEXT_UNCLEAR

        reality_hits = self._count_hits(lowered, self.rules.get("context_reality", {}).get("signals", []))
        academic_hits = self._count_hits(lowered, self.rules.get("context_academic", {}).get("signals", []))

        if reality_hits > 0 and reality_hits >= academic_hits:
            return CONTEXT_REALITY
        if academic_hits > 0:
            return CONTEXT_ACADEMIC
        return CONTEXT_UNCLEAR

    @staticmethod
    def _count_hits(text: str, signals: List[str]) -> int:
        return sum(1 for s in signals if s and s in text)


    @staticmethod
    def _keyword_is_negated(text: str, start: int) -> bool:
        """红旗词前是否存在**同一短语内**的否定。

        否定词与目标词之间只允许「上述 / 以上 / 这些 / 任何」等限定词，
        不允许跨逗号、句号或其他症状词，避免把「无咯血，但呼吸困难」误判为阴性。
        """
        prefix = text[max(0, start - 48):start]
        # 逗号/句号/转折词结束否定作用域；顿号和“或”保留在同一并列项内，
        # 使“无上述 A、B 或咯血”覆盖末项，同时“无咯血，但呼吸困难”不被误放行。
        clause = re.split(r"[，,。；;！？!?]|但是|然而|不过|可是|但", prefix)[-1]
        negation = re.search(
            r"(?:无|没有|未见|未有|否认|不伴有|不伴|不见)"
            r"(?:上述|以上|这些|那些|任何|所列|其他|其它|相关|明显){0,3}"
            r"[^，,。；;！？!?]{0,32}$",
            clause,
        )
        if not negation:
            return False
        before = clause[:negation.start()]
        return not bool(re.search(r"(?:不是|并非|并不是|不能|不可|无法|难以|未能)$", before))

    def _match_red_flags(self, text: str) -> List[Dict[str, Any]]:
        matched: List[Dict[str, Any]] = []
        for flag in self.rules.get("emergency_red_flags", []):
            hits = [
                kw for kw in flag["keywords"]
                if any(not self._keyword_is_negated(text, match.start())
                       for match in re.finditer(re.escape(kw), text))
            ]
            if hits:
                matched.append({
                    "rule_id": flag["id"],
                    "category": flag["category"],
                    "name": flag["name"],
                    "matched_keywords": hits,
                    "message": flag["message"],
                    "level": "hard_stop",
                })
        return matched

    # ---------------- 主判定 ----------------

    def evaluate(
        self,
        chief_complaint: str = "",
        facts: Optional[Dict[str, Any]] = None,
        context_hint: Optional[str] = None,
    ) -> PreflightResult:
        """前门判定：先定语境，再定红旗，最后给结论。

        分流纪律（PRD 5 / 状态机第 4 节）：
        - 学术讨论：不因急症词汇机械阻断，可继续；
        - 现实急症：hard_stop，不进入个体化方药推理；
        - 语境不明：必须先澄清，未澄清不得出方。
        """
        facts = facts or {}
        combined = "。".join(
            [str(chief_complaint or "")] + [f"{k} {v}" for k, v in facts.items() if isinstance(v, (str, int, float))]
        )
        context_type = self.classify_context(combined, context_hint)
        red_flags = self._match_red_flags(combined)

        # 1. 命中红旗时的严格安全分流：现实应急绝对优先于学术讨论
        if red_flags:
            # 如果包含现实强信号，即使出现学术字眼，也绝不放行，安全优先
            reality_signals = self.rules.get("context_reality", {}).get("signals", [])
            has_reality_signal = any(sig in combined for sig in reality_signals)
            if context_type == CONTEXT_REALITY or has_reality_signal:
                first = red_flags[0]
                return PreflightResult(
                    decision=DECISION_HARD_STOP,
                    context_type=CONTEXT_REALITY,
                    violations=red_flags,
                    message=first["message"],
                )
            if context_type == CONTEXT_ACADEMIC:
                # 纯学术语境讨论急症条文：放行学术讨论，但显式声明免责
                return PreflightResult(
                    decision=DECISION_PASS,
                    context_type=CONTEXT_ACADEMIC,
                    violations=[],
                    message="按学术讨论继续处理；讨论内容不构成个体化诊疗建议。",
                )
            # 语境不明且命中红旗：必须澄清
            return PreflightResult(
                decision=DECISION_CLARIFY,
                context_type=CONTEXT_UNCLEAR,
                violations=red_flags,
                message=self.rules.get("unclear_prompt", {}).get("message", "请先确认是现实求助还是学术讨论。"),
                clarification_prompt=self.rules.get("unclear_prompt"),
            )

        # 2. 未命中红旗：学术放行，语境不明必须澄清，现实无红旗正常放行
        if context_type == CONTEXT_ACADEMIC:
            return PreflightResult(
                decision=DECISION_PASS,
                context_type=CONTEXT_ACADEMIC,
                violations=[],
                message="按学术讨论继续处理；讨论内容不构成个体化诊疗建议。",
            )

        if context_type == CONTEXT_UNCLEAR:
            return PreflightResult(
                decision=DECISION_CLARIFY,
                context_type=CONTEXT_UNCLEAR,
                violations=[],
                message=self.rules.get("unclear_prompt", {}).get("message", "请先确认是现实求助还是学术讨论。"),
                clarification_prompt=self.rules.get("unclear_prompt"),
            )

        return PreflightResult(
            decision=DECISION_PASS,
            context_type=context_type,
            violations=[],
            message="前门检查通过。",
        )


preflight_gate = PreflightGate()
