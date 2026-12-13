"""M3 real SQLite/HTTP admission and deterministic provider failure tests."""
import threading
import uuid
from unittest.mock import patch

import httpx
import pytest
from pydantic import BaseModel

from tests.test_m1_sqlite_storage import M1FastAPIEndpointsTests
from app.storage import SQLiteOperatorProfileStore, get_default_db
from app.core.profile_deletion_service import ProfileDeletionService
from app.core._profile_deletion.outcome import CONFIRM_SUFFIX
from app.agents.provider_adapter import ProviderAdapter
from app.agents.llm_client import LLMProviderError
from app.agents.resilience import AgentCancelledError
from app.core.agent_gateway import AgentGateway
from app.core.config_manager import config_manager


class TestQuota(M1FastAPIEndpointsTests):
    def test_quota_replay_validation_and_delete(self):
        def payload():
            return {"command_id": str(uuid.uuid4()), "expected_version": 0,
                    "profile": {"name": "家庭成员", "gender": "unknown"}}
        requests = [payload() for _ in range(8)]
        profiles = []
        for request in requests:
            response = self.http.post('/api/v1/profiles', json=request)
            assert response.status_code == 201, response.text
            profiles.append(response.json()['profile'])
        denied = self.http.post('/api/v1/profiles', json=payload())
        assert denied.status_code == 409
        assert denied.json() == {
            'code': 'PROFILE_QUOTA_EXCEEDED', 'limit': 8, 'current': 8,
            'message': '已达到社区版个人/家庭档案上限（8 份）。您可安全删除不再需要的旧档案以释放名额，或了解面向机构/诊所的无上限商业版。'}
        replay = self.http.post('/api/v1/profiles', json=requests[0])
        assert replay.status_code == 201
        assert replay.headers['Idempotent-Replay'] == 'true'
        assert self.http.post('/api/v1/profiles', json={}).status_code == 422
        store = SQLiteOperatorProfileStore(get_default_db())
        svc = ProfileDeletionService(client=store.client, uri=store.uri, db=get_default_db())
        profile = profiles[0]
        with patch('app.core.profile_deletion_service.get_current_principal_id', return_value='operator-test'):
            preview = svc.preview(profile['profile_id'], 1)
            assert preview.result == 'preview'
            deleted = svc.delete_profile({
                'profile_id': profile['profile_id'], 'command_id': str(uuid.uuid4()),
                'expected_version': 1, 'preview_id': preview.body['preview_id'],
                'inventory_digest': preview.body['inventory_digest'],
                'confirmation': profile['name'] + CONFIRM_SUFFIX})
            assert deleted.result == 'deleted'
        assert store.count_active_profiles() == 7
        assert self.http.post('/api/v1/profiles', json=payload()).status_code == 201
        assert store.count_active_profiles() == 8


class Answer(BaseModel):
    ok: bool


def adapter(handler):
    return ProviderAdapter(transport=httpx.MockTransport(handler), override_cfg={
        'api_base': 'https://provider.invalid', 'api_key': 'test', 'model_chat': 'test'})


@pytest.mark.parametrize('failure', ['timeout', 'network', 'parse', 'auth'])
def test_bounded_retries(failure):
    calls = []
    def handler(request):
        calls.append(request)
        if failure == 'timeout':
            raise httpx.ReadTimeout('test', request=request)
        if failure == 'network':
            raise httpx.ConnectError('test', request=request)
        return httpx.Response(401 if failure == 'auth' else 200, json={})
    client = adapter(handler)
    with patch.object(config_manager.config.agents, 'max_retries', 200):
        assert client.max_retries == 2
        with pytest.raises(LLMProviderError):
            client.complete('system', 'user', response_model=Answer)
    expected_attempts = {'timeout': 3, 'network': 3, 'parse': 2, 'auth': 1}
    assert len(calls) == expected_attempts[failure]
    assert calls[0].extensions['timeout']['read'] == 60.0


def test_cancel_stops_retry_and_subsequent_seats():
    event = threading.Event()
    calls = []
    def handler(request):
        calls.append(request)
        event.set()
        raise httpx.ReadTimeout('test', request=request)
    client = adapter(handler)
    with pytest.raises(AgentCancelledError):
        client.complete('system', 'user', response_model=Answer, cancel_event=event)
    assert len(calls) == 1
    gateway = AgentGateway(mode='provider', client=client, cancel_event=event)
    with patch.object(gateway, '_require_model_runtime') as runtime:
        for seat in (gateway.SEAT_UI, gateway.SEAT_REASONING, gateway.SEAT_REVIEW):
            with pytest.raises(AgentCancelledError):
                gateway.seat_client(seat)
        runtime.assert_not_called()
    callback_gateway = AgentGateway(is_cancelled=lambda: True)
    with pytest.raises(AgentCancelledError):
        callback_gateway.run_ui({})
