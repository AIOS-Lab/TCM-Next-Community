import { apiGetChecked, apiPostWithStatus, getBase } from '../lib/client';
import { getPrincipal } from './feedback';
import type { AnalysisScope, RunEvent, RunSnapshot } from '../types/api';

const root = '/workbench/analysis-runs';
const pathFor = (runId: string) => `${root}/${encodeURIComponent(runId)}`;
const query = (scope: AnalysisScope, options: Record<string, string> = {}) => new URLSearchParams({ ...scope, ...options });

export function listAnalysisRuns(scope: AnalysisScope, selector: { run_id?: string; command_id?: string } = {}) {
  const { run_id, command_id } = selector;
  return apiGetChecked<RunSnapshot>(`${root}?${query(scope, run_id ? { run_id } : command_id ? { command_id } : {})}`, undefined, true);
}
export function getAnalysisRun(scope: AnalysisScope, runId: string) {
  return apiGetChecked<RunSnapshot>(`${pathFor(runId)}?${query(scope)}`, undefined, true);
}
export async function replayAnalysisRun(scope: AnalysisScope, runId: string, cursor: { afterSeq: number } | { lastEventId: string }): Promise<{ run: RunSnapshot; events: RunEvent[] }> {
  const params = query(scope, 'afterSeq' in cursor ? { after_seq: String(cursor.afterSeq) } : {});
  const response = await fetch(`${await getBase()}${pathFor(runId)}?${params}`, {
    signal: AbortSignal.timeout(30_000),
    headers: { 'X-TCM-Principal-Token': (await getPrincipal()).token, ...('lastEventId' in cursor ? { 'Last-Event-ID': cursor.lastEventId } : {}) },
  });
  if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
  return response.json();
}

export type ReviewRetryChoice = 'regenerate' | 'keep_current';
type ActionArgs = AnalysisScope & { command_id: string; generation?: number; expected_seq?: number };
type ActionResult = { result: 'cancelled' | 'accepted' | 'kept' | 'idempotent_replay'; run: RunSnapshot };
export class AnalysisActionError extends Error {
  constructor(readonly status: number) { super(`请求失败（HTTP ${status}）`); }
}
async function action(runId: string, name: string, body: ActionArgs) {
  const response = await apiPostWithStatus<ActionResult>(`${pathFor(runId)}/${name}`, body);
  if (response.status < 200 || response.status >= 300 || !response.body?.run) throw new AnalysisActionError(response.status);
  return response.body;
}
export const cancelAnalysisRun = (runId: string, body: ActionArgs & { generation: number; expected_seq: number }) => action(runId, 'cancel', body);
export const retryAnalysisReasoning = (runId: string, body: ActionArgs) => action(runId, 'retry-reasoning', body);
export const retryAnalysisReview = (runId: string, body: ActionArgs & { reasoning_version?: 1 | 2 }) => action(runId, 'retry-review', body);
export const resolveAnalysisReview = (runId: string, body: ActionArgs & { choice: ReviewRetryChoice; reasoning_version?: 1 | 2; review_version?: number }) => action(runId, 'review-decision', body);
