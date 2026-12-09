"""agents.stub_llm_client

确定性三 Agent 协作桩 (StubLLMClient)：
- 严格遵循 SPEC 2 / 3 / 5 与 AC-17：同一命令输入产生确定性的状态转移序列。
- **返回契约与 Provider 模式完全一致**（ReasoningCandidate / ReviewVerdict 超集），
  否则 Stub 与真实模式的差异会污染前端与编排链路。
- 零外部网络依赖，支撑极速全自动化回归测试。
- 本桩仅用于离线回归；其通过**不构成真实模型集成证据**（AGENTS.md 测试替身边界）。
"""

from typing import Any, Dict, List, Optional
from app.domain.enums import ConfidenceDisplay, Decision


class StubLLMClient:
    """确定性模型客户端桩"""

    def __init__(self):
        self.force_retry_once = False      # 测试钩子：强制第一轮审核返回 retry
        self.force_low_confidence = False  # 测试钩子：强制第二轮返回 low_confidence
        self.force_hard_stop = False       # 测试钩子：强制返回 hard_stop

    def run_inference(
        self, facts: Dict[str, Any], round_no: int = 1, invocation_id: Optional[str] = None,
        task_type: str = "first_visit",
        action: str = "reasoning",
        previous_candidate: Optional[Dict[str, Any]] = None,
        current_candidate: Optional[Dict[str, Any]] = None,
        operator_instruction: Optional[str] = None,
        review_feedback: Optional[Dict[str, Any]] = None,
        current_message: Optional[Dict[str, Any]] = None,
        **_ignored: Any,
    ) -> Dict[str, Any]:
        """模拟推理辨证席推演拟方（含自适应剂数推导）。

        返回值字段与 Provider 模式的 ReasoningCandidate 一致，
        新增字段在两种模式下语义相同，前端无需分支处理。

        v2 调用契约（本工程SPEC §6.1）：网关 stub 分支会透传
        action / previous_candidate / current_candidate / operator_instruction /
        review_feedback 等参数以保持两模式同一超集签名；stub 确定性基线
        接受但不使用它们（retry/adjustment 的输出差异由真实模型体现）。
        """
        # 自由对话旧 task_type 分支已删除；现行自由对话经 AgentGateway.run_free_dialogue
        # 调用专用 free_dialogue Schema，不进入工作台拟方 Stub。
        # 复诊分支支持
        follow_up_branch = None
        branch_rationale = None
        if task_type == "follow_up":
            from app.core.follow_up_engine import follow_up_engine
            # 从 facts 中尝试还原历史基准（若由上下文装配或上游传入）
            hist = facts.get("历史就诊基准") or {}
            eval_res = follow_up_engine.evaluate_follow_up_branch(facts, hist)
            follow_up_branch = eval_res.get("branch", "maintain")
            branch_rationale = eval_res.get("rationale")

        has_shao_yang = any("胸胁" in str(k) or "往来寒热" in str(v) for k, v in facts.items())

        if has_shao_yang:
            syndrome = "少阳郁热兼水饮内停证"
            pathogenesis = "邪犯少阳，枢机不利，三焦水道失畅，兼水饮内停"
            treatment = "和解少阳，温化水饮"
            formula = "小柴胡汤合小青龙汤加减"
            herbs = [
                {"name": "柴胡", "dose_han": "半斤", "dose_gram": 24.0, "role": "君"},
                {"name": "黄芩", "dose_han": "三两", "dose_gram": 9.0, "role": "臣"},
                {"name": "干姜", "dose_han": "三两", "dose_gram": 9.0, "role": "佐"},
                {"name": "五味子", "dose_han": "半升", "dose_gram": 6.0, "role": "佐"},
                {"name": "炙甘草", "dose_han": "三两", "dose_gram": 9.0, "role": "使"},
            ]
            adaptive_dose = 3
            rationale = "少阳枢机不利，病在半表半里，邪未结实。3 剂和解少阳兼蠲水饮，不可过剂耗气。"
            supporting = ["往来寒热", "胸胁苦满"]
            unknowns = ["口渴与否未采集"]
        else:
            syndrome = "太阳中风表虚营卫不和证"
            pathogenesis = "风邪袭表，营卫失和，卫外不固"
            treatment = "解肌发表，调和营卫"
            formula = "桂枝汤加减"
            herbs = [
                {"name": "桂枝", "dose_han": "三两", "dose_gram": 45.0, "role": "君"},
                {"name": "芍药", "dose_han": "三两", "dose_gram": 45.0, "role": "臣"},
                {"name": "生姜", "dose_han": "三两", "dose_gram": 45.0, "role": "佐"},
                {"name": "大枣", "dose_han": "十二枚", "dose_gram": 30.0, "role": "佐"},
                {"name": "炙甘草", "dose_han": "二两", "dose_gram": 30.0, "role": "使"},
            ]
            adaptive_dose = 2
            rationale = "风邪袭表，营卫失和。拟用桂枝汤调和营卫，2 剂取微汗即止，过汗伤阳。"
            supporting = ["恶风", "自汗"]
            unknowns = ["舌脉未采集"]

        return {
            "reasoning_summary": f"第 {round_no} 轮辨证：{syndrome}",
            "syndrome": syndrome,
            "pathogenesis": pathogenesis,
            "treatment_principle": treatment,
            "prescription_name": formula,
            "herbs": herbs,
            "suggested_doses": adaptive_dose,
            "dose_rationale": rationale,
            "decoction_instructions": "水煎温服，服后啜热稀粥一升余以助汗源，温覆令微汗。",
            "supporting_facts": supporting,
            "unknowns": unknowns,
            # 桩模式不伪造古籍引用：留空并由前端呈现诚实空态；
            # 真实引用只在 Provider 模式经 OpenViking 检索获得。
            "knowledge_refs": [],
            "round": round_no,
            "invocation_id": invocation_id or "",
            "follow_up_branch": follow_up_branch,
            "branch_rationale": branch_rationale,
            "derivation": {
                "path": "inferred",
                "basis_refs": [],
                "base_formula": None,
                "change_summary": [],
                "rationale": "基于已提供事实自适应推导",
            },
            "key_differentials": [],
            "limits": [],
            "correction_summary": [],
        }

    def run_review(
        self,
        facts: Dict[str, Any],
        inference_result: Dict[str, Any],
        round_no: int = 1,
        invocation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """模拟审核质控席反向证伪与质控决策（字段与 ReviewVerdict 一致）。"""
        if self.force_hard_stop:
            return self._verdict(
                Decision.HARD_STOP, ConfidenceDisplay.HARD_STOP,
                ["触发危急重症或绝对配伍禁忌硬红线，系统强制停止出方"],
                ["绝对禁忌不可调和"], round_no, invocation_id, "STOP",
                band="red",
                opinion="触发危急重症或绝对配伍禁忌硬红线，系统强制停止出方",
                classical_note="经方配伍大忌与危笃之候，不可妄投汤药",
                modern_note="违反中国药典十八反/十九畏禁忌或危急重症急救指南",
                challenge="在存在绝对禁忌或事实矛盾的情况下，是否仍必须使用当前候选？",
                issues=[{
                    "id": "iss-hard-stop",
                    "kind": "compatibility",
                    "severity": "hard",
                    "target": "/herbs",
                    "basis_refs": ["十八反"],
                    "description": "配伍禁忌绝对红线",
                }],
            )

        if self.force_low_confidence:
            return self._verdict(
                Decision.LOW_CONFIDENCE, ConfidenceDisplay.LOW_CONFIDENCE,
                ["第二轮重推后，表散与扶正之度仍存疑虑"],
                ["麻黄与细辛同用解表过峻，患者年迈脉沉细"], round_no, invocation_id, "LOW",
                band="amber",
                opinion="第二轮重推后，表散与扶正之度仍存疑虑，需操作者知情裁决",
                classical_note="经方考量解表过峻可能耗伤年迈正气",
                modern_note="临床需严密随访观察心率与血压变化",
                issues=[{
                    "id": "iss-low-conf",
                    "kind": "missing_condition",
                    "severity": "warning",
                    "target": "/herbs",
                    "basis_refs": ["四诊.脉象"],
                    "description": "年迈脉沉细宜防过汗",
                }],
            )

        if self.force_retry_once and round_no == 1:
            return self._verdict(
                Decision.RETRY, ConfidenceDisplay.CONTROVERSIAL,
                ["初审方药中温燥之品偏重，患者自述口干微渴，需防伤津"],
                ["温里与化燥存在轻度矛盾"], round_no, invocation_id, "RETRY",
                band="amber",
                opinion="初审方药中温燥之品偏重，患者自述口干微渴，需防伤津",
                classical_note="经方虽主解表，然津液已亏，须防过汗伤津，宜兼顾生津化燥",
                modern_note="注意监测患者体液平衡与用药反应",
                issues=[{
                    "id": "iss-retry",
                    "kind": "internal_conflict",
                    "severity": "correction",
                    "target": "/herbs",
                    "basis_refs": ["四诊.问诊.口渴"],
                    "description": "温里与化燥存在轻度矛盾",
                    "correction_request": "请酌加养阴生津之品或调整温燥剂量",
                }],
            )

        # 默认正常通过
        return self._verdict(
            Decision.PASS, ConfidenceDisplay.PASS, [], [], round_no, invocation_id, "PASS",
            band="green",
            opinion="已检查范围内未发现需操作者特别权衡的问题",
            classical_note="符合经方仲景方证辨析规范",
            modern_note="无已知药典配伍禁忌",
        )

    def run_challenge(
        self,
        candidate: Dict[str, Any],
        challenge: str,
        objections: List[str],
        *,
        facts: Optional[Dict[str, Any]] = None,
        invocation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """模拟推理席红标反问答复（返回立场、简要说明与可核验引用，绝不给替代方）。

        桩只引用调用方真实提供的已确认事实与候选已有知识证据，
        以便服务端 `evaluate_challenge_reply` 走真实的核验路径，而不是靠桩伪造结论。
        """
        fact_keys = sorted(str(k) for k in (facts or {}).keys())
        evidence_refs = [
            str(r) for r in ((candidate or {}).get("knowledge_refs") or []) if str(r).strip()
        ]
        return {
            "stance": "narrow",
            "rationale": "基于当前已确认事实与审核提出的配伍争议，建议收窄适应证范围并加强剂量监护，而非推翻原方证病机",
            "proposed_changes": ["收窄用药指征至表实兼里寒证", "暂缓加用辅助解表药味"],
            "fact_refs": fact_keys[:1],
            "evidence_refs": evidence_refs[:1],
        }

    def run_ui(
        self,
        facts: Dict[str, Any],
        missing_required: Optional[List[str]] = None,
        invocation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """模拟接诊席追问与事实归一化建议（字段与 UIFollowUp 一致）。

        注意：预置问法资产由 config/ui/intake-questions.json 提供，
        本方法只返回结构性占位，实际问项由 agent_gateway 从配置装载。
        """
        return {
            "follow_up_questions": [],
            "fact_normalization_suggestions": [],
            "missing_required": missing_required or [],
            "invocation_id": invocation_id or "",
        }

    @staticmethod
    def _verdict(
        decision: Decision,
        confidence: ConfidenceDisplay,
        objections: List[str],
        conflicts: List[str],
        round_no: int,
        invocation_id: Optional[str],
        tag: str,
        *,
        band: str = "green",
        opinion: str = "已检查范围内未发现需操作者特别权衡的问题",
        classical_note: str = "",
        modern_note: str = "",
        challenge: Optional[str] = None,
        issues: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        return {
            "decision": decision.value,
            "band": band,
            "opinion": opinion,
            "classical_note": classical_note,
            "modern_note": modern_note,
            "challenge": challenge,
            "objections": objections,
            "unresolved_conflicts": conflicts,
            "issues": issues or [],
            "unchecked": [],
            "confidence_display": confidence.value,
            "qc_id": f"QC-STUB-{round_no}-{tag}",
            "round": round_no,
            "review_version": round_no,
            "challenge_status": "pending" if (band == "red" and challenge) else "not_applicable",
            "challenge_reply": None,
            "review_action": "challenge" if (band == "red" and challenge) else ("hard_stop" if decision is Decision.HARD_STOP else ("retry" if decision is Decision.RETRY else "none")),
            "challenge_result": "not_applicable",
            "invocation_id": invocation_id or "",
        }


# 全局客户端桩单例
stub_llm_client = StubLLMClient()
