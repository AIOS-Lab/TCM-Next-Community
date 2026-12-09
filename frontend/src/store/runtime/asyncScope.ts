import { profileIsDeleted } from '../../lib/profileDeletionLocal';
import type { RecordSelection } from '../../features/workbench/types';
import { RECORD_VIEW_KEY } from '../persistence/preferences';
import type { ActiveScope, AsyncScope } from '../types';
import { getWorkbenchStore } from './storeRef';

let recordSelectionSeq = 0;
export const nextRecordSelectionId = (): number => ++recordSelectionSeq;
/** 只记住查看引用，刷新不恢复活动会话或执行临床命令。 */
export function readLastRecordSelection(): RecordSelection | null {
  try {
    const raw = localStorage.getItem(RECORD_VIEW_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (value?.version !== 1 || typeof value.profileId !== 'string' || !value.profileId ||
        !['current', 'history'].includes(value.tab) ||
        [value.workflowId, value.episodeId].some(id => id !== undefined && (typeof id !== 'string' || !id)) ||
        profileIsDeleted(value.profileId)) return null;
    return { profileId: value.profileId, profileInput: {}, tab: value.tab,
      ...(value.workflowId ? { workflowId: value.workflowId } : {}),
      ...(value.episodeId ? { episodeId: value.episodeId } : {}), selectionId: nextRecordSelectionId() };
  } catch { return null; }
}
/**
 * P1 导航代次：模块级严格单调序列，仅在单次页面生命周期内有效。
 * 仅用于识别「被后续导航取代的异步结果」，不是后端授权凭证、不进入 HTTP 请求、不作快照恢复门禁。
 */
let navigationEpochSeq = 0;
export const nextNavigationEpoch = (): number => ++navigationEpochSeq;
/** 恢复快照时播种序列，防止跨刷新回退；不作准入判据 */
export function seedNavigationEpoch(v: number): void {
  if (Number.isInteger(v) && v >= 0) navigationEpochSeq = Math.max(navigationEpochSeq, v);
}
export function captureAsyncScope(): AsyncScope {
  const s = getWorkbenchStore().getState();
  return {
    profileId: s.profileId,
    episodeId: s.episodeId,
    workflowId: s.workflowId,
    navigationEpoch: s.navigationEpoch,
    encounterEpoch: s.encounterEpoch,
    generationId: s.generationId,
    roundIndex: s.roundIndex, factRevision: s.inputRevision, invocationId: s.invocationId,
  };
}
export function isCurrentScope(scope: AsyncScope, opts?: { requireGeneration?: boolean; ignoreInputRevision?: boolean }): boolean {
  const s = getWorkbenchStore().getState();
  try { if (profileIsDeleted(s.profileId) || profileIsDeleted(scope.profileId)) return false; } catch { return false; }
  if (
    s.profileId !== scope.profileId ||
    s.episodeId !== scope.episodeId ||
    s.workflowId !== scope.workflowId ||
    s.navigationEpoch !== scope.navigationEpoch ||
    s.encounterEpoch !== scope.encounterEpoch ||
    (scope.roundIndex !== undefined && s.roundIndex !== scope.roundIndex) ||
    (!opts?.ignoreInputRevision && scope.factRevision !== undefined && s.inputRevision !== scope.factRevision) ||
    (scope.invocationId !== undefined && s.invocationId !== scope.invocationId)
  ) return false;
  if (opts?.requireGeneration === true && scope.generationId !== null && s.generationId !== scope.generationId) return false;
  return true;
}
/**
 * 长连接 / 长任务专用守卫（C1.4 §3.6，独立审查 B1 闭环）。
 *
 * 与 `isCurrentScope` 的区别：后者用于**一次性回填**（左栏草稿恢复、挂载对账），
 * 要求 encounterEpoch/episodeId 全字段相等以防重复应用；但 SSE 是**长连接**，
 * 同一分析内 `applyFinal`/`beginAssembly`/`applyBackendDraft` 会正常令
 * `encounterEpoch` +1、`generationId` 换代、草稿恢复令 `episodeId` 变化，
 * 若把这些字段纳入无条件相等，`final_prescription` 之后同一连接上的
 * `security_gate` 硬门、`error`、调整链事件会被永久静默丢弃。
 *
 * 因此这里只比较**身份与导航代次**：profileId / workflowId / navigationEpoch。
 * A→B→A 仍由严格单调的 navigationEpoch 区分；generationId 仅在显式
 * `requireGeneration` 且捕获时非 null 时比较（候选同源核验类事件）。
 *
 * **分析内首次绑定例外（2026-11-13 施工事故闭环）**：新建档导航时
 * `pureStatePatch` 会把 `profileId` 置 null，SSE 在建连那一刻捕获的
 * `scope.profileId` 就是 null；身份要等提交推理时 `ensureEncounterScope`
 * 回填 `prof-<workflowId>` 才落到 store。若此处对 null 也做严格相等，
 * 长连接会从第一条事件起把**整条推理链**全部静默丢弃——后端 109 秒全链
 * 成功、事件已写入 `event_cache`，界面却永久停在「推理辨证与审核反向证伪中」。
 * 故允许「捕获为 null → 现已绑定」这一单向首次绑定；一旦捕获时已有值，
 * 仍必须严格相等，A→B 串档照旧拒绝（切档必有导航，navigationEpoch 亦会变化）。
 */
/**
 * 首绑定钉住：block/scope 捕获于长连接建立时刻，若那一刻 `profileId` 仍为 null
 * （新建档尚未回填身份），第一次观测到非 null 身份即视为本分析的正式绑定并钉住，
 * 之后凡与该值不同一律拒绝。这样既放过「null → prof-<workflowId>」的合法首绑定，
 * 又不放过「A → B」的串档。
 */
const boundProfileByScope = new WeakMap<AsyncScope, string>();
function profileMatches(scope: AsyncScope, current: string | null): boolean {
  const pinned = boundProfileByScope.get(scope);
  if (pinned !== undefined) return current === pinned;
  if (scope.profileId !== null) return current === scope.profileId;
  if (current === null) return true;
  boundProfileByScope.set(scope, current);
  return true;
}
export function isCurrentNavScope(scope: AsyncScope, opts?: { requireGeneration?: boolean; streamConnection?: boolean }): boolean {
  const s = getWorkbenchStore().getState();
  try { if (profileIsDeleted(s.profileId) || profileIsDeleted(scope.profileId)) return false; } catch { return false; }
  if (
    s.workflowId !== scope.workflowId ||
    s.navigationEpoch !== scope.navigationEpoch ||
    (scope.roundIndex !== undefined && s.roundIndex !== scope.roundIndex && !(opts?.streamConnection && scope.roundIndex === null)) ||
    (!opts?.streamConnection && scope.factRevision !== undefined && s.inputRevision !== scope.factRevision) ||
    (scope.invocationId !== undefined && s.invocationId !== scope.invocationId && !(opts?.streamConnection && scope.invocationId === null))
  ) return false;
  if (
    !profileMatches(scope, s.profileId)
  ) return false;
  if (opts?.requireGeneration === true && scope.generationId !== null && s.generationId !== scope.generationId) return false;
  return true;
}
export function applyAsyncResult<T>(
  scope: AsyncScope,
  apply: () => T,
  opts?: { requireGeneration?: boolean },
): { applied: boolean; value?: T } {
  if (!isCurrentScope(scope, opts)) return { applied: false };
  return { applied: true, value: apply() };
}
let roundViewSequence = 0;
export const nextRoundViewSequence = (): number => ++roundViewSequence;
export const isCurrentRoundViewSequence = (sequence: number): boolean => sequence === roundViewSequence;
export function matchesActiveScope(scope: ActiveScope): boolean {
  const s = getWorkbenchStore().getState();
  return !s.profileDeletionPending && s.phase !== 'closed' && s.profileId === scope.profileId && s.episodeId === scope.episodeId && s.roundIndex === scope.roundIndex && s.workflowId === scope.workflowId && s.inputRevision === scope.factRevision && s.invocationId === scope.invocationId;
}
