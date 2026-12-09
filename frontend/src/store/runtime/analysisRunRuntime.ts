import { genCommandId } from '../../lib/id';
import { asDecision } from '../../types/api';
import type { RunEvent, RunSnapshot } from '../../types/api';
import { emptyAnalysisRun, matchesRestore, projectAnalysisRun, applyRunEvent as reduceRunEvent, applyRunSnapshot as reduceRunSnapshot } from '../analysisRun';
import { AnalysisActionError, cancelAnalysisRun, getAnalysisRun, listAnalysisRuns, resolveAnalysisReview, retryAnalysisReasoning, retryAnalysisReview } from '../../api/analysisRuns';
import type { ReviewRetryChoice } from '../../api/analysisRuns';
import type { PendingRun } from '../types';
import { analysisScope, pendingCurrent, runSlots } from '../projections/snapshots';
import { getWorkbenchStore } from './storeRef';

export async function pollAnalysisRun(pending: PendingRun) {
  const current = () => {
    const s = getWorkbenchStore().getState();
    return s.pendingRun === pending && pendingCurrent(s, pending);
  };
  let delay = 750;
  while (current()) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!current()) break;
    try {
      const snapshot = await listAnalysisRuns(pending.scope, { command_id: pending.commandId });
      if (current()) getWorkbenchStore().getState().applyRunSnapshot(snapshot, pending.epoch);
      delay = 750;
    } catch (e) {
      delay = String(e).includes('HTTP 404') ? 750 : Math.min(delay * 2, 3000);
    }
  }
}
export function mergeAnalysisRun(epoch: number, input: RunEvent | RunSnapshot) {
  const s = getWorkbenchStore().getState();
  if (s.navigationEpoch !== epoch || s.phase === 'closed' || s.viewRoundIndex !== null || s.analysisInvalidated) return;
  const p = s.pendingRun;
  const pending = p && p.commandId === input.command_id && pendingCurrent(s, p) ? p : null;
  if (!pending && (s.activeRun?.command_id !== input.command_id || (p && pendingCurrent(s, p) && p.commandId !== input.command_id))) return;
  const binding = { epoch, workflowId: pending?.scope.workflow_id ?? s.workflowId, commandId: input.command_id };
  const current = pending?.promote || s.analysisRun.epoch !== epoch ? emptyAnalysisRun(epoch) : s.analysisRun;
  const next = 'schema' in input ? reduceRunEvent(current, input, binding) : reduceRunSnapshot(current, input, binding);
  if (next === current) return;
  const promotion = pending?.promote;
  const effective = projectAnalysisRun(next).effective;
  const newEffective = effective && (effective !== projectAnalysisRun(current).effective || Boolean(promotion));
  const status = next.activeRun?.state;
  const displayPack = effective && (s.result?.generation_id && s.result.generation_id === effective.confirm.generation_id
    ? { ...effective.final_pack, ...s.result, review: effective.final_pack.review }
    : effective.final_pack);
  getWorkbenchStore().setState({ ...promotion, ...runSlots(next), ...(pending ? { pendingRun: null, error: null } : {}),
    ...(newEffective ? { result: displayPack, review: effective.final_pack.review ?? null,
      decision: asDecision(effective.final_pack.review?.decision), generationId: effective.confirm.generation_id,
      confirmMeta: { state: effective.confirm.current_state, version: effective.confirm.current_version },
      awaitingState: effective.confirm.current_state, phase: 'awaiting', lowAckChecked: false, riskAckChecked: false,
    } : status === 'blocked' ? { phase: 'hard_stop', hardStop: { message: next.activeRun?.review?.opinion }, result: null }
      : status === 'cancelled' || status?.startsWith('failed_') ? { phase: 'idle', result: null, generationId: null }
      : status !== 'ready' ? { phase: 'running' } : {}),
  });
  const run = next.activeRun;
  const scope = analysisScope(getWorkbenchStore().getState());
  if (status === 'cancelled' && run?.restore && scope) {
    const restore = run.restore;
    void getAnalysisRun(scope, restore.run_id).then(old => {
      const live = getWorkbenchStore().getState();
      if (live.navigationEpoch !== epoch || live.activeRun !== run || live.analysisInvalidated || old.workflow_id !== scope.workflow_id || old.state !== 'ready' || !old.ready) return;
      const candidate = { ...old.ready, runId: old.run_id, generation: old.generation };
      if (!matchesRestore(candidate, restore)) return;
      getWorkbenchStore().setState({ ...runSlots({ ...live.analysisRun, effectiveCandidate: candidate, restoreVerified: true }),
        result: candidate.final_pack, review: candidate.final_pack.review ?? null, decision: asDecision(candidate.final_pack.review?.decision),
        generationId: candidate.confirm.generation_id, awaitingState: candidate.confirm.current_state,
        confirmMeta: { state: candidate.confirm.current_state, version: candidate.confirm.current_version }, phase: 'awaiting', lowAckChecked: false, riskAckChecked: false });
    }).catch(() => {});
  }
  if (next.needsSnapshot && !current.needsSnapshot) void getWorkbenchStore().getState().recoverRun();
}
let pendingAnalysisAction: { key: string; command_id: string; expected_seq: number } | null = null;
let actionInFlight = false;
export async function runAnalysisAction(kind: 'cancel' | 'reasoning' | 'review' | ReviewRetryChoice) {
  const s = getWorkbenchStore().getState();
  const run = s.activeRun;
  const scope = analysisScope(s);
  if (!run || !scope || s.pendingRun || actionInFlight) return;
  const projection = projectAnalysisRun(s.analysisRun);
  const key = JSON.stringify([scope, s.navigationEpoch, run.run_id, kind]);
  const replay = pendingAnalysisAction?.key === key ? pendingAnalysisAction : null;
  if (!replay && !(kind === 'cancel' ? projection.canCancel : kind === 'reasoning' ? projection.canRetryReasoning : kind === 'review' ? projection.canRetryReview : !s.analysisRun.interrupted && projection.retryRequest && (kind === 'keep_current' || projection.retryRequest.retry_available))) return;
  const command_id = replay?.command_id ?? genCommandId();
  const expected_seq = replay?.expected_seq ?? run.seq;
  pendingAnalysisAction = { key, command_id, expected_seq };
  const args = { ...scope, command_id, generation: run.generation, expected_seq };
  const current = () => {
    const live = getWorkbenchStore().getState();
    return live.navigationEpoch === s.navigationEpoch && live.inputRevision === s.inputRevision && live.activeRun?.run_id === run.run_id && !live.analysisInvalidated;
  };
  const replaces = kind !== 'cancel' && kind !== 'keep_current';
  actionInFlight = true;
  try {
    const result = await (kind === 'cancel' ? cancelAnalysisRun(run.run_id, args)
      : kind === 'reasoning' ? retryAnalysisReasoning(run.run_id, args)
      : kind === 'review' ? retryAnalysisReview(run.run_id, { ...args, reasoning_version: run.reasoning?.reasoning_version })
      : resolveAnalysisReview(run.run_id, { ...args, choice: kind, reasoning_version: run.retry_request?.reasoning_version, review_version: run.retry_request?.review_version }));
    pendingAnalysisAction = null;
    if (!current()) return;
    if (replaces) getWorkbenchStore().getState().watchAnalysisRun(scope, command_id);
    getWorkbenchStore().getState().applyRunSnapshot(result.run, s.navigationEpoch);
    if (result.result === 'idempotent_replay') void getWorkbenchStore().getState().recoverRun();
  } catch (e) {
    if (e instanceof AnalysisActionError && e.status < 500) pendingAnalysisAction = null;
    if (!current()) return;
    getWorkbenchStore().setState({ error: kind === 'cancel' ? '暂未确认是否已取消，正在核对' : '暂未确认本次操作结果，正在核对' });
    if (replaces && pendingAnalysisAction) getWorkbenchStore().getState().watchAnalysisRun(scope, command_id);
    else {
      getWorkbenchStore().getState().interruptRun();
      void getWorkbenchStore().getState().recoverRun();
    }
  } finally { actionInFlight = false; }
}

export { analysisScope, pendingCurrent, runSlots } from '../projections/snapshots';
