"""L1/L2: local snapshots and isolated archive/ledger contracts; no live-model claim."""
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_history_candidate_p1_unit import env as isolated_env


@pytest.fixture
def env(monkeypatch):
    # Preload real pure helpers before the fixture installs isolated package shells.
    from app.core import dose_display
    return isolated_env.__wrapped__(monkeypatch)


def test_snapshot_retry_and_publish(tmp_path, monkeypatch):
    from app import write_lock
    from app.core.analysis_runs import AnalysisRuns
    from app.storage.analysis_run_store import AnalysisRunStore
    monkeypatch.setattr(write_lock, 'lock_path', lambda: tmp_path / 'write.lock')
    store = AnalysisRunStore(root=tmp_path / 'runs')
    runs = AnalysisRuns(store)
    scope = dict(principal_id='owner', profile_id='p', episode_id='e', workflow_id='w')
    key = runs.create(**scope, command_id='c', kind='initial')
    event = runs.record_event(key, 'reasoning_ready', {'reasoning_duration_ms': 123},
                              reasoning={'reasoning_version': 1}, state='reasoning_visible')
    assert event['payload']['reasoning_duration_ms'] == 123
    runs.record_event(key, 'failed', {}, state='failed_review', failure={'retry': 'review'})
    (new_key, _), snap, replay = runs.admit_action(scope, key[2], 'retry-review',
        {'command_id': 'retry'}, lambda *args: None)
    assert not replay and snap['reasoning_duration_ms'] == 123
    assert snap['review_duration_ms'] is None
    event = runs.record_event(new_key, 'review_ready', {'review_duration_ms': 45}, state='reviewing')
    assert event['payload']['review_duration_ms'] == 45
    runs.begin_publish(new_key)
    snap = runs.complete_publish(new_key, {'final_pack': {}, 'confirm': {'generation_id': 'g'}})
    assert snap['timing']['reasoning_duration_ms'] == 123
    assert snap['timing']['review_duration_ms'] == 45
    assert snap['timing']['total_duration_ms'] >= 0
    assert snap['ready']['final_pack']['timing'] == snap['timing']
    restored = AnalysisRuns(AnalysisRunStore(root=tmp_path / 'runs')).get_snapshot(**scope)
    assert restored['timing'] == snap['timing']
    record = store.get(**scope)
    for field in ('reasoning_duration_ms', 'review_duration_ms', 'timing'):
        record['snapshot'].pop(field)
    store.write(record)
    assert runs.get_snapshot(**scope)['reasoning_duration_ms'] is None


@pytest.mark.parametrize('timed', [False, True])
def test_history_projection(env, timed):
    ref, _, _ = env.candidate()
    ri, vi = ref['reasoning_record_uri'], ref['review_record_uri']
    reasoning = json.loads(env.client.data[ri])
    reasoning['inference']['herbs'][0]['decoction_method'] = '后下'
    review = json.loads(env.client.data[vi])
    if timed:
        reasoning['reasoning_duration_ms'] = 100
        review['review_duration_ms'] = 20
    env.client.data[ri] = json.dumps(reasoning)
    env.client.data[vi] = json.dumps(review)
    env.archive(ref)
    entry = env.service.get_history_summary('p', 'e')['entries'][0]
    assert entry['prescription']['data']['herbs'][0]['decoction_method'] == '后下'
    if timed:
        expected = dict(reasoning_duration_ms=100, review_duration_ms=20, total_duration_ms=120)
        assert entry['timing'] == entry['prescription']['data']['timing'] == entry['full_inference']['timing'] == expected
    else:
        assert 'timing' not in entry and 'timing' not in entry['full_inference']


@pytest.mark.parametrize('timed', [False, True])
def test_ledger_optional_durations(monkeypatch, timed):
    from app.core.ledger_writer import LedgerWriter
    writer = LedgerWriter()
    writer.store = Mock()
    writer._append = Mock(return_value='event')
    scope = dict(workflow_id='w', profile_id='p', episode_id='e', command_id='c', invocation_id='i')
    for method, field, create in [('inference', 'reasoning_duration_ms', 'create_reasoning_record'),
                                  ('review', 'review_duration_ms', 'create_review_record')]:
        kwargs = {field: 0} if timed else {}
        result = getattr(writer, 'record_' + method)(round_no=1, **{method: {}}, **scope, **kwargs)
        record = getattr(writer.store, create).call_args.args[-1]
        payload = writer._append.call_args.kwargs['payload']
        if timed:
            assert record[field] == payload[field] == result[field] == 0
        else:
            assert field not in record and field not in payload


def test_generation_and_legacy_schemas():
    from app.agents.agent_runtime import HerbItem, GeneratedHerbItem, InitialReasoningCandidate
    assert HerbItem(name='甘草').processing is None
    for value in (None, '', '  '):
        with pytest.raises(ValueError):
            GeneratedHerbItem(name='甘草', processing=value)
    with pytest.raises(ValueError):
        GeneratedHerbItem(name='甘草')
    assert GeneratedHerbItem(name='甘草', processing='炙').processing == '炙'
    assert 'processing' in GeneratedHerbItem.model_json_schema()['required']
    assert 'GeneratedHerbItem' in InitialReasoningCandidate.model_json_schema()['$defs']


def test_inference_view_and_review_pointer():
    from app.core.analysis_runs import inference_view
    from app.core.decision_normalizer import normalize_review_verdict
    herb = {'name': '薄荷', 'processing': '生用', 'decoction_method': '后下'}
    assert inference_view({'herbs': [herb]}, 'first_visit')['herbs'][0] == herb
    result = normalize_review_verdict({'decision': 'retry', 'issues': [{'kind': 'missing_condition',
        'severity': 'correction', 'target': '/herbs/0/decoction_method',
        'description': '需补全后下', 'basis_refs': ['事实']}]})
    assert result['issues'][0]['target'] == '/herbs/0/decoction_method'


def test_prompt_bundle_integrity():
    from app.core.prompt_bundle import load_bundle
    from app.core.config_manager import PROJECT_ROOT
    assert load_bundle()
    reasoning_combined = (
        (PROJECT_ROOT / 'config/prompts/roles/reasoning_agent.md').read_text(encoding='utf-8')
        + "\n"
        + (PROJECT_ROOT / 'config/prompts/actions/reasoning.md').read_text(encoding='utf-8')
    )
    review_combined = (
        (PROJECT_ROOT / 'config/prompts/roles/review_agent.md').read_text(encoding='utf-8')
        + "\n"
        + (PROJECT_ROOT / 'config/prompts/actions/review.md').read_text(encoding='utf-8')
    )
    for combined in (reasoning_combined, review_combined):
        for term in ('processing', 'decoction_method', 'decoction_instructions', '加水量', '煎取水量', '分服次数'):
            assert term in combined
    assert '严禁跨字段复述' in reasoning_combined
    assert '必须留空 `null`' in reasoning_combined
