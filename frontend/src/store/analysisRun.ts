import type { AnalysisReady, EvidenceView, RestoreRef, RetryRequest, Review, RoundDiscussionScope, RunCancelled, RunEvent, RunFailed, RunSnapshot } from '../types/api';

export type EffectiveCandidate = AnalysisReady & { runId: string; generation: number };
export interface AnalysisRunState {
  epoch: number;
  activeRun: RunSnapshot | null;
  preview: Pick<RunSnapshot, 'evidence' | 'reasoning' | 'review'> | null;
  effectiveCandidate: EffectiveCandidate | null;
  interrupted: boolean;
  observedAt: number;
  frozenAt?: number;
  needsSnapshot?: boolean;
  restoreVerified?: boolean;
}
export interface RunBinding { epoch: number; workflowId: string; commandId: string }
export const emptyAnalysisRun = (epoch: number): AnalysisRunState => ({ epoch, activeRun: null, preview: null, effectiveCandidate: null, interrupted: false, observedAt: 0 });
const now = () => performance.now();
const terminal = new Set(['ready', 'cancelled', 'blocked', 'superseded', 'failed_review', 'failed_reasoning', 'failed_other']);

export function isRunSnapshot(value: unknown): value is RunSnapshot {
  if (!value || typeof value !== 'object') return false;
  const run = value as RunSnapshot;
  return Boolean(run.workflow_id && run.run_id && run.command_id && run.state && run.stage && Number.isSafeInteger(run.seq) && run.seq > 0 && Number.isSafeInteger(run.generation) && run.generation > 0);
}

export function applyRunSnapshot(state: AnalysisRunState, run: RunSnapshot, binding: RunBinding): AnalysisRunState {
  if (!isRunSnapshot(run) || binding.epoch !== state.epoch || run.workflow_id !== binding.workflowId || run.command_id !== binding.commandId) return state;
  const current = state.activeRun;
  if (current?.run_id === run.run_id) {
    if (run.generation !== current.generation || run.command_id !== current.command_id || run.seq < current.seq || (run.seq === current.seq && !state.interrupted)) return state;
    if (terminal.has(current.state) && run.state !== current.state) return state;
  } else if (current && (run.workflow_id !== current.workflow_id || run.generation < current.generation || run.command_id === current.command_id)) return state;
  const { evidence, reasoning, review } = run;
  return {
    ...state, activeRun: run, interrupted: false, needsSnapshot: false, observedAt: now(), restoreVerified: false,
    preview: { evidence, reasoning: run.state === 'blocked' || (run.state === 'cancelled' && run.cancelled?.cancelled_stage !== 'review') ? null : reasoning, review },
    effectiveCandidate: run.state === 'ready' && run.ready
      ? { ...run.ready, runId: run.run_id, generation: run.generation }
      : state.effectiveCandidate,
  };
}

export function applyRunEvent(state: AnalysisRunState, event: RunEvent, binding: RunBinding): AnalysisRunState {
  if (event.schema !== 'workbench.analysis.v1' || event.workflow_id !== binding.workflowId || event.command_id !== binding.commandId || state.epoch !== binding.epoch) return state;
  const current = state.activeRun;
  const p = event.payload;
  if (!p || typeof p !== 'object') return state;
  if (event.event === 'run_snapshot') {
    const snap = p as unknown as RunSnapshot;
    return snap.run_id === event.run_id && snap.generation === event.generation && snap.seq === event.seq ? applyRunSnapshot(state, snap, binding) : state;
  }
  if (event.event === 'run_started') {
    if (event.seq !== 1 || !['preflight', 'reasoning', 'reviewing'].includes(String(p.state))) return state;
    const stage = p.state === 'reviewing' ? 'review' : p.state === 'reasoning' ? 'reasoning' : 'preflight';
    return applyRunSnapshot(state, { ...event, state: p.state as RunSnapshot['state'], stage,
      reasoning_duration_ms: p.reasoning_duration_ms as number | null | undefined, review_duration_ms: p.review_duration_ms as number | null | undefined,
       started_at_ms: Number(p.started_at_ms), stage_started_at_ms: Number(p.stage_started_at_ms), updated_at_ms: event.at_ms, server_now_ms: event.at_ms,
      evidence: null, reasoning: null, review: null, retry_request: null, ready: null, restore: null, cancelled: null, failure: null, retry_resolution: null }, binding);
  }
  if (!current || current.run_id !== event.run_id || current.generation !== event.generation || current.command_id !== event.command_id || terminal.has(current.state) || event.seq <= current.seq) return state;
  if (state.needsSnapshot) return state;
  if (event.seq !== current.seq + 1) return { ...state, interrupted: true, needsSnapshot: true, frozenAt: now() };
  const run = { ...current, seq: event.seq, updated_at_ms: event.at_ms, server_now_ms: event.at_ms };
  const stage = (value: RunSnapshot['stage'], next: RunSnapshot['state']) => {
    if (run.stage !== value) run.stage_started_at_ms = event.at_ms;
    run.stage = value;
    run.state = next;
  };
  switch (event.event) {
    case 'retrieval_started': stage('retrieval', 'retrieval'); break;
    case 'evidence_ready': run.evidence = p.evidence as EvidenceView; break;
    case 'reasoning_started': stage('reasoning', 'reasoning'); break;
    case 'reasoning_ready': run.reasoning_duration_ms = p.reasoning_duration_ms as number | null | undefined; run.reasoning = p as unknown as RunSnapshot['reasoning']; stage('reasoning', 'reasoning_visible'); break;
    case 'review_started': stage('review', 'reviewing'); break;
    case 'review_ready': {
      run.review_duration_ms = p.review_duration_ms as number | null | undefined;
      run.review = { ...(p.review as Review), review_version: p.review_version as number };
      if (p.outcome === 'blocked' || run.review.review_action === 'hard_stop') run.state = 'blocked';
      else if (p.outcome === 'retry') run.state = 'retry_pending';
      else stage('publish', 'publishing');
      break;
    }
    case 'review_retry_requested': run.retry_request = p as unknown as RetryRequest; run.state = 'retry_pending'; break;
    case 'analysis_ready': run.ready = p as unknown as AnalysisReady;
      run.reasoning_duration_ms = run.ready.final_pack.timing?.reasoning_duration_ms ?? run.ready.timing?.reasoning_duration_ms ?? run.reasoning_duration_ms;
      run.review_duration_ms = run.ready.final_pack.timing?.review_duration_ms ?? run.ready.timing?.review_duration_ms ?? run.review_duration_ms;
      stage('publish', 'ready'); break;
    case 'run_cancelled': run.cancelled = p as unknown as RunCancelled; run.restore = run.cancelled.restore; run.state = 'cancelled'; break;
    case 'run_failed': run.failure = p as unknown as RunFailed; run.restore = run.failure.restore; run.state = run.failure.stage === 'reasoning' ? 'failed_reasoning' : run.failure.stage === 'review' ? 'failed_review' : 'failed_other'; break;
    default: return state;
  }
  return applyRunSnapshot(state, run, binding);
}

export function matchesRestore(candidate: EffectiveCandidate | null, restore: RestoreRef): boolean {
  return Boolean(candidate && restore && candidate.runId === restore.run_id && candidate.generation === restore.generation && candidate.confirm.generation_id === restore.generation_id);
}

export function projectAnalysisRun(state: AnalysisRunState, monotonicNow = now()) {
  const run = state.activeRun;
  const status = run?.state;
  const ready = run?.state === 'ready' && run.ready && state.effectiveCandidate?.runId === run.run_id;
  const restored = run?.state === 'cancelled' && state.restoreVerified && matchesRestore(state.effectiveCandidate, run.restore);
  const effective = ready || restored ? state.effectiveCandidate : null;
  const end = run ? terminal.has(run.state) || run.state === 'retry_pending' ? run.updated_at_ms : run.server_now_ms + (Math.max(0, (state.interrupted ? state.frozenAt ?? state.observedAt : monotonicNow) - state.observedAt)) : 0;
  const available = Boolean(run && !state.interrupted);
  return {
    stage: run?.stage ?? null, elapsedMs: run ? Math.max(0, end - run.started_at_ms) : 0,
    stageElapsedMs: run ? Math.max(0, end - run.stage_started_at_ms) : 0,
    reasoningElapsedMs: run?.reasoning_duration_ms ?? (run?.state === 'reasoning' ? Math.max(0, end - run.stage_started_at_ms) : null),
    reviewElapsedMs: run?.review_duration_ms ?? (run?.state === 'reviewing' ? Math.max(0, end - run.stage_started_at_ms) : null),
    preview: state.preview, effective,
    canCancel: available && Boolean(status && ['preflight', 'retrieval', 'reasoning', 'reasoning_visible', 'reviewing', 'retry_pending'].includes(status)),
    canRetryReasoning: available && (status === 'cancelled' || run?.failure?.retry === 'reasoning'),
    canRetryReview: available && Boolean(run?.reasoning) && (run?.failure?.retry === 'review' || run?.cancelled?.cancelled_stage === 'review'),
    canDiscuss: available && Boolean(ready || (status === 'retry_pending' && run?.retry_request && run.reasoning && run.review && run.evidence)),
    canArchive: available && Boolean(effective && (!effective.confirm.risk_ack_required || effective.confirm.risk_summary_version)),
    retryRequest: run?.state === 'retry_pending' ? run.retry_request : null,
  };
}

export function roundDiscussionScope(state: AnalysisRunState): RoundDiscussionScope | null {
  const run = state.activeRun;
  if (!run || !projectAnalysisRun(state).canDiscuss) return null;
  const reasoningVersion = run.ready?.confirm.reasoning_version ?? run.retry_request?.reasoning_version;
  const reviewVersion = run.ready?.confirm.review_version ?? run.retry_request?.review_version;
  if (!reasoningVersion || !reviewVersion) return null;
  return { key: JSON.stringify([run.workflow_id, run.run_id, run.generation, reasoningVersion, reviewVersion, state.epoch]), workflowId: run.workflow_id, runId: run.run_id, generation: run.generation, reasoningVersion, reviewVersion };
}
