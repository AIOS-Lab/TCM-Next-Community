import { describe, expect, it } from 'vitest';
import { applyRunEvent, applyRunSnapshot, emptyAnalysisRun, projectAnalysisRun } from './analysisRun';
import type { RunSnapshot } from '../types/api';

const snapshot = (id: string, seq: number): RunSnapshot => ({
  workflow_id: 'wf', run_id: id, generation: 1, command_id: id, seq,
  state: 'reviewing', stage: 'review', started_at_ms: 0, stage_started_at_ms: 5,
  updated_at_ms: 10, server_now_ms: 10, evidence: null, reasoning: null, review: null,
  retry_request: null, ready: null, restore: null, cancelled: null, failure: null, retry_resolution: null,
});

describe('analysis run identity', () => {
  it('accepts a new command in the same generation but rejects the old run', () => {
    let state = emptyAnalysisRun(5);
    for (const [id, seq, commandId, epoch, accepted] of [
      ['r1', 4, 'r1', 5, true], ['r2', 1, 'r2', 5, true], ['r1', 5, 'r2', 5, false],
      ['r2', 1, 'r2', 5, false], ['r2', 2, 'r2', 4, false],
    ] as const) {
      const next = applyRunSnapshot(state, snapshot(id, seq), { workflowId: 'wf', commandId, epoch });
      expect(next !== state).toBe(accepted);
      state = next;
    }
  });

  it('locks confirmation and stops applying events when a sequence is missing', () => {
    const scope = { workflowId: 'wf', commandId: 'r1', epoch: 5 };
    const state = applyRunSnapshot(emptyAnalysisRun(5), snapshot('r1', 4), scope);
    const next = applyRunEvent(state, { ...snapshot('r1', 6), schema: 'workbench.analysis.v1', event: 'reasoning_started', at_ms: 11, payload: {} }, scope);
    expect(next.activeRun?.seq).toBe(4);
    expect(next.interrupted).toBe(true);
    expect(projectAnalysisRun(next).canArchive).toBe(false);
  });
});

it('keeps reasoning out of confirmation until publish and restores the exact previous candidate only after verification', () => {
  const scope = (commandId: string) => ({ workflowId: 'wf', commandId, epoch: 5 });
  const preview = { inference: { syndrome: '本轮预览' }, reasoning_version: 1 as const };
  const previous = { final_pack: { generation_id: 'g1', inference: { syndrome: '上一版' } }, confirm: {
    generation_id: 'g1', reasoning_version: 1 as const, review_version: 1, current_state: 'AWAITING_CONFIRMATION',
    current_version: 4, input_snapshot_id: 'input', input_digest: 'digest', risk_ack_required: true, risk_summary_version: 'risk',
  } };
  let state = applyRunSnapshot(emptyAnalysisRun(5), { ...snapshot('r1', 4), state: 'ready', ready: previous }, scope('r1'));
  state = applyRunSnapshot(state, { ...snapshot('r2', 1), generation: 2, reasoning: preview }, scope('r2'));
  expect(projectAnalysisRun(state)).toMatchObject({ preview: { reasoning: preview }, effective: null, canArchive: false });
  state = applyRunSnapshot(state, { ...snapshot('r2', 2), generation: 2, state: 'cancelled',
    restore: { run_id: 'r1', generation: 1, generation_id: 'g1' } }, scope('r2'));
  expect(projectAnalysisRun(state).effective).toBeNull();
  expect(projectAnalysisRun({ ...state, restoreVerified: true }).effective).toEqual({ ...previous, runId: 'r1', generation: 1 });
});
