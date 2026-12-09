"""core.agent_gateway

三 Agent 调用网关（Phase B 工作包 B3）：
- 按配置在「确定性 Stub」与「真实 Provider」之间切换，两者返回同一超集契约。
- Stub 只作为可离线回归的确定性基线；真实环境必须使用 Provider，
  不得以 Stub 通过冒充真实模型集成完成（AGENTS.md 测试替身边界）。
- 模型失败归类上抛，由编排器转成结构化失败并保持状态不变、事实不丢。
"""

import json
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.agents import ProviderAdapter, make_llm_client
from app.agents.resilience import AgentCancelledError, check_cancelled
from app.agents import agent_runtime
from app.agents.llm_client import LLMProviderError, ProviderErrorCategory
from app.agents.provider_adapter import test_provider_connection as provider_connection_test
from app.agents.stub_llm_client import stub_llm_client
from app.core.config_manager import PROJECT_ROOT, config_manager
from app.core.model_routes import ModelOperationSnapshot, create_operation_snapshot, thaw_unit_rules

MODE_STUB = "stub"
MODE_PROVIDER = "provider"

INTAKE_QUESTIONS_FILE = PROJECT_ROOT / "config" / "ui" / "intake-questions.json"


class ModelSeatFailure(Exception):
    """模型席位失败：必须指明席位与错误类别，且不得推进状态机。"""

    def __init__(self, seat: str, category: str, reason: str):
        self.seat = seat
        self.category = category
        self.reason = reason
        super().__init__(f"模型席位 [{seat}] 调用失败（{category}）：{reason}")


class AgentGateway:
    """三 Agent 统一入口"""

    SEAT_UI = "ui_agent"
    SEAT_REASONING = "reasoning_agent"
    SEAT_REVIEW = "review_agent"

    @staticmethod
    def snapshot_unit_rules(operation_snapshot: ModelOperationSnapshot):
        return (thaw_unit_rules(operation_snapshot.weights_and_measures),
                thaw_unit_rules(operation_snapshot.traditional_units))

    def __init__(self, mode: Optional[str] = None, client=None, *, cancel_event=None, is_cancelled=None):
        self.cancel_event = cancel_event
        self.is_cancelled = is_cancelled
        self.mode = mode or config_manager.config.agents.mode
        self._client = client
        self._seat_clients: Dict[Any, Any] = {}

    def capture_operation_snapshot(self, operation_id: Optional[str] = None) -> ModelOperationSnapshot:
        from app.core.config_generation_engine import config_generation_engine
        from app.core.prompt_bundle import load_bundle

        runtime = config_generation_engine.get_runtime_pointer() or {}
        self._require_model_runtime(self.SEAT_REASONING)
        pair_id = runtime.get("active_prompt_pair_id")
        if pair_id:
            from app.core.prompt_pair import load_prompt_pair
            try:
                bundle = load_prompt_pair(config_generation_engine.root_dir, pair_id, config_manager.config).bundle
            except Exception as exc:
                raise ModelSeatFailure(self.SEAT_REASONING, "prompt_pair_unavailable", "提示词配对不可验证") from exc
        else:
            bundle = load_bundle()
        return create_operation_snapshot(
            config_manager.config,
            runtime_revision=runtime.get("runtime_revision"),
            prompt_bundle_version=bundle.version,
            operation_id=operation_id,
            prompt_pair_id=pair_id, prompt_bundle=bundle,
        )

    def restore_operation_snapshot(self, *, operation_id: str, runtime_revision: Optional[str],
                                   prompt_pair_id: Optional[str] = None) -> ModelOperationSnapshot:
        from app.core.config_generation_engine import config_generation_engine
        from app.core.prompt_pair import load_prompt_pair

        if not runtime_revision:
            raise ModelSeatFailure(self.SEAT_REVIEW, "snapshot_unavailable", "缺少运行代")
        try:
            stored = config_generation_engine.load_revision_snapshot(runtime_revision)
            config = stored["config"]
        except Exception as exc:
            raise ModelSeatFailure(self.SEAT_REVIEW, "snapshot_unavailable", "运行代不可验证") from exc
        pair_id = prompt_pair_id or stored["prompt_pair_id"]
        try:
            if not pair_id or pair_id != stored["prompt_pair_id"]:
                raise ValueError("提示词配对与运行代不一致或缺失")
            bundle = load_prompt_pair(config_generation_engine.root_dir, pair_id, config).bundle
            if stored.get("prompt_bundle_id") != bundle.id:
                raise ValueError("提示词包与运行代不一致")
        except Exception as exc:
            raise ModelSeatFailure(self.SEAT_REVIEW, "prompt_pair_unavailable", "提示词配对不可验证") from exc
        return create_operation_snapshot(config, runtime_revision=runtime_revision,
            prompt_bundle_version=bundle.version, operation_id=operation_id,
            prompt_pair_id=pair_id, prompt_bundle=bundle)

    @staticmethod
    def _require_model_runtime(seat: str) -> None:
        from app.core.config_generation_engine import config_generation_engine

        if not config_generation_engine.model_runtime_available:
            raise ModelSeatFailure(seat, "prompt_pair_unavailable", "运行配置与提示词配对不可验证")

    def seat_client(self, seat: str, operation_snapshot: Optional[ModelOperationSnapshot] = None):
        """按操作快照取供应商客户端；同操作后续席位不得读取更新后的全局配置。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        self._require_model_runtime(seat)
        if self._client is not None:
            if isinstance(self._client, ProviderAdapter):
                self._client.cancel_event = self.cancel_event
                self._client.is_cancelled = self.is_cancelled
            return self._client
        snapshot = operation_snapshot or self.capture_operation_snapshot()
        route_id = {
            self.SEAT_UI: "intake",
            self.SEAT_REASONING: "reasoning",
            self.SEAT_REVIEW: "review",
        }[seat]
        route = snapshot.routes[route_id]
        cache_key = (seat, snapshot.operation_id, route_id)
        if cache_key not in self._seat_clients:
            provider = snapshot.connections[route.provider_id]
            self._seat_clients[cache_key] = make_llm_client(
                route.provider_id,
                override_cfg={
                    "api_base": provider.api_base,
                    "api_key": provider.api_key,
                    "model_name": route.model_name,
                    "reasoning_effort": route.reasoning_effort,
                    "timeout_ms": route.timeout_ms,
                },
            )
        client = self._seat_clients[cache_key]
        client.cancel_event = self.cancel_event
        client.is_cancelled = self.is_cancelled
        return client

    @property
    def client(self):
        """兼容旧调用：默认返回推理席客户端。"""
        return self.seat_client(self.SEAT_REASONING)

    @property
    def is_provider_mode(self) -> bool:
        """真实 Provider 模式。仅此模式的结果可作为真实模型集成证据。"""
        return self.mode == MODE_PROVIDER

    def invalidate_clients(self) -> None:
        """配置变更时释放缓存的席位客户端（SPEC §5.3 / T09）"""
        self._seat_clients.clear()

    # ---------------- 内部 ----------------

    def _wrap(self, seat: str, fn, *args, **kwargs) -> Dict[str, Any]:
        check_cancelled(self.cancel_event, self.is_cancelled)
        try:
            result = fn(*args, **kwargs)
            check_cancelled(self.cancel_event, self.is_cancelled)
            return result
        except LLMProviderError as e:
            raise ModelSeatFailure(seat, e.category.value, str(e)) from e

    # ---------------- 三 Agent ----------------

    def run_intake_supplement(
        self, payload: Dict[str, Any], *, operation_snapshot: Optional[ModelOperationSnapshot] = None,
        timeout_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            raise ModelSeatFailure(self.SEAT_UI, "route_unavailable", "补问需要已启用配对与 Provider 模式")
        return self._wrap(
            self.SEAT_UI, agent_runtime.run_intake_supplement_agent, payload,
            invocation_id=payload.get("request_id"),
            client=self.seat_client(self.SEAT_UI, operation_snapshot),
            timeout_ms=timeout_ms,
        )

    def run_ui(
        self,
        facts: Dict[str, Any],
        *,
        task_type: str = "first_visit",
        message: Optional[str] = None,
        invocation_id: Optional[str] = None,
        chief_complaint: str = "",
        missing_required: Optional[List[str]] = None,
        channel: str = "",
        negative_facts: Optional[Dict[str, str]] = None,
        unknown_facts: Optional[Dict[str, str]] = None,
        unobserved_declarations: Optional[List[str]] = None,
        fact_key_whitelist: Optional[List[str]] = None,
        scenario: Optional[str] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """UI 席：追问与事实归一化建议。

        Stub 模式返回**配置驱动的预置问法**（ADR-006 要求问法资产配置化）；
        Provider 模式调用真实 UI Agent 生成适配当前主诉的动态追问。
        """
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            return self._stub_ui_questions(chief_complaint, facts, missing_required or [])
        return self._wrap(
            self.SEAT_UI, agent_runtime.run_ui_agent, facts,
            task_type=task_type, message=message,
            invocation_id=invocation_id, client=self.seat_client(self.SEAT_UI, operation_snapshot),
            channel=channel, scenario=scenario,
            negative_facts=negative_facts, unknown_facts=unknown_facts,
            unobserved_declarations=unobserved_declarations,
            fact_key_whitelist=fact_key_whitelist,
        )

    def run_feedback_ui(self, payload: Dict[str, Any], *, invocation_id: str,
                        operation_snapshot: Optional[ModelOperationSnapshot] = None) -> Dict[str, Any]:
        """真实复诊临时交流；不走会写调用遥测的正式接诊 runtime。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            raise ModelSeatFailure(self.SEAT_UI, "dependency_unready", "临时复诊不使用固定问题桩")
        from app.core.feedback_ui_agent import run_feedback_ui_agent
        try:
            return self._wrap(self.SEAT_UI, run_feedback_ui_agent, payload,
                              invocation_id=invocation_id, client=self.seat_client(self.SEAT_UI, operation_snapshot))
        except (ValueError, TypeError, KeyError) as exc:
            raise ModelSeatFailure(self.SEAT_UI, "malformed_response", "复诊 UI 输入或输出结构无效") from exc

    def run_follow_up_surface(self, payload: Dict[str, Any], *, invocation_id: str,
                              operation_snapshot: Optional[ModelOperationSnapshot] = None) -> Dict[str, Any]:
        """连续分析工作面生成；stub 模式拒绝冒充真实模型输出。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            raise ModelSeatFailure(self.SEAT_UI, "dependency_unready", "连续分析不使用固定问题桩")
        from app.core.follow_up_surface_agent import run_follow_up_surface_agent
        try:
            return self._wrap(self.SEAT_UI, run_follow_up_surface_agent, payload,
                              invocation_id=invocation_id, client=self.seat_client(self.SEAT_UI, operation_snapshot))
        except (ValueError, TypeError, KeyError) as exc:
            raise ModelSeatFailure(self.SEAT_UI, "malformed_response", "连续分析 UI 输入或输出结构无效") from exc

    def run_ui_assembly(
        self,
        *,
        chief_complaint: str,
        disease_label: str = "",
        patient_profile: Optional[Dict[str, Any]] = None,
        encounter_type: str = "first_visit",
        fact_key_whitelist: Optional[List[str]] = None,
        invocation_id: Optional[str] = None,
        channel: str = "",
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """UI 席联合装配（第二轮修复 SPEC §4.4 路径 B）。

        与 `run_ui` 的边界：`run_ui` 只做追问与归一化；本方法产出四诊工作面装配结果。

        **stub 模式一律失败**：确定性桩无法产出真实工作面，若在此返回预置卡即为
        「用假数据冒充模型输出」，违反 AGENTS.md「失败不假成功」红线。因此 stub 模式
        直接抛 ModelSeatFailure，由装配端点映射为 model_failed（503）并留在 Step 1。
        """
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            raise ModelSeatFailure(
                self.SEAT_UI, "stub_mode_no_assembly",
                "当前为确定性桩模式，不提供工作面装配；装配必须走真实模型席位，禁止以预置卡冒充",
            )
        return self._wrap(
            self.SEAT_UI, agent_runtime.run_ui_assembly_agent,
            chief_complaint=chief_complaint, disease_label=disease_label,
            patient_profile=patient_profile, encounter_type=encounter_type,
            fact_key_whitelist=fact_key_whitelist, invocation_id=invocation_id,
            client=self.seat_client(self.SEAT_UI, operation_snapshot),
            channel=channel,
        )

    @staticmethod
    def _stub_ui_questions(
        chief_complaint: str, facts: Dict[str, Any], missing_required: List[str]
    ) -> Dict[str, Any]:
        """确定性预置问项：按主症锚点匹配，未命中用兜底问项。"""
        try:
            cfg = json.loads(INTAKE_QUESTIONS_FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {"follow_up_questions": [], "fact_normalization_suggestions": [],
                    "missing_required": missing_required, "source": "config_missing"}

        text = f"{chief_complaint} " + " ".join(str(v) for v in facts.values())
        chosen = None
        for anchor in cfg.get("chief_complaint_anchors", {}).get("anchors", []):
            if any(kw in text for kw in anchor.get("keywords", [])):
                chosen = anchor
                break
        questions = (chosen or cfg.get("fallback_questions", {})).get("questions", [])

        asked = set(facts.keys())
        pending = [q for q in questions if q.get("key") not in asked]
        return {
            "follow_up_questions": pending,
            "fact_normalization_suggestions": [],
            "missing_required": missing_required,
            "anchor": (chosen or {}).get("anchor_key", "fallback"),
            "source": "config_preset",
        }

    def run_reasoning(
        self,
        facts: Dict[str, Any],
        fact_capture: Optional[Dict[str, Any]] = None,
        *,
        task_type: str = "first_visit",
        round_no: int = 1,
        invocation_id: Optional[str] = None,
        channel: str = "",
        collected_keys: Optional[List[str]] = None,
        negative_facts: Optional[Dict[str, str]] = None,
        unknown_facts: Optional[Dict[str, str]] = None,
        unobserved_declarations: Optional[List[str]] = None,
        scenario: Optional[str] = None,
        action: str = "reasoning",
        previous_candidate: Optional[Dict[str, Any]] = None,
        current_candidate: Optional[Dict[str, Any]] = None,
        operator_instruction: Optional[str] = None,
        review_feedback: Optional[Dict[str, Any]] = None,
        current_message: Optional[Dict[str, Any]] = None,
        history: Optional[List[Dict[str, Any]]] = None,
        evidence: Optional[Dict[str, Any]] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """推理席：产出候选方案（支持 reasoning、retry_reasoning、adjustment）。两模式返回同一超集契约。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            result = stub_llm_client.run_inference(
                facts, round_no=round_no, invocation_id=invocation_id, task_type=task_type,
                action=action, previous_candidate=previous_candidate, current_candidate=current_candidate,
                operator_instruction=operator_instruction, review_feedback=review_feedback,
                current_message=current_message,
            )
            if operation_snapshot is not None:
                weights, units = self.snapshot_unit_rules(operation_snapshot)
                result = agent_runtime._normalize_candidate_units(result, weights, units)
            return result
        operation_snapshot = operation_snapshot or self.capture_operation_snapshot()
        weights_and_measures, traditional_units = self.snapshot_unit_rules(operation_snapshot)
        return self._wrap(
            self.SEAT_REASONING, agent_runtime.run_reasoning_agent, facts,
            fact_capture=fact_capture,
            task_type=task_type, round_no=round_no,
            invocation_id=invocation_id, client=self.seat_client(self.SEAT_REASONING, operation_snapshot),
            channel=channel, collected_keys=collected_keys,
            negative_facts=negative_facts, unknown_facts=unknown_facts,
            unobserved_declarations=unobserved_declarations,
            scenario=scenario, action=action,
            previous_candidate=previous_candidate,
            current_candidate=current_candidate,
            operator_instruction=operator_instruction,
            review_feedback=review_feedback,
            current_message=current_message, history=history, evidence=evidence,
            weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        )

    def run_review(
        self,
        facts: Dict[str, Any],
        candidate: Dict[str, Any],
        fact_capture: Optional[Dict[str, Any]] = None,
        *,
        round_no: int = 1,
        invocation_id: Optional[str] = None,
        channel: str = "",
        collected_keys: Optional[List[str]] = None,
        negative_facts: Optional[Dict[str, str]] = None,
        unknown_facts: Optional[Dict[str, str]] = None,
        unobserved_declarations: Optional[List[str]] = None,
        scenario: Optional[str] = None,
        evidence: Optional[Dict[str, Any]] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """审验席：非对抗有限核对并输出四态。不得替推理席改方后直接 pass。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            if operation_snapshot is not None:
                weights, units = self.snapshot_unit_rules(operation_snapshot)
                candidate = agent_runtime._normalize_candidate_units(candidate, weights, units)
            return stub_llm_client.run_review(facts, candidate, round_no=round_no, invocation_id=invocation_id)
        operation_snapshot = operation_snapshot or self.capture_operation_snapshot()
        weights_and_measures, traditional_units = self.snapshot_unit_rules(operation_snapshot)
        return self._wrap(
            self.SEAT_REVIEW, agent_runtime.run_review_agent, facts, candidate,
            fact_capture=fact_capture,
            round_no=round_no, invocation_id=invocation_id, client=self.seat_client(self.SEAT_REVIEW, operation_snapshot),
            channel=channel, collected_keys=collected_keys,
            negative_facts=negative_facts, unknown_facts=unknown_facts,
            unobserved_declarations=unobserved_declarations, scenario=scenario,
            evidence=evidence,
            weights_and_measures=weights_and_measures, traditional_units=traditional_units,
            prompt_bundle=getattr(operation_snapshot, "prompt_bundle", None),
        )

    def run_challenge(
        self,
        facts: Dict[str, Any],
        candidate: Dict[str, Any],
        challenge: str,
        *,
        objections: Optional[List[str]] = None,
        issues: Optional[List[Dict[str, Any]]] = None,
        task_type: str = "first_visit",
        invocation_id: Optional[str] = None,
        channel: str = "",
        scenario: Optional[str] = None,
        current_message: Optional[Dict[str, Any]] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """推理席红标反问答复（两模式返回同一超集契约）。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            if operation_snapshot is not None:
                weights, units = self.snapshot_unit_rules(operation_snapshot)
                candidate = agent_runtime._normalize_candidate_units(candidate, weights, units)
            return stub_llm_client.run_challenge(
                candidate=candidate,
                challenge=challenge,
                objections=objections or [],
                facts=facts,
                invocation_id=invocation_id,
            )
        operation_snapshot = operation_snapshot or self.capture_operation_snapshot()
        weights_and_measures, traditional_units = self.snapshot_unit_rules(operation_snapshot)
        return self._wrap(
            self.SEAT_REASONING,
            agent_runtime.run_challenge_reasoning_agent,
            facts,
            candidate,
            challenge,
            objections=objections,
            issues=issues,
            task_type=task_type,
            invocation_id=invocation_id,
            client=self.seat_client(self.SEAT_REASONING, operation_snapshot),
            channel=channel,
            scenario=scenario,
            current_message=current_message,
            weights_and_measures=weights_and_measures, traditional_units=traditional_units,
        )

    def run_consult(
        self,
        facts: Dict[str, Any],
        current_plan: Dict[str, Any],
        question: str,
        *,
        task_type: str = "first_visit",
        invocation_id: Optional[str] = None,
        channel: str = "",
        collected_keys: Optional[List[str]] = None,
        negative_facts: Optional[Dict[str, str]] = None,
        unknown_facts: Optional[Dict[str, str]] = None,
        unobserved_declarations: Optional[List[str]] = None,
        scenario: Optional[str] = None,
        evidence: Optional[Dict[str, Any]] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
        round_review: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """研析席：就地讨论当前待终审方案（ADR-007 D1）。

        **stub 模式一律失败**：确定性桩无法产出真实辨析，返回预置文本即为
        「用假数据冒充模型输出」。失败由 consult_service 映射为 model_failed（503），
        由操作者决定是否重试（SPEC §6.7「失败如实」）。
        """
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            raise ModelSeatFailure(
                self.SEAT_REASONING, "stub_mode_no_consult",
                "当前为确定性桩模式，不提供就地研析；研析必须走真实模型席位，禁止以预置文本冒充",
            )
        operation_snapshot = operation_snapshot or self.capture_operation_snapshot()
        weights_and_measures, traditional_units = self.snapshot_unit_rules(operation_snapshot)
        return self._wrap(
            self.SEAT_REASONING, agent_runtime.run_consult_agent, facts, current_plan, question,
            task_type=task_type, invocation_id=invocation_id,
            client=self.seat_client(self.SEAT_REASONING, operation_snapshot),
            channel=channel, collected_keys=collected_keys,
            negative_facts=negative_facts, unknown_facts=unknown_facts,
            unobserved_declarations=unobserved_declarations, scenario=scenario,
            evidence=evidence,
            weights_and_measures=weights_and_measures, traditional_units=traditional_units,
            **({'round_review': round_review} if round_review is not None else {}),
        )

    def run_cpm_companion(
        self,
        facts: Dict[str, Any],
        current_plan: Dict[str, Any],
        *,
        task_type: str = "first_visit",
        invocation_id: Optional[str] = None,
        channel: str = "",
        scenario: Optional[str] = None,
        evidence: Optional[Dict[str, Any]] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """伴生 Agent：利用操作者阅读主方空窗，推导伴生成药建议。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            return {
                "condition_understood": "暂无煎药条件，需寻求同治法中成药过渡方案",
                "alternatives": [
                    {
                        "product_name": "川贝清肺糖浆",
                        "form": "中成药",
                        "efficacy_match": "润肺养胃化痰",
                        "priority": 1,
                        "usage_spec": "一次10~15毫升，一日3次",
                        "avoid_if": ["风寒咳嗽不宜"],
                        "evidence_status": "kb_verified",
                    }
                ],
                "clinical_analysis": "清燥润肺，应急首选",
                "references": [],
            }
        return self._wrap(
            self.SEAT_REASONING, agent_runtime.run_cpm_companion_agent, facts, current_plan,
            task_type=task_type, invocation_id=invocation_id,
            client=self.seat_client(self.SEAT_REASONING, operation_snapshot),
            channel=channel, scenario=scenario,
            evidence=evidence,
        )

    def run_free_dialogue(
        self,
        message: str,
        *,
        evidence_bundle: Optional[Any] = None,
        history: Optional[List[Dict[str, Any]]] = None,
        invocation_id: Optional[str] = None,
        channel: str = "chat",
        run_id: Optional[str] = None,
        operation_snapshot: Optional[ModelOperationSnapshot] = None,
    ) -> Dict[str, Any]:
        """自由对话深度推理席（大纲 §8.3 / §8.4）：真实 Provider 与确定性 Stub 双模。"""
        check_cancelled(self.cancel_event, self.is_cancelled)
        if not self.is_provider_mode:
            refs = [s.evidence_id for s in getattr(evidence_bundle, "sources", [])][:2]
            inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
            return {
                "schema_version": "free_dialogue_reply.v1",
                "answer": f"基于中医理法辨析：针对「{message}」，此属气机与营卫调和范畴。结合经典条文，当以审证求因为本。",
                "evidence_refs": refs,
                "reasoning_path": "cited" if refs else "inferred",
                "formula_mentions": [],
                "uncertainties": ["当前为测试模式，未提供具体脉象与舌象"],
                "caveats": ["自由对话结论属学术与调理探讨，不作为临床处方凭据"],
                "emergency_action": "none",
                "candidate_requires_review": False,
                "invocation_id": inv,
                "prompt_manifest": {
                    "provider": "stub",
                    "model": "stub-reasoner",
                    "schema_id": "free_dialogue_reply.v1",
                    "invocation_id": inv,
                    "run_id": run_id or f"run-{uuid.uuid4().hex[:8]}",
                },
                "model_ref": {"provider": "stub", "model": "stub-reasoner"},
            }

        return self._wrap(
            self.SEAT_REASONING,
            agent_runtime.run_free_dialogue_reasoning,
            message,
            evidence_bundle=evidence_bundle,
            history=history,
            invocation_id=invocation_id,
            client=self.seat_client(self.SEAT_REASONING, operation_snapshot),
            channel=channel,
            run_id=run_id,
            provider_timeout_ms=(operation_snapshot.routes["reasoning"].timeout_ms
                                 if operation_snapshot is not None else None),
        )

    # ---------------- 设置页连接测试 ----------------
    def test_connection(self, provider_name: Optional[str] = None) -> Dict[str, Any]:
        """供应商连接测试：结构化返回，绝不抛裸异常。

        注意 `test_provider_connection` 是 provider_adapter 的**模块级函数**，
        不是 ProviderAdapter 的方法。
        """
        try:
            return provider_connection_test(provider_name or self._provider_name())
        except LLMProviderError as e:
            return {"ok": False, "error_category": e.category.value, "reason": str(e)}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error_category": ProviderErrorCategory.UNKNOWN.value, "reason": str(e)}

    def _provider_name(self) -> str:
        """三席可配置不同供应商；连接测试默认取推理席所用供应商。"""
        cfg = config_manager.config.agents
        return cfg.reasoning_provider

    # ---------------- 前缀缓存无感预热 (max_tokens=16) ----------------
    def warmup_workbench_prefixes(
        self,
        scenario: str = "first_visit",
        *,
        cooldown_s: float = 150.0,
        max_tokens: int = 16,
    ) -> Dict[str, Any]:
        """并发预热推理席与复核席的稳定 system 前缀，内置防抖冷却，失败静默降级。"""
        import threading
        import time
        from concurrent.futures import ThreadPoolExecutor
        from app.core.context_assembler import context_assembler
        from app.core.workbench_observability import record_call

        if self.mode != MODE_PROVIDER:
            return {"skipped": True, "reason": "non_provider_mode"}

        normalized_scenario = "follow_up" if scenario == "follow_up" else "first_visit"
        lock = getattr(self, "_warmup_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._warmup_lock = lock
        last_map = getattr(self, "_warmup_last_ts", None)
        if last_map is None:
            last_map = {}
            self._warmup_last_ts = last_map

        now = time.monotonic()
        with lock:
            last_ts = last_map.get(normalized_scenario, 0.0)
            if cooldown_s > 0 and (now - last_ts) < cooldown_s:
                return {"skipped": True, "reason": "cooldown", "scenario": normalized_scenario}
            last_map[normalized_scenario] = now

        try:
            op_snapshot = self.capture_operation_snapshot()
        except Exception as exc:  # noqa: BLE001
            return {"skipped": True, "reason": type(exc).__name__}

        bundle = op_snapshot.prompt_bundle
        seats = (
            (self.SEAT_REASONING, "reasoning", "reasoner" if normalized_scenario == "never" else "chat"),
            (self.SEAT_REVIEW, "review", "chat"),
        )

        def _warm_one(role: str, action: str, model_kind: str) -> Dict[str, Any]:
            try:
                client = self.seat_client(role, op_snapshot)
                if not hasattr(client, "warmup_prefix"):
                    return {"ok": False, "reason": "unsupported_client"}
                assemble_extra: Dict[str, Any] = {"facts": {"chief_complaint": "warmup"}}
                if role == self.SEAT_REVIEW:
                    assemble_extra["current_candidate"] = {"prescription_name": "warmup"}
                envelope, _ = context_assembler.assemble_v2(
                    role=role,
                    scenario=normalized_scenario,
                    action=action,
                    attempt=1,
                    invocation_id=f"warm-{uuid.uuid4().hex[:8]}",
                    channel="workbench",
                    output_schema={"schema_id": f"warmup.{action}", "json_schema": {"type": "object"}},
                    bundle=bundle,
                    **assemble_extra,
                )
                system_text, _ = envelope.render_messages()
                res = client.warmup_prefix(system_text, model_kind=model_kind, max_tokens=max_tokens)
                record_call(
                    seat=role,
                    action="warmup",
                    duration_ms=float(res.get("latency_ms") or 0.0),
                    provider=getattr(client, "provider_name", None),
                    model=res.get("model"),
                    usage=res.get("usage") or None,
                    error_category=None if res.get("ok") else str(res.get("error") or res.get("status_code") or "warmup_failed"),
                    scenario=normalized_scenario,
                )
                return res
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "error": type(exc).__name__}

        results: Dict[str, Any] = {}
        with ThreadPoolExecutor(max_workers=2) as pool:
            futs = {role: pool.submit(_warm_one, role, action, mk) for role, action, mk in seats}
            for role, fut in futs.items():
                results[role] = fut.result()
        return {"skipped": False, "scenario": normalized_scenario, "results": results}


agent_gateway = AgentGateway()
