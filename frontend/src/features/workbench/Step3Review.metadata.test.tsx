import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PendingDraft } from '../../api/drafts';
import { backendDraftToSnapshot, pureStatePatch, scopedEncounterKey, snapshotFromState, useWorkbenchStore } from '../../store/useWorkbenchStore';
import Step3Review from './Step3Review';
import StageHeader from './StageHeader';

const store = () => useWorkbenchStore.getState();
const tongue = '四诊.望诊.舌象.舌苔.颜色';
const metadata = {
  temporal_context: { local_date: '2026-12-07', days_to_next_solar_term: 15, manual_override: false, next_solar_term: '冬至', season: '冬', solar_term: '大雪' },
  quick_sensations: { patterns: [], sensations: [], triggers: [] },
  safety_screen: { state: 'none', values: [] },
  solar_term: { days: 15, date: '2026-12-07', transition: false, next: '冬至', at: '2026-12-22T04:50:22+08:00' },
  time_process: { value: 'none' }, profile_snapshot: { name: 'hidden' },
  profile_input: { age: 15 }, step1_intake: { value: 'hidden' },
  intake_capture: { value: 'hidden' }, intake_supplement: { value: 'hidden' },
  follow_up_snapshot: { value: 'hidden' }, clinical_history: { value: 'hidden' },
  patient_name: 'hidden', anchor_name: 'hidden', meta: 'hidden', context: 'hidden', system: 'hidden',
  season: '冬', jieqi: '大雪', days_to_next: 15, next_term: '冬至', current_date: '2026-12-07', is_transition: false, solar_date: 'hidden',
};
function draft(): PendingDraft {
  return { schema_version: 'pending_prescription_draft.v1', draft_id: 'draft-meta', profile_id: 'p-meta', episode_id: 'e-meta', workflow_id: 'w-meta',
    status: 'awaiting_operator_confirmation', state_version: 2, saved_at: 1796600000,
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION', chief_complaint: '',
    facts: { observed: { ...metadata, chief_complaint: '近来入睡困难', [tongue]: '白苔' }, denied: {}, unknown: {}, unobserved: [] },
    inference: { prescription_name: '参考方剂' }, review: { decision: 'pass' } };
}
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear();
  useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'w-meta', profileId: 'p-meta', episodeId: 'e-meta', step: 1, maxReachedStep: 1,
    chiefComplaint: '原有诉求', phase: 'idle', result: null, generationId: null, captureCurrent: [], captureHistory: [],
    roundIndex: 0, episodeRounds: [], recordSelection: null, viewRoundIndex: null, encounterContext: { kind: 'first_visit', workflowId: 'w-meta' } });
});
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); });

it('unit: draft projection rejects metadata and bare internal values while retaining four-diagnosis observations', () => {
  const d = draft();
  Object.assign(d.facts.observed, { emptyArray: [], emptyObject: {}, boolFalse: false, boolTrue: true, enumNone: 'none', enumUnknown: 'unknown', enumUnconfirmed: 'unconfirmed', enumUnobserved: 'unobserved' });
  expect(backendDraftToSnapshot(d).confirmedFacts).toEqual({ [tongue]: expect.objectContaining({ factVal: '白苔', status: 'observed' }) });
});

it('unit: legacy confirmed/captured metadata is hidden by the review display defense', () => {
  const values = ['[]', '{}', 'none', 'false', 'true', 'unknown', 'unconfirmed', 'unobserved', '2026-12-22T04:50:22+08:00', '2026-12-07'];
  const facts: ReturnType<typeof store>['confirmedFacts'] = Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, { factKey: key, factVal: JSON.stringify(value), status: 'observed' as const, source: 'imported_record' as const, declared: true }]));
  for (const [i, value] of values.entries()) facts[`legacy-${i}`] = { factKey: `legacy-${i}`, factVal: value, status: 'observed', source: 'imported_record', declared: true };
  facts[tongue] = { factKey: tongue, factVal: '白苔', status: 'observed', source: 'imported_record', declared: true };
  useWorkbenchStore.setState({ confirmedFacts: facts, captureCurrent: [{ key: 'solar_term.next', value: '冬至', state: 'observed' }] as never });
  render(<Step3Review />);
  expect(screen.getByRole('heading', { name: '已确认四诊信息 (1)' })).toBeTruthy();
  expect(screen.getByText('舌苔颜色')).toBeTruthy();
  expect(screen.getByText('白苔')).toBeTruthy();
  expect(screen.queryByText('冬至')).toBeNull();
  expect(screen.queryByText('补充所见')).toBeNull();
});

it('unit: applying a draft backfills complaint and reached step, and StageHeader permits both earlier stages', () => {
  store().applyBackendDraft(draft());
  expect(store().chiefComplaint).toBe('近来入睡困难');
  expect(store().step).toBe(3);
  expect(store().maxReachedStep).toBeGreaterThanOrEqual(3);
  render(<StageHeader />);
  for (const [name, step] of [['1. 诉求与特征', 1], ['2. 四诊采集', 2]] as const) {
    const button = screen.getByRole('button', { name }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(store().viewStep).toBe(step);
  }
});

it('unit: complaint fallback priority is shared by projection and apply', () => {
  const d = draft();
  (d as PendingDraft & { input_snapshot: unknown }).input_snapshot = { chief_complaint: '输入快照诉求' };
  (d as unknown as { analysis_input?: unknown }).analysis_input = { chief_complaint: '分析诉求' };
  d.facts.observed['患者主诉'] = '患者诉求';
  d.facts.observed['主诉'] = '中文诉求';
  d.chief_complaint = '顶层诉求';
  for (const expected of ['顶层诉求', '近来入睡困难', '患者诉求', '中文诉求', '分析诉求', '输入快照诉求', '原有诉求']) {
    expect(backendDraftToSnapshot(d, {}, null, null, '原有诉求').chiefComplaint).toBe(expected);
    useWorkbenchStore.setState({ chiefComplaint: '原有诉求' });
    store().applyBackendDraft(d);
    expect(store().chiefComplaint).toBe(expected);
    if (expected === '顶层诉求') d.chief_complaint = '';
    else if (expected === '近来入睡困难') delete d.facts.observed.chief_complaint;
    else if (expected === '患者诉求') delete d.facts.observed['患者主诉'];
    else if (expected === '中文诉求') delete d.facts.observed['主诉'];
    else if (expected === '分析诉求') delete (d as unknown as { analysis_input?: unknown }).analysis_input;
    else if (expected === '输入快照诉求') delete (d as PendingDraft & { input_snapshot?: unknown }).input_snapshot;
  }
});

it('unit: backend restore replaces stale scoped data and removes only the matching pending copy', () => {
  const stale = snapshotFromState(store());
  localStorage.setItem(scopedEncounterKey('w-meta'), JSON.stringify(stale));
  localStorage.setItem(scopedEncounterKey('other'), 'unrelated');
  const key = 'tcm-next.pendingDrafts.v1';
  const record = { workflowId: 'w-meta', profileId: 'p-meta', episodeId: 'e-meta', patientName: '档案', chiefComplaint: '旧诉求', anchorLabel: '', prescriptionName: '', suggestedDoses: null, step: 1, updatedAt: 1, snapshot: stale };
  localStorage.setItem(key, JSON.stringify([record, { ...record, workflowId: 'other', snapshot: { ...stale, workflowId: 'other' } }]));
  store().applyBackendDraft(draft());
  expect(store().pendingDrafts.map(d => d.workflowId)).toEqual(['other']);
  expect(JSON.parse(localStorage.getItem(key)!).map((d: { workflowId: string }) => d.workflowId)).toEqual(['other']);
  expect(localStorage.getItem(scopedEncounterKey('other'))).toBe('unrelated');
  for (const storageKey of ['tcm-next.activeEncounter.v1', scopedEncounterKey('w-meta')]) {
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ workflowId: 'w-meta', step: 3, chiefComplaint: '近来入睡困难', backendDraft: { draftId: 'draft-meta' } });
  }
});
