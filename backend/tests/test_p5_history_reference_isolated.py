"""P5 候选合同红测：生产历史解析器与引擎，内存 client，禁止真实存储。"""
import ast
import json
from pathlib import Path

import pytest
from fastapi import FastAPI, APIRouter
from fastapi.testclient import TestClient
from starlette.concurrency import run_in_threadpool

from test_history_candidate_p1_unit import env, Error


def archived(env, *, syndrome='合成证候', band='amber', risk=True):
    ref, _, _ = env.candidate()
    reason_uri = ref['reasoning_record_uri']
    record = json.loads(env.client.data[reason_uri])
    if syndrome is not None:
        record['inference']['syndrome'] = syndrome
    env.client.data[reason_uri] = json.dumps(record)
    event_uri = env.client.children[0]
    event = json.loads(env.client.data[event_uri])
    if syndrome is not None:
        event['payload']['syndrome'] = syndrome
    env.client.data[event_uri] = json.dumps(event)
    review_uri = ref['review_record_uri']
    review = json.loads(env.client.data[review_uri])
    review['review']['band'] = band
    env.client.data[review_uri] = json.dumps(review)
    event_uri = env.client.children[1]
    event = json.loads(env.client.data[event_uri])
    event['payload']['band'] = band
    env.client.data[event_uri] = json.dumps(event)
    env.archive(ref)
    event_uri = env.client.children[-1]
    event = json.loads(env.client.data[event_uri])
    event['payload']['final_state'] = 'ARCHIVED_WITH_RISK' if risk is True else 'ARCHIVED'
    if risk is not None:
        event['payload']['archived_with_risk'] = risk
    env.client.data[event_uri] = json.dumps(event)
    return ref


@pytest.mark.parametrize('band,risk', [('amber', True), ('red', False), ('green', True), (None, None)])
def test_verified_reference_keeps_independent_risk_band_and_syndrome(env, band, risk):
    ref = archived(env, band=band, risk=risk)
    summary = env.service.get_history_summary('p', 'e')
    assert summary['entries'][0]['prescription']['status'] == 'verified'
    engine = env.follow.FollowUpEngine(env.store, env.service)
    result = engine.get_last_visit_context('p', 'e')
    assert result['schema_version'] == 'follow_up_reference.v2'
    assert result['status'] == 'verified'
    assert result['syndrome'] == '合成证候'
    assert result['review']['band'] == band
    assert result['archived_with_risk'] is risk
    assert result['accepted_candidate_ref'] == ref


def test_missing_syndrome_stays_unknown(env):
    archived(env, syndrome=None)
    result = env.follow.FollowUpEngine(env.store, env.service).get_last_visit_context('p', 'e')
    assert result['syndrome'] is None


def test_latest_unproven_does_not_fall_back_to_older_verified(env):
    archived(env)
    env.event(env.enums.EventType.OPERATOR_CONFIRMED, 'latest-confirm',
              {'detail': {'accepted_candidate_ref': None}}, time=5)
    env.event(env.enums.EventType.CASE_CLOSED, 'latest-close', {'final_state': 'ARCHIVED'}, time=6)
    # 独立 workflow 是历史归档的最小区分。
    for target in env.client.children[-2:]:
        event = json.loads(env.client.data[target])
        event['workflow_id'] = 'w-latest'
        env.client.data[target] = json.dumps(event)
    summary = env.service.get_history_summary('p', 'e')
    assert summary['entries'][0]['prescription']['status'] == 'unavailable'
    assert summary['entries'][1]['prescription']['status'] == 'verified'
    result = env.follow.FollowUpEngine(env.store, env.service).get_last_visit_context('p', 'e')
    assert result['status'] == 'unavailable'
    assert result['reason'] == 'unproven_link'
    assert result['prescription_name'] is None
    assert result['herbs'] == []


@pytest.mark.parametrize('field', ['negative_facts', 'unknown_facts', 'unobserved_declarations', 'candidate'])
def test_later_non_observed_state_clears_historical_positive(env, field):
    archived(env)
    env.event(env.enums.EventType.FACT_ASSERTED, 'fact-a', {'facts': {'症状': '阳性'}}, time=1)
    payload = {'fact_statuses': {'症状': 'candidate'}} if field == 'candidate' else {field: ['症状'] if field == 'unobserved_declarations' else {'症状': '否定'}}
    env.event(env.enums.EventType.FACT_ASSERTED, 'fact-b', payload, time=2)
    result = env.follow.FollowUpEngine(env.store, env.service).get_last_visit_context('p', 'e')
    assert '症状' not in result['historical_facts']


def test_public_summary_does_not_expose_internal_review_or_risk_text(env):
    ref = archived(env)
    uri = ref['review_record_uri']
    record = json.loads(env.client.data[uri])
    record['review']['raw_decision'] = '未经摘要验证'
    env.client.data[uri] = json.dumps(record)
    confirm_uri = env.client.children[-2]
    confirm = json.loads(env.client.data[confirm_uri])
    confirm['payload']['detail']['risk_ack_text'] = '合成敏感信息'
    env.client.data[confirm_uri] = json.dumps(confirm)
    data = env.service.get_history_summary('p', 'e')['entries'][0]['prescription']['data']
    assert set(data) == {'prescription_name', 'herbs', 'confirmed_doses', 'review_band', 'accepted_candidate_ref'}
    result = env.follow.FollowUpEngine(env.store, env.service).get_last_visit_context('p', 'e')
    assert result['review']['raw_decision'] is None
    assert result['risk_ack_text'] is None


def test_actual_history_route_does_not_serialize_internal_fields(env, monkeypatch):
    ref = archived(env)
    review = json.loads(env.client.data[ref['review_record_uri']])
    review['review']['raw_decision'] = '合成未验证审核原文'
    env.client.data[ref['review_record_uri']] = json.dumps(review)
    confirm_uri = env.client.children[-2]
    confirm = json.loads(env.client.data[confirm_uri])
    confirm['payload']['detail']['risk_ack_text'] = '合成隐私确认原文'
    env.client.data[confirm_uri] = json.dumps(confirm)
    env.history.episode_history_service = env.service
    import sys
    import types
    from fastapi.responses import JSONResponse
    feedback = types.ModuleType('app.core.feedback_session_manager')
    feedback.feedback_session_manager = types.SimpleNamespace(_store=lambda: None)
    monkeypatch.setitem(sys.modules, feedback.__name__, feedback)
    monkeypatch.setattr(env.follow, 'round_history_projection', lambda _p, _e, summary, _ps, _ss: summary)
    tree = ast.parse((Path(__file__).resolve().parents[1] / 'app/api/routers/profiles.py').read_text(encoding='utf-8-sig'))
    node = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'get_episode_history_summary')
    router = APIRouter()
    namespace = {'router': router, 'run_in_threadpool': run_in_threadpool,
                 'ResourceNotFound': Error, 'OpenVikingError': Error,
                 'operator_profile_store': object(),
                 '_feedback_error': lambda status, code, message: JSONResponse(
                     status_code=status, content={'code': code, 'message': message})}
    exec(compile(ast.Module(body=[node], type_ignores=[]), 'endpoints.py', 'exec'), namespace)
    app = FastAPI()
    app.include_router(router)
    response = TestClient(app).get('/profiles/p/episodes/e/history-summary')
    assert response.status_code == 200
    body = response.json()
    data = body['entries'][0]['prescription']['data']
    assert data['prescription_name'] == 'a'
    assert set(data) == {'prescription_name', 'herbs', 'confirmed_doses', 'review_band', 'accepted_candidate_ref'}
    assert '合成隐私确认原文' not in response.text
    assert '合成未验证审核原文' not in response.text


def test_dependency_failure_never_becomes_unarchived(env):
    env.client.failure = Error('合成读取错误')
    with pytest.raises(Error):
        env.follow.FollowUpEngine(env.store, env.service).get_last_visit_context('p', 'e')
