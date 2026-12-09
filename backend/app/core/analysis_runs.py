from threading import Lock

from app.storage.analysis_run_store import AnalysisRunStore, now_ms
from app.write_lock import serialized_write


RunKey = tuple[str, str, str, int, str]


class CancelRegistry:
    """Process-local execution leases; not the persistent cancellation authority."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._owners: dict[tuple[str, str], RunKey] = {}

    def claim(self, key: RunKey) -> bool:
        with self._lock:
            scope = key[:2]
            if scope in self._owners:
                return False
            self._owners[scope] = key
            return True

    def is_current(self, key: RunKey) -> bool:
        with self._lock:
            return self._owners.get(key[:2]) == key

    def release_if_owner(self, key: RunKey) -> bool:
        with self._lock:
            scope = key[:2]
            if self._owners.get(scope) != key:
                return False
            del self._owners[scope]
            return True

    def signal(self, key: RunKey) -> bool:
        return self.release_if_owner(key)



class AnalysisRuns:
    def __init__(self, store):
        from uuid import uuid4
        self.store = store
        self.registry = CancelRegistry()
        self.epoch = str(uuid4())
        self.scopes = {}
        self.discussion_artifacts = {}
        self.execution_artifacts = {}
        self.tasks = set()

    @serialized_write
    def create(self, *, principal_id, profile_id, episode_id, workflow_id, command_id, kind,
               metadata=None, previous_effective_ref=None, reuse_generation=False, inherited=None):
        from uuid import uuid4

        scope = dict(principal_id=principal_id, profile_id=profile_id, episode_id=episode_id, workflow_id=workflow_id)
        head = self.store.get(**scope)
        if self.store.get(**scope, command_id=command_id) is not None:
            raise ValueError('command_conflict')
        if head and head['snapshot']['state'] in ACTIVE_STATES:
            raise ValueError('workflow_busy')
        meta = metadata or {}
        if (previous_effective_ref is None and head and meta.get('input_digest')
                and head.get('input_digest') == meta['input_digest']
                and head.get('fact_revision') == meta.get('fact_revision')):
            previous_effective_ref = head.get('previous_effective_ref')
            if head['snapshot']['state'] == 'ready':
                ready = head['snapshot']['ready']
                if ready:
                    previous_effective_ref = dict(run_id=head['run_id'], generation=head['generation'],
                                                  generation_id=ready['confirm']['generation_id'])
        run_id = str(uuid4())
        generation = head['generation'] + (0 if reuse_generation else 1) if head else 1
        control_version = head['control_version'] + 1 if head else 1
        start_state = {'review_retry': 'reviewing', 'reasoning_retry': 'reasoning',
                       'directed_retry': 'reasoning'}.get(kind, 'preflight')
        start_stage = 'review' if start_state == 'reviewing' else start_state
        key = (principal_id, workflow_id, run_id, generation, self.epoch)
        if not self.registry.claim(key):
            raise ValueError('workflow_busy')
        ts = now_ms()
        snapshot = dict(workflow_id=workflow_id, run_id=run_id, generation=generation, command_id=command_id,
                        seq=0, state='preflight', stage='preflight', started_at_ms=ts, stage_started_at_ms=ts,
                        updated_at_ms=ts, server_now_ms=ts, evidence=None, reasoning=None, review=None,
                        reasoning_duration_ms=None, review_duration_ms=None, timing=None,
                         retry_request=None, ready=None, restore=None, cancelled=None, failure=None, retry_resolution=None)
        record = dict(meta, **scope, schema_version='analysis_run.v1', run_id=run_id, command_id=command_id,
                      generation=generation, previous_effective_ref=previous_effective_ref,
                      owner_epoch=self.epoch, snapshot=snapshot, events=[], control_version=generation)
        record['control_version'] = control_version
        snapshot.update(state=start_state, stage=start_stage, **(inherited or {}))
        try:
            self._append(record, 'run_started', dict(kind=kind, state=start_state, started_at_ms=ts,
                         stage_started_at_ms=ts, parent_run_id=head['run_id'] if head else None))
        except Exception:
            self.registry.release_if_owner(key)
            raise
        self.scopes[key] = scope
        return key

    def _append(self, record, event, payload, *, state=None, stage=None, **updates):
        snap = record['snapshot']
        if event in ('reasoning_ready', 'review_ready'):
            field = 'reasoning_duration_ms' if event == 'reasoning_ready' else 'review_duration_ms'
            duration = updates.get(field, payload.get(field, snap.get(field)))
            updates[field] = duration
            payload = {**payload, field: duration}
        ts = now_ms()
        if stage is not None and stage != snap['stage']:
            snap.update(stage=stage, stage_started_at_ms=ts)
        if state is not None:
            snap['state'] = state
        snap.update(updates, seq=snap['seq'] + 1, updated_at_ms=ts, server_now_ms=ts)
        envelope = {name: snap[name] for name in ('workflow_id', 'run_id', 'generation', 'command_id', 'seq')}
        envelope.update(schema='workbench.analysis.v1', event=event, at_ms=ts, payload=payload)
        record['events'].append(envelope)
        record.update({name: snap[name] for name in ('state', 'seq', 'started_at_ms', 'stage_started_at_ms', 'updated_at_ms')})
        self.store.write(record)
        return envelope

    def _current(self, key):
        scope = self.scopes.get(key)
        if scope is None or not self.registry.is_current(key):
            return None
        head = self.store.get(**scope)
        if head and (head['run_id'], head['generation'], head['owner_epoch']) == key[2:] and head['state'] in ACTIVE_STATES:
            return head
        return None

    @serialized_write
    def is_current(self, key):
        return self._current(key) is not None

    @serialized_write
    def commit_if_current(self, key, mutation):
        if self._current(key) is None:
            return False, None
        return True, mutation()

    @serialized_write
    def record_event(self, key, event, payload, *, state=None, stage=None, **updates):
        record = self._current(key)
        if record is None:
            return None
        envelope = self._append(record, event, payload, state=state, stage=stage, **updates)
        if record['state'] not in ACTIVE_STATES:
            self.registry.release_if_owner(key)
        return envelope

    @serialized_write
    def begin_publish(self, key):
        record = self._current(key)
        if record is None or record['state'] != 'reviewing':
            raise ValueError('stale_target')
        record.update(state='publishing', stage_started_at_ms=now_ms())
        record['snapshot'].update(state='publishing', stage='publish', stage_started_at_ms=record['stage_started_at_ms'])
        self.store.write(record)

    @serialized_write
    def complete_publish(self, key, ready, *, broadcast=None):
        record = self._current(key)
        if record is None or record['state'] != 'publishing':
            raise ValueError('stale_target')
        snap = record['snapshot']
        timing = dict(reasoning_duration_ms=snap.get('reasoning_duration_ms'),
                      review_duration_ms=snap.get('review_duration_ms'),
                      total_duration_ms=max(0, now_ms() - snap['started_at_ms']))
        ready = {**ready, 'timing': timing}
        if isinstance(ready.get('final_pack'), dict):
            ready['final_pack']['timing'] = timing
        event = self._append(record, 'analysis_ready', ready, state='ready', ready=ready, timing=timing)
        self.registry.release_if_owner(key)
        if broadcast is not None:
            broadcast('analysis_ready', event)
        return record['snapshot']

    @serialized_write
    def admit_action(self, scope, run_id, action, payload, validate):
        parent = self.store.get(**scope, run_id=run_id)
        if not parent:
            raise ValueError('run_not_found')
        command_id = payload['command_id']
        signature = dict(action=action, run_id=run_id, payload=payload)
        for row in self.store.records(**scope):
            receipt = (row.get('action_receipts') or {}).get(command_id)
            if receipt:
                if receipt['signature'] != signature:
                    raise ValueError('command_conflict')
                if payload.get('choice') == 'keep_current':
                    if row['state'] != 'ready':
                        raise ValueError('recovery_verification_required')
                    return None, row['snapshot'], True
                return None, receipt['run'], True
            if row['command_id'] == command_id or (row.get('cancel_receipt') or {}).get('command_id') == command_id:
                raise ValueError('command_conflict')
        snap = parent['snapshot']
        if action == 'review-decision' and snap.get('retry_resolution') in {'kept', 'regenerate'}:
            raise ValueError('resolution_already_recorded')
        if (payload.get('generation', snap['generation']) != snap['generation']
                or payload.get('expected_seq', snap['seq']) != snap['seq']):
            raise ValueError('stale_target')
        if self.store.get(**scope)['run_id'] != run_id:
            raise ValueError('stale_target')
        expected = {'retry-reasoning': 'failed_reasoning', 'retry-review': 'failed_review', 'review-decision': 'retry_pending'}[action]
        if snap['state'] != expected or (action.startswith('retry-') and (snap.get('failure') or {}).get('retry') != action[6:]):
            raise ValueError('retry_not_allowed')
        reasoning = (snap.get('reasoning') or {}).get('reasoning_version')
        request = snap.get('retry_request') or {}
        if ('reasoning_version' in payload and payload['reasoning_version'] != reasoning
                or 'review_version' in payload and payload['review_version'] != request.get('review_version')):
            raise ValueError('stale_target')
        choice = payload.get('choice')
        if choice == 'regenerate' and not request.get('retry_available'):
            raise ValueError('retry_not_allowed')
        old = (scope['principal_id'], scope['workflow_id'], run_id, parent['generation'], parent['owner_epoch'])
        artifact = self.execution_artifacts.get(old)
        validate(artifact, action)
        if choice == 'keep_current':
            key = old
            if not self._current(key):
                raise ValueError('recovery_verification_required')
            snap.update(state='reviewing', retry_resolution='kept')
            parent['state'] = 'reviewing'
            snapshot = snap
            receipt_record = parent
        else:
            if choice == 'regenerate':
                snap.update(state='superseded', retry_resolution='regenerate')
                parent['state'] = 'superseded'
                self.store.write(parent)
                self.registry.release_if_owner(old)
            kind = {'retry-reasoning': 'reasoning_retry', 'retry-review': 'review_retry', 'review-decision': 'directed_retry'}[action]
            metadata = {name: parent[name] for name in ('original_command_id', 'invocation_id', 'operation_id',
                        'config_snapshot_ref', 'input_snapshot_id', 'input_digest', 'feedback_admission_ref',
                        'round_index', 'fact_revision') if name in parent}
            key = self.create(**scope, command_id=command_id, kind=kind, metadata=metadata,
                              reuse_generation=action == 'retry-review',
                              inherited=dict(evidence=snap.get('evidence'), reasoning=snap.get('reasoning') if action == 'retry-review' else None,
                                              reasoning_duration_ms=snap.get('reasoning_duration_ms') if action == 'retry-review' else None))
            receipt_record = self.store.get(**scope, run_id=key[2])
            snapshot = receipt_record['snapshot']
        receipt_record.setdefault('action_receipts', {})[command_id] = dict(signature=signature, run=dict(snapshot))
        self.store.write(receipt_record)
        return (key, artifact), snapshot, False

    def get_snapshot(self, **selectors):
        record = self.store.get(**selectors)
        return {'reasoning_duration_ms': None, 'review_duration_ms': None, 'timing': None,
                **record['snapshot'], 'server_now_ms': now_ms()} if record else None

    def snapshot_for(self, key):
        return self.get_snapshot(**self.scopes[key], run_id=key[2])

    def restore_ref(self, key):
        scope = self.scopes.get(key)
        record = self.store.get(**scope, run_id=key[2]) if scope else None
        return record['previous_effective_ref'] if record else None

    @serialized_write
    def cancel_scoped(self, scope, run_id, generation, command_id, *, expected_seq):
        record = self.store.get(**scope, run_id=run_id)
        if record is None:
            raise ValueError('run_not_found')
        for related in self.store.records(**scope):
            prior = related.get('cancel_receipt')
            if prior and prior['command_id'] == command_id:
                if (related['run_id'], related['generation'], prior['expected_seq']) != (run_id, generation, expected_seq):
                    raise ValueError('command_conflict')
                return related['snapshot'], True
        if record['generation'] != generation:
            raise ValueError('stale_target')
        if record['snapshot']['cancelled'] is not None:
            return record['snapshot'], True
        key = (scope['principal_id'], scope['workflow_id'], run_id, generation, record['owner_epoch'])
        if key not in self.scopes:
            raise ValueError('run_not_cancellable')
        return self.cancel(key, command_id, expected_seq=expected_seq), False

    @serialized_write
    def cancel(self, key, cancel_command_id, *, expected_seq, broadcast=None):
        scope = self.scopes.get(key)
        record = self.store.get(**scope, run_id=key[2]) if scope else None
        if record is None or record['generation'] != key[3] or record['owner_epoch'] != key[4]:
            raise ValueError('stale_target')
        snapshot = record['snapshot']
        if snapshot['cancelled'] is not None:
            return snapshot
        if type(expected_seq) is not int or not 1 <= expected_seq <= snapshot['seq']:
            raise ValueError('stale_target')
        if self._current(key) is None or snapshot['state'] == 'publishing':
            raise ValueError('run_not_cancellable')
        payload = dict(cancelled_stage=snapshot['stage'], restore=record['previous_effective_ref'],
                       cancel_command_id=cancel_command_id)
        record['cancel_receipt'] = dict(command_id=cancel_command_id, expected_seq=expected_seq)
        envelope = self._append(record, 'run_cancelled', payload, state='cancelled', cancelled=payload,
                                restore=payload['restore'])
        self.registry.signal(key)
        if broadcast is not None:
            broadcast('run_cancelled', envelope)
        return record['snapshot']


ACTIVE_STATES = {'preflight', 'retrieval', 'reasoning', 'reasoning_visible', 'reviewing', 'retry_pending', 'publishing'}
analysis_runs = AnalysisRuns(AnalysisRunStore())



def _select(value, fields):
    return {key: value[key] for key in fields.split() if key in value}


def evidence_view(evidence):
    def item_view(item):
        result = _select(item, 'id source_type title locator summary excerpt content_sha256 exact_read')
        if not result.get('exact_read'):
            result.update(summary=None, excerpt=None)
        return result

    return dict(status=evidence['status'], source_status=_select(evidence['source_status'], 'classic formula'),
                knowledge_gap=evidence['knowledge_gap'], duration_ms=evidence['duration_ms'],
                items=[item_view(item) for item in evidence['items']])


def inference_view(inference, scenario):
    fields = ('round syndrome reasoning_summary pathogenesis treatment_principle '
              'prescription_name herbs suggested_doses dose_rationale decoction_instructions '
              'knowledge_refs derivation differentiation_narrative')
    if scenario == 'follow_up':
        fields += ' plan_action follow_up_branch branch_rationale'
    result = _select(inference, fields)
    if 'herbs' in result:
        result['herbs'] = [_select(herb, 'name herb dose_han dose_gram processing decoction_method dose_original conversion role')
                           for herb in result['herbs']]
    if isinstance(result.get('derivation'), dict):
        result['derivation'] = _select(result['derivation'], 'path base_formula basis_refs rationale change_summary')
    return result


def review_view(review):
    import re
    from copy import deepcopy

    result = deepcopy(_select(review, 'decision band opinion classical_note modern_note review_version review_action '
                   'candidate_disposition issues unchecked objections unresolved_conflicts challenge challenge_status '
                   'challenge_reply challenge_result challenge_result_reason confidence_display'))
    labels = r'fact_conflict|internal_conflict|dose_unit|compatibility|toxicity|citation|missing_condition'
    names = {'name': '药味名称', 'processing': '炮制规格', 'dose_gram': '剂量',
             'dose_original': '原始计量', 'suggested_doses': '建议剂数',
             'reasoning_summary': '分析摘要', 'prescription_name': '参考方剂',
             'decoction_instructions': '煎服说明', 'treatment_principle': '治法'}

    def readable(value):
        text = re.sub(rf'\[\s*(?:{labels})\s*\]|\b(?:{labels})\b', '', str(value or '')).replace('`', '')
        return re.sub(r'(?:(?:facts|candidate|rules):)?/(?:[^\s/，。；：:]+/)*[^\s/，。；：:]+',
                      lambda match: names.get(match.group().rsplit('/', 1)[-1], '待核对内容'), text).strip()

    opinions = []
    def collect(value):
        text = readable(value)
        if text and text not in opinions:
            opinions.append(text)
        return text

    for field in ('opinion', 'classical_note', 'modern_note'):
        if field in result:
            result[field] = collect(result[field])
    for issue in result.get('issues') or []:
        for field in ('description', 'correction_request'):
            if issue.get(field):
                issue[field] = collect(issue[field])
    for field in ('objections', 'unresolved_conflicts'):
        if field in result:
            result[field] = list(dict.fromkeys(filter(None, (collect(value) for value in result[field]))))
    for item in result.get('unchecked') or []:
        item['dimension'] = readable(item.get('dimension'))
        item['reason'] = collect(item.get('reason'))
    result['readable_opinions'] = opinions
    return result
