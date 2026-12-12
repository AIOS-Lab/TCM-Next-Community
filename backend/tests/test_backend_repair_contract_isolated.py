"""Repair regression tests with runtime/storage dependencies isolated."""
import ast
import asyncio
import importlib
import json
from pathlib import Path
import sys
import threading
from types import ModuleType, SimpleNamespace as NS
from unittest.mock import Mock, AsyncMock

import httpx
import pytest
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def env(monkeypatch):
    previous = {k: v for k, v in sys.modules.items() if k == 'app' or k.startswith('app.')}
    for k in previous:
        monkeypatch.delitem(sys.modules, k)
    def module(name, **attrs):
        m = ModuleType(name)
        m.__dict__.update(attrs)
        monkeypatch.setitem(sys.modules, name, m)
        return m
    for name in ['app', 'app.core', 'app.agents', 'app.agents._runtime']:
        module(name, __path__=[str(ROOT / name.replace('.', '/'))])
    config = NS(config=NS(agents=NS(max_retries=2, timeout_ms=60000)))
    module('app.core.config_manager', config_manager=config, ConfigValidationError=type('ConfigValidationError', (Exception,), {}))
    module('app.core.context_assembler', context_assembler=NS(), ContextAssemblerError=type('ContextAssemblerError', (Exception,), {}))
    module('app.core.workbench_observability', record_call=Mock())
    module('app.core.prompt_bundle', PromptBundleError=type('PromptBundleError', (Exception,), {}), load_bundle=Mock())
    yield NS(module=module, config=config)
    for k in list(sys.modules):
        if (k == 'app' or k.startswith('app.')) and k not in previous:
            sys.modules.pop(k, None)
    sys.modules.update(previous)


def test_empty_prescription_and_processing(env):
    s = importlib.import_module('app.agents._runtime.schemas_reasoning')
    candidate = s.InitialReasoningCandidate(
        reasoning_summary='证据不足', syndrome='', pathogenesis='', treatment_principle='',
        prescription_name='', differentiation_narrative='尚需补证')
    assert candidate.herbs == [] and candidate.suggested_doses == 0
    assert candidate.dose_rationale == candidate.decoction_instructions == ''
    assert s.ReasoningCandidate.model_validate(candidate.model_dump()).herbs == []
    for extra in ({}, {'processing': ''}, {'processing': '  '}, {'processing': None}):
        assert s.GeneratedHerbItem(name='甘草', **extra).processing == '生用'
    with pytest.raises(ValueError):
        s.InitialReasoningCandidate.model_validate({**candidate.model_dump(), 'suggested_doses': -1})


@pytest.mark.parametrize('recover', [False, True])
def test_malformed_retry_has_correction_and_one_retry(env, recover):
    adapter = importlib.import_module('app.agents.provider_adapter')
    class Answer(BaseModel):
        ok: bool
    calls = []
    def handler(request):
        calls.append(json.loads(request.content))
        content = '{"ok":true}' if recover and len(calls) == 2 else '{}'
        return httpx.Response(200, json={'choices': [{'message': {'content': content}}]})
    client = adapter.ProviderAdapter(transport=httpx.MockTransport(handler), override_cfg={
        'api_base': 'https://example.invalid', 'api_key': 'test', 'model_chat': 'test'})
    if recover:
        assert client.complete('system', 'user', response_model=Answer).data.ok
    else:
        with pytest.raises(adapter.LLMProviderError):
            client.complete('system', 'user', response_model=Answer)
    assert len(calls) == 2
    assert 'ok: missing' in calls[1]['messages'][1]['content']
    assert calls[0]['messages'][1]['content'] == 'user'


def supplement_service(env, monkeypatch):
    class Failure(Exception):
        pass
    env.module('app.core.agent_gateway', ModelSeatFailure=Failure)
    projection = NS(confirmed_fact_keys=[], model_layers={})
    env.module('app.core.intake_capture', CaptureValidationError=type('CaptureValidationError', (Exception,), {}),
               validate_capture=lambda *a: ([], []), build_capture_projection=lambda *a: projection)
    env.module('app.core.workbench_preflight', IntakeSourceError=type('IntakeSourceError', (Exception,), {}))
    m = importlib.import_module('app.core.intake_supplement')
    monkeypatch.setattr(m.registry, 'supplementable_keys', lambda: ['四诊.问诊.睡眠'], raising=False)
    return m


def test_surface_raw_optional_fields_and_timeout(env):
    m = importlib.import_module('app.core.follow_up_surface_agent')
    raw = m.FollowUpSurfaceRawOutput(text='继续核对', questions=None)
    assert raw.questions == raw.time_proposals == raw.candidate_changes == []
    bundle = NS(route=lambda *a: NS(template_keys=[], schema_id='test'), resolve_texts=lambda *a: [])
    m.load_bundle = lambda: bundle
    client = NS(timeout_ms=10000, complete=Mock(return_value=NS(data=raw)))
    assert m.run_follow_up_surface_agent({}, invocation_id='test', client=client)['text'] == '继续核对'
    assert client.complete.call_args.kwargs['timeout'] == 60


def scope_class():
    tree = ast.parse((ROOT / 'app/core/_workflow/scope.py').read_text(encoding='utf-8'))
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'ScopeMixin')
    # Only admission is needed here; use production method body with isolated dependencies.
    method = next(n for n in cls.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'handle_command')
    return ast.Module(body=[ast.ClassDef(name='ScopeMixin', bases=[], keywords=[], body=[method], decorator_list=[])], type_ignores=[])


@pytest.mark.parametrize('state,head_state,busy,sealed,expected', [
    ('REASONING_1', 'failed_reasoning', False, False, 'executed'),
    ('REVIEW_1', 'failed_review', False, False, 'executed'),
    ('REASONING_1', 'reasoning', False, False, 'conflict'),
    ('REASONING_1', 'failed_reasoning', True, False, 'workflow_busy'),
    ('REASONING_1', 'failed_reasoning', False, True, 'ENCOUNTER_ALREADY_SEALED'),
    ('ARCHIVED', 'failed_review', False, False, 'conflict'),
])
def test_failed_draft_restart_admission(env, state, head_state, busy, sealed, expected):
    domain = importlib.import_module('app.domain')
    env.module('app.core.analysis_runs', analysis_runs=NS(store=NS(get=Mock(return_value={
        'snapshot': {'state': head_state}, 'command_id': 'old'}))))
    env.module('app.core.security', get_current_principal_id=lambda: 'operator')
    ns = {**vars(domain), 'Optional': __import__('typing').Optional,
          'check_round_sealed': lambda *a, **kw: sealed, 'ledger_writer': NS(store=None),
          'ConfirmStageError': type('ConfirmStageError', (Exception,), {}),
          '_wf': lambda name, fallback: fallback}
    exec(compile(ast.fix_missing_locations(scope_class()), '<production scope>', 'exec'), ns)
    obj = ns['ScopeMixin']()
    sm = domain.EncounterStateMachine(getattr(domain.EncounterState, state))
    session = NS(state_machine=sm, intake_command_running=busy, profile_id='p', episode_id='e',
                 intake_review_retry=None, last_result={'old': True})
    obj.get_or_create_session = lambda *a: session
    obj.check_scope = lambda *a, **kw: None
    obj._stage_conflict = lambda cmd, code, msg: code
    obj._conflict = lambda *a: 'conflict'
    obj._replay = lambda *a: None
    obj._bind_scope = lambda *a: None
    obj._execute_intake_command = AsyncMock(return_value='executed')
    cmd = domain.CommandRequest(command_id='new', workflow_id='w', profile_id='p', episode_id='e',
                                expected_state=domain.EncounterState.DRAFT, expected_version=1,
                                encounter_type='first_visit', chief_complaint='test')
    assert asyncio.run(obj.handle_command(cmd)) == expected
    if expected == 'executed':
        assert sm.current_state == domain.EncounterState.DRAFT and sm.version == 2
        assert not session.intake_command_running and session.last_result is None
