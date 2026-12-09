from .output_boundary import (ConsultError, ConsultOutcome, RESULT_IDEMPOTENT_REPLAY, RESULT_STATE_CONFLICT, RESULT_DISCUSSED, RESULT_VALIDATION_FAILED, RESULT_EMERGENCY_STOP, RESULT_REQUIRES_CLARIFICATION, sanitize_payload_prescription_content, assert_no_prescription_fields)
from typing import Any, Dict
from app.core.agent_gateway import ModelSeatFailure
from app.core.context_assembler import ContextAssemblerError
from app.core.preflight import CONTEXT_REALITY, preflight_gate
from app.domain.enums import ChannelType
from app.storage.analysis_run_store import now_ms
from app.storage.openviking_client import OpenVikingError
from app.storage.openviking_uri import validate_id
from app.write_lock import serialized_write


class RoundDiscussionMixin:
    @serialized_write
    def _round_replay(self, target, payload):
        with self.round_store.guard():
            scope = self.round_scope_reader(target)
            if scope is None:
                return None
            receipt = self.round_store.find_command(scope, payload['command_id'])
            if receipt is None:
                return None
            run_id, generation, item = receipt
            if ((run_id, generation) != (target['run_id'], target['generation'])
                    or any(item[k] != payload[k] for k in ('message', 'reasoning_version', 'review_version'))):
                return ConsultOutcome('command_conflict', {}, 409)
            return self._round_outcome(RESULT_IDEMPOTENT_REPLAY, target, item)

    @staticmethod
    def _round_outcome(result, target, item):
        return ConsultOutcome(result, {
            **{k: item[k] for k in ('reply', 'references')},
            **{k: target[k] for k in ('workflow_id', 'run_id', 'generation', 'reasoning_version', 'review_version')},
        })

    @serialized_write
    def _save_round_reply(self, target, snapshot, payload, public):
        with self.round_store.guard():
            if self.round_snapshot_reader(target) != snapshot:
                return ConsultOutcome(RESULT_STATE_CONFLICT, {'message': '本轮研析资料已变更'}, 409)
            replay = self._round_replay(target, payload)
            if replay is not None:
                return replay
            scope = {k: snapshot[k] for k in ('principal_id', 'profile_id', 'episode_id', 'workflow_id', 'run_id', 'generation')}
            item = dict(reply=public['reply'], references=public['references'],
                        command_id=payload['command_id'], message=payload['message'],
                        reasoning_version=target['reasoning_version'], review_version=target['review_version'],
                        created_at_ms=now_ms())
            return self._round_outcome(RESULT_DISCUSSED, target, self.round_store.append(scope, item))

    def _discuss_round_readonly(self, payload: Dict[str, Any]) -> ConsultOutcome:
        strings = ('command_id', 'workflow_id', 'profile_id', 'episode_id', 'run_id', 'message')
        versions = ('generation', 'reasoning_version', 'review_version')
        if (set(payload) != {'mode', *strings, *versions}
                or any(not isinstance(payload[k], str) or not payload[k].strip() for k in strings)
                or any(type(payload[k]) is not int or payload[k] < 1 for k in versions)):
            return ConsultOutcome(RESULT_VALIDATION_FAILED, {'message': '请核对本轮讨论信息'}, 422)
        scope = {k: payload[k] for k in ('workflow_id', 'profile_id', 'episode_id', 'run_id', *versions)}
        unavailable = ConsultOutcome('recovery_verification_required', {'message': '本轮研析资料暂待核验'}, 503)
        try:
            for field in strings[:-1]:
                validate_id(payload[field])
        except ValueError:
            return ConsultOutcome(RESULT_VALIDATION_FAILED, {'message': '请核对本轮讨论信息'}, 422)
        if self.round_snapshot_reader is None or self.round_scope_reader is None:
            return unavailable
        try:
            replay = self._round_replay(scope, payload)
            if replay is not None:
                return replay
            snapshot = self.round_snapshot_reader(scope)
        except (OpenVikingError, ValueError, OSError):
            return unavailable
        if snapshot is None:
            return unavailable
        if not all(snapshot.get(k) == v for k, v in scope.items()):
            return ConsultOutcome(RESULT_STATE_CONFLICT, {'message': '本轮研析资料已变更'}, 409)
        facts, inference, review, evidence = (snapshot.get(k) for k in ('facts', 'inference', 'review', 'evidence'))
        if (not all(isinstance(part, dict) and part for part in (facts, inference, review, evidence))
                or not {'observed', 'denied', 'unknown', 'unobserved'} <= facts.keys()
                or not review.get('decision') or type(snapshot.get('retry_requested')) is not bool
                or not {'status', 'source_status', 'items'} <= evidence.keys()
                or snapshot.get('scenario') not in ('first_visit', 'follow_up')
                or snapshot.get('operation_snapshot') is None):
            return unavailable
        if review['decision'] in ('hard_stop', 'blocked') or review.get('review_action') == 'hard_stop':
            return ConsultOutcome(RESULT_STATE_CONFLICT, {'message': '本轮建议不能讨论，请查看风险提示'}, 409)
        gate = preflight_gate.evaluate(chief_complaint=payload['message'], facts=facts['observed'],
                                       context_hint=CONTEXT_REALITY)
        if gate.is_hard_stop or gate.requires_clarification:
            result = RESULT_EMERGENCY_STOP if gate.is_hard_stop else RESULT_REQUIRES_CLARIFICATION
            return ConsultOutcome(result, {'message': gate.message, 'model_called': False})
        key = (snapshot.get('principal_id'), scope['profile_id'], scope['episode_id'],
               scope['workflow_id'], payload['command_id'])
        with self._round_lock:
            if key in self._round_inflight:
                result = 'workflow_busy' if self._round_inflight[key] == payload else 'command_conflict'
                return ConsultOutcome(result, {}, 409)
            self._round_inflight[key] = dict(payload)
        try:
            replay = self._round_replay(scope, payload)
            if replay is not None:
                return replay
            if self.round_snapshot_reader(scope) != snapshot:
                return ConsultOutcome(RESULT_STATE_CONFLICT, {'message': '本轮研析资料已变更'}, 409)
            data = self.gateway.run_consult(
                facts, inference, payload['message'], channel=ChannelType.WORKBENCH.value,
                scenario=snapshot['scenario'], operation_snapshot=snapshot['operation_snapshot'],
                evidence=evidence, round_review={'review': review, 'retry_requested': snapshot['retry_requested']},
            )
            public = {'reply': data['reply'], 'references': data.get('references') or []}
            sanitize_payload_prescription_content(public)
            assert_no_prescription_fields(public)
            return self._save_round_reply(scope, snapshot, payload, public)
        except (ContextAssemblerError, ModelSeatFailure, ConsultError, OpenVikingError, ValueError, OSError):
            return unavailable
        finally:
            with self._round_lock:
                del self._round_inflight[key]
