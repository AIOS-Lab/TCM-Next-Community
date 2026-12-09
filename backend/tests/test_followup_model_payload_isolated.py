"""Q2 L1/L2 隔离测试：执行生产 run_intake_chain，不调用真实模型/网络/配置。

真实 domain 投影、状态机与生产编排；gateway、存储、前门规则结果、审验归一均为替身。
不证明真实规则库、提示词装配、模型医学质量或持久化接线正确。
"""
import asyncio
from copy import deepcopy
import importlib
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace as NS
from unittest.mock import Mock

import re

import pytest


BACKEND = Path(__file__).resolve().parents[1]


@pytest.fixture
def chain(monkeypatch):
    # 避免 app.main、全局 conftest、在役配置和存储单例被导入；退出后恢复模块表。
    previous = {k: v for k, v in sys.modules.items() if k == "app" or k.startswith("app.")}
    for key in previous:
        monkeypatch.delitem(sys.modules, key)

    def module(name, **attrs):
        value = ModuleType(name)
        value.__dict__.update(attrs)
        monkeypatch.setitem(sys.modules, name, value)
        return value

    module("app", __path__=[str(BACKEND / "app")])
    module("app.core", __path__=[str(BACKEND / "app/core")])
    domain = importlib.import_module("app.domain")
    calls = []
    gateway = NS(mode="isolated-L1-L2", is_provider_mode=False)

    class ModelSeatFailure(Exception):
        seat = "review_agent"
        category = "timeout"
        reason = "合成审核超时"

    def reasoning(facts, **kwargs):
        calls.append(("reasoning", deepcopy(facts), deepcopy(kwargs)))
        return {"prescription_name": "测试候选", "herbs": [{"name": "测试药味", "dose": "3g"}]}

    def review(facts, candidate, **kwargs):
        calls.append(("review", deepcopy(facts), deepcopy(kwargs)))
        return {"decision": "retry" if kwargs["round_no"] == 1 else "pass", "issues": [], "opinion": "隔离审验"}

    gateway.run_reasoning = reasoning
    gateway.run_review = review
    gateway.run_ui = Mock(side_effect=AssertionError("复诊不得调用 UI 席"))
    module("app.core.agent_gateway", agent_gateway=gateway, ModelSeatFailure=ModelSeatFailure)
    module("app.core.security", get_current_principal_id=lambda: "isolated-operator")
    module("app.core.config_manager", config_manager=NS(), PROJECT_ROOT=BACKEND.parent)
    module("app.core.context_assembler", FOUR_DIAGNOSIS_TASK_TYPES={"first_visit", "follow_up"}, context_assembler=NS())
    ledger = Mock()
    module("app.core.ledger_writer", ledger_writer=ledger)
    gate = NS(requires_clarification=False, is_hard_stop=False, violations=[], context_type="reality", message="隔离前门")
    module("app.core.preflight", CONTEXT_REALITY="reality", preflight_gate=NS(evaluate=Mock(return_value=gate)))
    module("app.core.workbench_observability", record_call=Mock())
    knowledge = NS(check_contraindications=Mock(return_value=[]))
    module("app.storage", knowledge_engine=knowledge, PersistenceFailureError=type("PersistenceFailureError", (Exception,), {}))
    module("app.core.workbench_scope", ensure_scope_container=Mock())
    module("app.core.workbench_evidence", collect_evidence=Mock(return_value={"status": "isolated"}))
    history = {"has_history": True, "last_prescription_name": "历史测试方", "last_doses": None,
               "last_syndrome": "历史证", "last_herbs": [{"name": "历史药", "dose": "7g"}],
               "review_band": "amber", "accepted_candidate_ref": {"generation_id": "old-generation"}}
    history_reader = Mock(return_value=history)
    module("app.core.follow_up_engine", follow_up_engine=NS(get_last_visit_context=history_reader, verify_consistency=Mock(return_value=[])))
    module("app.core.decision_normalizer", normalize_review_verdict=lambda value, **kwargs: value,
           DecisionNormalizationError=type("DecisionNormalizationError", (Exception,), {}))
    module("app.core.episode_history_service", candidate_reference=Mock(return_value={"generation_id": "isolated"}))
    module("app.core.pending_draft_service", pending_draft_service=NS(save=Mock(return_value=NS(result="accepted", body={}))))
    module("app.core.cpm_companion_service", trigger_async_cpm_companion=Mock())
    report = {"recommendation_id": "rec-old", "run_id": "run-old", "target_version": "v2",
              "state": "unknown", "actual_description": "无法确认实际服药情况", "reported_at": 300,
              "started_at": 100, "stopped_at": 200}
    binding = {"message_id": "message-execution", "version": 2, "report_sha256": "a" * 64}
    frozen = NS(execution_binding=NS(model_dump=lambda **kwargs: {"report": deepcopy(report), **binding}),
                receipt=NS(execution_binding_sha256="b" * 64))
    frozen_reader = Mock(return_value=frozen)
    module("app.core.feedback_session_manager", feedback_session_manager=NS(get_frozen_snapshot=frozen_reader))
    flow = importlib.import_module("app.core.intake_flow")
    monkeypatch.setattr(flow, "config_versions_from_bundle", lambda: domain.ConfigVersions())
    session = NS(state_machine=domain.EncounterStateMachine(), profile_id="profile-test", episode_id="target-episode",
                 source_episode_id="source-episode", broadcast_event=Mock())
    snapshot = {"schema_version": "workbench_input.v3", "source_episode_id": "snapshot-source",
                "profile_snapshot": {"name": "隐私姓名样本", "phone": "13900001234", "age": None, "gender": "unknown"},
                "confirmed_execution_report": deepcopy(report),
                "facts": [{"fact_key": "四诊.问诊.汗出", "value": "汗出如常", "status": "denied"},
                          {"fact_key": "四诊.切诊.脉象", "value": "无法判断", "status": "unknown"}]}
    cmd = domain.CommandRequest(command_id="command-isolated", workflow_id="workflow-test", profile_id=session.profile_id,
                                episode_id=session.episode_id, encounter_type="follow_up", chief_complaint="复诊主诉",
                                input=snapshot, frozen_input_ref={"input_snapshot_id": "snapshot-frozen",
                                "confirmation_receipt_id": "receipt-test", "fact_envelope_hash": "c" * 64})
    harness = NS(flow=flow, domain=domain, session=session, cmd=cmd, calls=calls, gate=gate, knowledge=knowledge,
                 report=report, binding=binding, frozen=frozen, frozen_reader=frozen_reader,
                 history=history, history_reader=history_reader, ledger=ledger, gateway=gateway)
    harness.run = lambda: asyncio.run(flow.run_intake_chain(session, cmd))
    try:
        yield harness
    finally:
        for key in list(sys.modules):
            if key == "app" or key.startswith("app."):
                sys.modules.pop(key, None)
        sys.modules.update(previous)


def assert_four_calls(chain):
    assert [(kind, kw["round_no"]) for kind, _, kw in chain.calls] == [
        ("reasoning", 1), ("review", 1), ("reasoning", 2), ("review", 2)]
    assert chain.calls[2][2]["action"] == "retry_reasoning"
    assert chain.calls[2][2]["previous_candidate"]["prescription_name"] == "测试候选"


def test_first_visit_unobserved_is_declaration_not_asserted_fact(chain):
    """初诊 v2 快照里的「未采集」只能作为声明留痕，不能混进已确认事实写账本。

    反例：把 facts 原样交给 record_fact_asserted，账本按 unobserved 状态拒绝写入，
    整个 /workbench/command 直接 500，初次分析无法发起。
    """
    chain.cmd.encounter_type = "first_visit"
    chain.cmd.frozen_input_ref = None
    chain.cmd.input = {
        "schema_version": "workbench_input.v2",
        "input_revision": 1,
        "encounter_type": "first_visit",
        "profile_snapshot": {"name": "隔离样本", "gender": "female", "age": 45},
        "chief_complaint": "受凉后无汗身痛",
        "facts": [
            {"fact_key": "四诊.问诊.汗出", "value": "无汗", "status": "observed"},
            {"fact_key": "四诊.问诊.咽喉", "value": "未查", "status": "unobserved"},
            {"fact_key": "四诊.切诊.脉象", "value": "无法判断", "status": "unknown"},
        ],
    }

    def strict_record(**kwargs):
        unobserved = {k for k, v in kwargs["fact_statuses"].items() if v.value == "unobserved"}
        assert set(kwargs["facts"]) & unobserved == set(), "未采集事实不得进入已确认事实层"
        assert "四诊.问诊.咽喉" in (kwargs.get("unobserved_declarations") or [])

    chain.ledger.record_fact_asserted = Mock(side_effect=strict_record)
    result = chain.run()
    assert result.data.get("error") is None
    assert result.current_state == chain.domain.EncounterState.AWAITING_OPERATOR_CONFIRMATION
    chain.ledger.record_fact_asserted.assert_called_once()


@pytest.mark.parametrize("state", ["not_executed", "partially_executed", "executed", "changed", "unknown"])
def test_execution_report_and_binding_reach_every_model_call(chain, state):
    chain.report["state"] = state
    chain.cmd.input["confirmed_execution_report"] = deepcopy(chain.report)
    # 客户端附加来源不能替代服务端冻结绑定。
    chain.cmd.input["execution_binding"] = {"message_id": "client-forged"}
    result = chain.run()
    assert result.current_state == chain.domain.EncounterState.AWAITING_OPERATOR_CONFIRMATION
    assert_four_calls(chain)
    for _, facts, _ in chain.calls:
        assert facts["实际服药执行"] == chain.report
        assert facts["执行报告绑定来源"] == {**chain.binding, "execution_binding_sha256": "b" * 64}
    chain.frozen_reader.assert_called_once_with("snapshot-frozen")


@pytest.mark.parametrize("missing", [True, False])
def test_absent_report_is_explicit_null(chain, missing):
    chain.cmd.frozen_input_ref = None
    if missing:
        chain.cmd.input.pop("confirmed_execution_report")
    else:
        chain.cmd.input["confirmed_execution_report"] = None
    chain.run()
    assert_four_calls(chain)
    for _, facts, _ in chain.calls:
        assert "实际服药执行" in facts
        assert facts["实际服药执行"] is None
        assert facts["执行报告绑定来源"] is None


def test_unknown_denied_history_and_privacy_survive_retry(chain):
    chain.run()
    assert_four_calls(chain)
    for _, facts, kw in chain.calls:
        assert kw["unknown_facts"] == {"四诊.切诊.脉象": "无法判断"}
        assert kw["negative_facts"] == {"四诊.问诊.汗出": "汗出如常"}
        assert "四诊.切诊.脉象" not in facts
        assert "四诊.问诊.汗出" not in facts
        assert kw["unobserved_declarations"]
        assert facts["历史就诊基准"] == chain.history
        assert "患者画像" not in facts
        serialized = repr((facts, kw))
        assert "隐私姓名样本" not in serialized
        assert "13900001234" not in serialized
    chain.history_reader.assert_called_once_with("profile-test", "source-episode")
    chain.gateway.run_ui.assert_not_called()


def test_explicit_unknown_with_null_value_reaches_all_model_calls(chain):
    chain.cmd.input["facts"][1]["value"] = None
    chain.run()
    assert_four_calls(chain)
    for _, facts, kwargs in chain.calls:
        assert kwargs["unknown_facts"] == {"四诊.切诊.脉象": None}
        assert "四诊.切诊.脉象" not in facts
        assert "四诊.切诊.脉象" not in kwargs["negative_facts"]
        assert "四诊.切诊.脉象" not in kwargs["unobserved_declarations"]


def test_scope_and_previous_herbs_are_preserved_across_retry(chain):
    chain.run()
    assert_four_calls(chain)
    # 独立运行标识（ENG-OP-001）：同一命令内所有席位复用同一 invocation，
    # 但不得由 command_id 末位派生。
    invocation_ids = {kwargs["invocation_id"] for _, _, kwargs in chain.calls}
    assert len(invocation_ids) == 1
    invocation_id = invocation_ids.pop()
    assert re.fullmatch(r"inv-[0-9a-f]{12}", invocation_id), invocation_id
    assert invocation_id != "inv-" + "command-isolated"[-8:]
    for _, facts, kwargs in chain.calls:
        assert kwargs["scenario"] == "follow_up"
        assert kwargs["channel"] == "workbench"
        assert facts["历史就诊基准"]["last_herbs"] == chain.history["last_herbs"]
    for method in (chain.ledger.record_fact_asserted, chain.ledger.record_inference, chain.ledger.record_review):
        for call in method.call_args_list:
            assert call.kwargs["workflow_id"] == "workflow-test"
            assert call.kwargs["profile_id"] == "profile-test"
            assert call.kwargs["episode_id"] == "target-episode"
            assert call.kwargs["command_id"] == "command-isolated"
            assert call.kwargs["invocation_id"] == invocation_id
    chain.history_reader.assert_called_once_with("profile-test", "source-episode")


def test_null_report_from_frozen_binding_overrides_snapshot(chain):
    chain.frozen.execution_binding = None
    chain.run()
    assert_four_calls(chain)
    for _, facts, _ in chain.calls:
        assert facts["实际服药执行"] is None
        assert facts["执行报告绑定来源"] is None


def test_missing_frozen_snapshot_fails_before_gateway(chain):
    chain.frozen_reader.return_value = None
    with pytest.raises(ValueError, match="冻结副本不可用"):
        chain.run()
    assert chain.calls == []


def test_report_whitelist_preserves_null_times_and_excludes_identity(chain):
    chain.report.update(started_at=None, stopped_at=None, name="隐私姓名样本", phone="13900001234")
    expected = {k: v for k, v in chain.report.items() if k not in ("name", "phone")}
    chain.run()
    for _, facts, _ in chain.calls:
        assert facts["实际服药执行"] == expected
        assert "隐私姓名样本" not in repr(facts)
        assert "13900001234" not in repr(facts)


def test_no_verified_history_does_not_invent_previous_prescription(chain):
    chain.history_reader.return_value = {"has_history": False, "reference_status": "unavailable"}
    chain.run()
    for _, facts, _ in chain.calls:
        assert "历史就诊基准" not in facts


def test_frozen_binding_report_is_authoritative(chain):
    chain.cmd.input["confirmed_execution_report"]["actual_description"] = "客户端非权威文本"
    chain.run()
    for _, facts, _ in chain.calls:
        assert facts["实际服药执行"] == chain.report


@pytest.mark.parametrize("stage", ["preflight", "preflight-medication", "review-medication", "review"])
def test_existing_hard_stop_branches_remain_effective(chain, stage):
    if stage == "preflight":
        chain.gate.is_hard_stop = True
    elif stage == "preflight-medication":
        chain.cmd.facts = {"在服药": "隔离禁忌组合"}
        chain.knowledge.check_contraindications.return_value = [{"rule_id": "isolated-rule"}]
    elif stage == "review-medication":
        chain.knowledge.check_contraindications.return_value = [{"rule_id": "isolated-rule"}]
    else:
        def hard_review(facts, candidate, **kwargs):
            chain.calls.append(("review", deepcopy(facts), deepcopy(kwargs)))
            return {"decision": "hard_stop", "band": "red", "review_version": 1}
        chain.gateway.run_review = hard_review
    result = chain.run()
    assert result.data["stage"] == stage
    assert result.current_state == chain.domain.EncounterState.CLOSED
    assert len(chain.calls) == {"preflight": 0, "preflight-medication": 0, "review-medication": 1, "review": 2}[stage]
    chain.ledger.record_case_closed.assert_called_once()


def test_frozen_followup_review_failure_does_not_offer_unadmitted_retry(chain):
    chain.gateway.run_review = Mock(side_effect=chain.flow.ModelSeatFailure())
    result = chain.run()
    assert result.result == chain.domain.CommandStatus.MODEL_FAILED
    assert result.current_state == chain.domain.EncounterState.REVIEW_1
    assert result.data["review_status"] == "failed"
    assert result.data["retry_review"] is False
    assert chain.session.intake_review_retry is None
    assert chain.session.last_result == {"review_status": "failed"}
    chain.gateway.run_review.assert_called_once()
    chain.ledger.record_inference.assert_called_once()
    chain.ledger.record_review.assert_not_called()
    chain.ledger.record_case_closed.assert_not_called()


def test_candidate_snapshot_is_rejected_before_gateway(chain):
    chain.cmd.input["facts"][0]["status"] = "candidate"
    result = chain.run()
    assert result.result == chain.domain.CommandStatus.REJECTED
    assert chain.calls == []


def test_clarification_does_not_call_models(chain):
    chain.gate.requires_clarification = True
    chain.gate.clarification_prompt = {"options": ["reality"]}
    result = chain.run()
    assert result.data["requires_clarification"] is True
    assert chain.calls == []
