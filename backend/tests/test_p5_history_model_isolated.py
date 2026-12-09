"""P5 候选合同：真实 intake 编排与模型替身；历史读取边界为隔离替身。"""
from copy import deepcopy

import pytest

from test_followup_model_payload_isolated import chain, assert_four_calls


def reference(status='verified'):
    value = {
        'schema_version': 'follow_up_reference.v1', 'profile_id': 'profile-test',
        'source_episode_id': 'source-episode', 'status': status, 'reason': None,
        'workflow_id': 'old-workflow', 'confirmation_event_id': 'confirm-old',
        'closure_event_id': 'close-old', 'accepted_candidate_ref': {
            'generation_id': 'gen-old', 'run_id': 'run-old',
            'reasoning_record_uri': 'viking://test/reasoning/run-old',
            'review_record_uri': 'viking://test/review/review-old',
            'reasoning_round': 1, 'review_version': 1,
        },
        'syndrome': '合成证候', 'prescription_name': '合成历史方',
        'herbs': [{'name': '合成药', 'dose_gram': None, 'role': None}],
        'confirmed_doses': None, 'review': {'band': 'amber', 'decision': 'pass', 'raw_decision': None},
        'archived_with_risk': True, 'risk_summary_version': None, 'risk_ack': None, 'risk_ack_text': None,
    }
    if status != 'verified':
        value.update(reason='unproven_link' if status == 'unavailable' else None,
                     workflow_id=None, confirmation_event_id=None, closure_event_id=None,
                     accepted_candidate_ref=None, syndrome=None, prescription_name=None,
                     herbs=[], confirmed_doses=None, review={'band': None, 'decision': None, 'raw_decision': None},
                     archived_with_risk=None)
    return value


@pytest.mark.parametrize('status', ['verified', 'unavailable', 'unarchived', 'no_source'])
def test_reference_reaches_every_reasoning_and_review_call_without_fabrication(chain, status):
    expected = reference(status)
    if status == 'no_source':
        chain.session.source_episode_id = None
        expected['source_episode_id'] = None
    chain.history_reader.return_value = deepcopy(expected)
    chain.run()
    assert_four_calls(chain)
    chain.history_reader.assert_called_once_with('profile-test', None if status == 'no_source' else 'source-episode')
    for _, facts, _ in chain.calls:
        assert facts['历史就诊基准'] == expected


def test_missing_syndrome_and_risk_are_not_filled_in_model_calls(chain):
    expected = reference()
    expected['syndrome'] = None
    expected['archived_with_risk'] = None
    expected['review']['band'] = None
    chain.history_reader.return_value = deepcopy(expected)
    chain.run()
    assert_four_calls(chain)
    for _, facts, _ in chain.calls:
        assert facts['历史就诊基准'] == expected


def test_history_dependency_failure_never_calls_model(chain):
    chain.history_reader.side_effect = RuntimeError('合成历史读取故障')
    with pytest.raises(RuntimeError, match='合成历史读取故障'):
        chain.run()
    assert chain.calls == []
