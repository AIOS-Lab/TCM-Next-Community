// P1 异步作用域守卫（合同 C1.2 §3.6/§7 T08）。
// 把 SSE 注册层的统一包裹提成可独立测试的原语，避免「只在 effect 里内联、无法直测」。
// 注意：守卫在**注册层**包裹，不是在每个回调里各写一次，因此新增事件默认即受保护。

import type { SseHandler, SseStatus, WorkbenchStream } from '../../lib/sse';
import { isCurrentNavScope, useWorkbenchStore, type AsyncScope } from '../../store/useWorkbenchStore';

function matchesPayloadScope(data: unknown): boolean {
  if (!data || typeof data !== 'object') return true;
  const payload = data as Record<string, unknown>;
  const cur = useWorkbenchStore.getState();
  if (typeof payload.workflow_id === 'string' && payload.workflow_id && cur.workflowId && payload.workflow_id !== cur.workflowId) {
    return false;
  }
  if (typeof payload.profile_id === 'string' && payload.profile_id && cur.profileId !== null && payload.profile_id !== cur.profileId) {
    return false;
  }
  if (typeof payload.episode_id === 'string' && payload.episode_id && cur.episodeId !== null && payload.episode_id !== cur.episodeId) {
    return false;
  }
  if (typeof payload.round_index === 'number' && cur.roundIndex !== null && payload.round_index !== cur.roundIndex) {
    return false;
  }
  if (typeof payload.invocation_id === 'string' && payload.invocation_id && cur.invocationId !== null && payload.invocation_id !== cur.invocationId) {
    return false;
  }
  if (typeof payload.fact_revision === 'number' && cur.inputRevision !== payload.fact_revision) {
    return false;
  }
  return true;
}

/**
 * 用建立连接时捕获的 scope 包裹 `stream.on` 与 `stream.onStatus`。
 * 作用域失配（切人、切分析、A→B→A 的旧代次）或事件载荷属于其他轮次/调用时，迟到事件一律整体丢弃。
 * `cpm_alternatives_ready` 属候选同源核验类事件，额外要求 `generationId` 一致。
 */
export function guardStreamScope(
  stream: WorkbenchStream,
  scope: AsyncScope,
  onStatus: (s: SseStatus) => void,
): void {
  const rawOn = stream.on.bind(stream);
  stream.on = (type: string, fn: SseHandler) => rawOn(type, (data, id) => {
    // 连接可跨同一分析内的改填与新调用；连接建立时的事实版本不属于事件载荷。
    const live = isCurrentNavScope(scope, { streamConnection: true, requireGeneration: type === 'cpm_alternatives_ready' });
    if (live && matchesPayloadScope(data) && acceptsLegacyRunEvent(type, data, useWorkbenchStore.getState().activeRun !== null)) fn(data, id);
  });
  stream.onStatus = (s: SseStatus) => {
    if (isCurrentNavScope(scope, { streamConnection: true })) onStatus(s);
  };
}

const legacyAnalysisEvents = new Set(['thinking_token', 'intermediate_result', 'review_verdict', 'review_challenge_requested', 'review_challenge_replied', 'final_prescription']);
export function acceptsLegacyRunEvent(type: string, data: unknown, hasRun: boolean): boolean {
  if (!hasRun || !legacyAnalysisEvents.has(type)) return true;
  const payload = data as Record<string, unknown> | null;
  return payload?.operation_kind === 'adjustment' || payload?.status === 'archived_and_closed';
}
