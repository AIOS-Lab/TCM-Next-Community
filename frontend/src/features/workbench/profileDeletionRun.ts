import { useEffect, useState } from 'react';
import { sampleRequest } from '../../api/feedback';
import { withIntentNavigationLock } from '../../lib/intentNavigationLock';
import {
  DELETED_PROFILE_PREFIX,
  PROFILE_DELETION_EVENT,
  hasProfileCleanupDone,
  hasProfileCleanupReceipt,
  markProfileCleanupDone,
  markProfileDeleted,
  markProfileDeletionPending,
  readProfileDeletion,
  recordProfileCleanup,
  releaseUnacceptedProfileDeletion,
} from '../../lib/profileDeletionLocal';
import { FEEDBACK_CREATE_INTENT_KEY, purgeFeedbackProfile, inspectLocalOperationIntents } from '../../lib/feedbackLocal';
import { purgeAssemblyProfile } from './assemblyCommand';
import { CONFIRM_INTENT_KEY } from '../../lib/confirmIntent';
import { PROFILE_CREATE_INTENT_KEY } from '../../lib/profileCreateIntent';
import { purgeWorkbenchProfile, useWorkbenchStore } from '../../store/useWorkbenchStore';

export interface DeletionTarget {
  profile_id: string;
  name: string;
  version?: number;
  /** 列表行已有的业务字段：用于确认卡首帧即可显示，不必等待任何请求。 */
  gender?: string | null;
  age?: number | string | null;
  birth_year?: number | null;
  created_at?: number | string | null;
}
export interface DeletionPreview {
  profile_id: string;
  profile_name: string;
  profile_version: number;
  preview_id: string;
  inventory_digest: string;
  episode_count: number;
  total_count: number;
  deletes: string[];
  retains: string[];
  rebuilds?: string[];
  irreversible: boolean;
}
export interface DeletionRequest {
  command_id: string;
  expected_version: number;
  preview_id: string;
  inventory_digest: string;
  confirmation: string;
}
export interface DeletionIntent {
  profile_id: string;
  name: string;
  request: DeletionRequest;
  server_deleted: boolean;
  rejection?: {
    profile_id: string;
    command_id: string;
    no_deletion_intent: true;
    status: number;
    code: string;
  };
}
export interface DeletionOutcome {
  profile_id: string;
  command_id: string;
  state: string;
  result: string;
}
export interface DeletionJob {
  profile_id: string;
  command_id: string;
  state: 'running' | 'succeeded' | 'failed';
  server_deleted: boolean;
  error?: string;
}
export interface DeletionRunResult {
  status: 'deleted' | 'cleanup_failed' | 'failed';
  intent?: DeletionIntent;
  error?: Error;
  server_deleted: boolean;
}

const intentKey = (pid: string) => 'tcm-next.profile-delete-intent.v1.' + encodeURIComponent(pid);
export const PROFILE_DELETION_JOB_EVENT = 'tcm-profile-deletion-job';
const jobs = new Map<string, { job: DeletionJob; promise: Promise<DeletionRunResult> }>();
// 仅本次成功落盘返回的对象可证明尚未由本调用发送；不持久化此凭证。
const freshIntents = new WeakSet<DeletionIntent>();

function emitJob(pid: string) {
  window.dispatchEvent(new CustomEvent(PROFILE_DELETION_JOB_EVENT, { detail: pid }));
}

function saveIntent(intent: DeletionIntent) {
  const raw = JSON.stringify(intent);
  const key = intentKey(intent.profile_id);
  localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('删除原命令未可靠保存，请保留现场');
}

export function readProfileDeletionIntent(pid: string): DeletionIntent | null {
  const raw = localStorage.getItem(intentKey(pid));
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (value.profile_id !== pid || typeof value.name !== 'string' || typeof value.server_deleted !== 'boolean' ||
      typeof value.request?.command_id !== 'string' || typeof value.request?.preview_id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.request?.inventory_digest || '') || typeof value.request?.confirmation !== 'string' ||
      !Number.isInteger(value.request?.expected_version)) throw new Error('删除原命令损坏，保留供核验');
  if (value.rejection && (value.server_deleted || value.rejection.profile_id !== pid || value.rejection.command_id !== value.request.command_id || value.rejection.no_deletion_intent !== true || ![404, 409, 422, 503].includes(value.rejection.status) || typeof value.rejection.code !== 'string')) throw new Error('删除未受理证明不可核验');
  return value;
}

// React 开发模式会重复挂载 effect；预览是只读但仍会扫描全库，必须共享同一在途请求，
// 否则两次预览被服务端串行执行，删除入口会平白等待双倍时间。
const pendingPreviews = new Map<string, Promise<DeletionPreview>>();
export async function previewProfileDeletion(profileId: string, version: unknown): Promise<DeletionPreview> {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new Error('重新读取后仍无法确认档案版本，暂不能删除');
  }
  const key = profileId + ':' + String(version);
  const existing = pendingPreviews.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const value = await sampleRequest<DeletionPreview>(`/profiles/${encodeURIComponent(profileId)}/delete-preview`, { expected_version: version }, 'POST', true);
    if (!value || value.profile_id !== profileId || value.profile_version !== version || value.irreversible !== true ||
        typeof value.preview_id !== 'string' || !/^[a-f0-9]{64}$/.test(value.inventory_digest) || !Array.isArray(value.deletes) || !Array.isArray(value.retains) ||
        (value.rebuilds !== undefined && (!Array.isArray(value.rebuilds) || value.rebuilds.some(item => typeof item !== 'string')))) throw new Error('档案信息读取失败，删除未开启');
    return value;
  })();
  pendingPreviews.set(key, promise);
  try {
    return await promise;
  } finally {
    if (pendingPreviews.get(key) === promise) pendingPreviews.delete(key);
  }
}

export function pendingProfileDeletes(): DeletionTarget[] {
  const targets = Object.keys(localStorage).filter(key => key.startsWith('tcm-next.profile-delete-intent.v1.')).map(key => {
    const pid = decodeURIComponent(key.slice('tcm-next.profile-delete-intent.v1.'.length));
    const intent = readProfileDeletionIntent(pid);
    if (!intent) throw new Error('删除续办记录不可核验');
    if (intent.server_deleted || readProfileDeletion(pid)?.state === 'deleted') return null;
    return { profile_id: pid, name: intent.name, version: intent.request.expected_version };
  });
  return targets.filter((target): target is NonNullable<typeof target> => target !== null);
}

/**
 * 确认后的唯一写入口：先把原命令与本机屏障可靠落盘，再允许 UI 隐藏档案。
 * 这是“后台删除”的安全边界；落盘失败必须留在确认框内，不得假装已受理。
 */
export async function acceptProfileDeletion(target: DeletionTarget, preview: DeletionPreview, confirmation: string, presetCommandId?: string): Promise<DeletionIntent> {
  if (!preview || preview.profile_id !== target.profile_id) throw new Error('档案信息与目标不一致，尚未删除');
  if (confirmation !== preview.profile_name + '删除档案') throw new Error('确认短语与档案姓名不一致，尚未发送删除');
  return withIntentNavigationLock(async () => {
    const old = readProfileDeletionIntent(target.profile_id);
    if (old) throw new Error('另一窗口已登记删除原命令，请重新打开');
    if ((await inspectLocalOperationIntents({ profileIds: [target.profile_id] })).status !== 'clear') throw new Error('存在未决操作或本机记录不可核验，尚未发送删除');
    const intent: DeletionIntent = {
      profile_id: target.profile_id,
      name: preview.profile_name,
      server_deleted: false,
      request: {
        command_id: presetCommandId || crypto.randomUUID(),
        expected_version: preview.profile_version,
        preview_id: preview.preview_id,
        inventory_digest: preview.inventory_digest,
        confirmation,
      },
    };
    saveIntent(intent);
    markProfileDeletionPending(intent.profile_id, intent.request.command_id);
    freshIntents.add(intent);
    return intent;
  });
}

export async function discardRejectedProfileDeletion(pid: string, commandId: string) {
  await withIntentNavigationLock(() => {
    const old = readProfileDeletionIntent(pid);
    if (!old?.rejection || old.request.command_id !== commandId) throw new Error('原命令未受理证明不可核验');
    releaseUnacceptedProfileDeletion(old.profile_id, old.request.command_id);
    localStorage.removeItem(intentKey(old.profile_id));
    if (localStorage.getItem(intentKey(old.profile_id)) !== null) throw new Error('原拒绝意图清除未确认');
  });
}

export async function cleanDeletedProfile(intent: Pick<DeletionIntent, 'profile_id'> & { request: Pick<DeletionRequest, 'command_id'> }, options: { wait?: boolean; silent?: boolean } = {}) {
  await withIntentNavigationLock(async () => {
    markProfileDeleted(intent.profile_id, intent.request.command_id);
    purgeAssemblyProfile(intent.profile_id);
    await purgeFeedbackProfile(intent.profile_id);
    const candidates: [string, (v: any) => unknown][] = [
      [CONFIRM_INTENT_KEY, v => v.scope?.profile_id],
      [PROFILE_CREATE_INTENT_KEY, v => v.response_body?.profile?.profile_id],
      [FEEDBACK_CREATE_INTENT_KEY, v => v.profile_id],
    ];
    for (const [key, owner] of candidates) {
      const raw = localStorage.getItem(key);
      if (raw !== null && owner(JSON.parse(raw)) === intent.profile_id) {
        localStorage.removeItem(key);
        if (localStorage.getItem(key) !== null) throw new Error('本机操作意图清理回读失败');
      }
    }
    purgeWorkbenchProfile(intent.profile_id);
    localStorage.removeItem(intentKey(intent.profile_id));
    if (localStorage.getItem(intentKey(intent.profile_id)) !== null) throw new Error('本机删除收尾未完成');
    recordProfileCleanup(intent.profile_id, intent.request.command_id, 'complete');
    // 设备级收尾事实必须在本标签回执之后落盘：回执证明本标签完成，完成标记
    // 让刷新后的新 Document 不再把同一档案重新列为待办。
    markProfileCleanupDone(intent.profile_id, intent.request.command_id);
    if (!options.silent) useWorkbenchStore.setState({ profileDeletionNotice: '服务端档案已删除，本标签已清理；其他设备与备份副本未确认。' });
  }, options);
}

function classifyRejection(error: any, original: DeletionIntent): DeletionIntent | null {
  const body = error?.body || {};
  if (body.no_deletion_intent !== true || body.profile_id !== original.profile_id ||
      body.command_id !== original.request.command_id || ![404, 409, 422, 503].includes(error?.status || 0) ||
      typeof error?.code !== 'string') return null;
  return {
    ...original,
    rejection: {
      profile_id: original.profile_id,
      command_id: original.request.command_id,
      no_deletion_intent: true,
      status: error.status,
      code: error.code,
    },
  };
}

/**
 * 后台继续原删除命令。函数不走组件生命周期：调用方可以在返回 Promise 前
 * 立即关闭弹窗并从列表隐藏档案；失败仍以同一 command_id 保留续办依据。
 */
export async function completeProfileDeletion(intent: DeletionIntent): Promise<DeletionRunResult> {
  let original = intent;
  let serverDeleted = original.server_deleted;
  // 一次性消费，失败或重复调用均须先查询；跨重启不会保留此凭证。
  const fresh = freshIntents.delete(intent);
  try {
    if (!serverDeleted && !fresh) {
      // 404 不是零受理证明；recovery_verification_required 表示服务端无法证明
      // 进度。两者都必须原样重放原命令，因此这里只吸收，不把入口挡死。
      try {
        const status = await sampleRequest<DeletionOutcome>(`/profiles/${encodeURIComponent(original.profile_id)}/delete-commands/${encodeURIComponent(original.request.command_id)}`, undefined, 'GET', true);
        if (status.profile_id !== original.profile_id || status.command_id !== original.request.command_id) throw new Error('删除状态身份不一致');
        if (status.state === 'deleted') {
          original = { ...original, server_deleted: true };
          serverDeleted = true;
          await withIntentNavigationLock(() => saveIntent(original));
        }
      } catch (error) {
        const { status, code } = error as { status?: number; code?: string };
        if (status !== 404 && code !== 'recovery_verification_required') throw error;
      }
    }
    if (!serverDeleted) {
      const result = await sampleRequest<DeletionOutcome>(`/profiles/${encodeURIComponent(original.profile_id)}/delete`, original.request, 'POST', true);
      if (!['deleted', 'idempotent_replay'].includes(result.result) || result.profile_id !== original.profile_id ||
          result.command_id !== original.request.command_id || result.state !== 'deleted') {
        throw new Error('服务端未确认完整删除，原命令保留供续办');
      }
      original = { ...original, server_deleted: true };
      serverDeleted = true;
      await withIntentNavigationLock(() => saveIntent(original));
    }
    await cleanDeletedProfile(original);
    window.dispatchEvent(new Event('tcm-profile-list-changed'));
    return { status: 'deleted', intent: original, server_deleted: true };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    let latest = original;
    const rejected = classifyRejection(error, original);
    if (rejected) {
      try {
        latest = rejected;
        await withIntentNavigationLock(() => saveIntent(rejected));
      } catch { /* An unpersisted rejection cannot authorize release. */ }
    }
    const marker = (() => {
      try { return readProfileDeletion(original.profile_id); } catch { return null; }
    })();
    if (serverDeleted || (marker?.state === 'deleted' && marker.command_id === original.request.command_id)) {
      console.warn('已删除档案的本地收尾未完成', failure);
      useWorkbenchStore.setState({ profileDeletionNotice: '档案已删除。' });
      window.dispatchEvent(new Event('tcm-profile-list-changed'));
      return { status: 'cleanup_failed', intent: latest, error: failure, server_deleted: true };
    }
    useWorkbenchStore.setState({
      profileDeletionNotice: latest.rejection
        ? '此次删除未受理，原现场保留；请在健康档案中心重新确认删除。'
        : '后台删除未完成；原命令已保留，请在健康档案中心核验并续办。',
    });
    window.dispatchEvent(new Event('tcm-profile-list-changed'));
    return { status: 'failed', intent: latest, error: failure, server_deleted: false };
  }
}

export function profileDeletionJob(pid: string): DeletionJob | null {
  return jobs.get(pid)?.job ?? null;
}

export function startProfileDeletionInBackground(intent: DeletionIntent): Promise<DeletionRunResult> {
  // 只有真正在途的同一档案任务需要合并；终态任务不缓存解释结果。
  // 同一 command_id 的重放必须重新由服务端裁决，避免陈旧成功回执冒充新请求。
  if (jobs.get(intent.profile_id)?.job.state === 'running') {
    const current = jobs.get(intent.profile_id)!;
    if (current.job.command_id === intent.request.command_id) return current.promise;
    return Promise.resolve({
      status: 'failed', intent, server_deleted: current.job.server_deleted,
      error: new Error('该档案已有删除任务正在后台处理，请等待完成'),
    });
  }
  const job: DeletionJob = {
    profile_id: intent.profile_id,
    command_id: intent.request.command_id,
    state: 'running',
    server_deleted: intent.server_deleted,
  };
  const promise = completeProfileDeletion(intent).then(result => {
    job.state = result.status === 'deleted' ? 'succeeded' : 'failed';
    job.server_deleted = result.server_deleted;
    job.error = result.error?.message;
    emitJob(intent.profile_id);
    return result;
  }).catch(error => {
    job.state = 'failed';
    job.error = error instanceof Error ? error.message : String(error);
    emitJob(intent.profile_id);
    return { status: 'failed' as const, intent, error: error instanceof Error ? error : new Error(String(error)), server_deleted: false };
  });
  jobs.set(intent.profile_id, { job, promise });
  emitJob(intent.profile_id);
  return promise;
}

export interface DeletionBlocker {
  command_id: string;
  state: string;
  completed_count: number;
  total_count: number;
  progress_revision: number;
  can_release: boolean;
  can_resume: boolean;
}

/** 只有服务端给出可核验的阻塞说明时才允许恢复动作；其余一律按普通失败处理。 */
export function blockerFromError(value: unknown): DeletionBlocker | null {
  const error = value as { status?: number; code?: string; body?: { blocker?: DeletionBlocker } };
  if (error?.status !== 409 || error?.code !== 'deleting') return null;
  const b = error.body?.blocker;
  if (!b || typeof b.command_id !== 'string' || typeof b.state !== 'string' ||
      !Number.isInteger(b.completed_count) || !Number.isInteger(b.total_count) || b.completed_count < 0 ||
      b.completed_count > b.total_count || typeof b.can_release !== 'boolean' || typeof b.can_resume !== 'boolean') return null;
  return b;
}

// 阻塞只在真正尝试删除时才会出现；记在本标签存储里，下次打开确认卡直接给恢复入口，
// 避免为了提前发现阻塞而在每次打开确认卡时触发一次全库核验。
const BLOCKER_PREFIX = 'tcm-next.profile-deletion-blocker.v1.';
export function rememberDeletionBlocker(pid: string, blocker: DeletionBlocker) {
  sessionStorage.setItem(BLOCKER_PREFIX + encodeURIComponent(pid), JSON.stringify(blocker));
}
export function readDeletionBlocker(pid: string): DeletionBlocker | null {
  const raw = sessionStorage.getItem(BLOCKER_PREFIX + encodeURIComponent(pid));
  if (raw === null) return null;
  try {
    return blockerFromError({ status: 409, code: 'deleting', body: { blocker: JSON.parse(raw) } });
  } catch { return null; }
}
export function clearDeletionBlocker(pid: string) {
  sessionStorage.removeItem(BLOCKER_PREFIX + encodeURIComponent(pid));
}

interface DeletionQueueItem {
  target: DeletionTarget;
  command_id: string;
  promise: Promise<DeletionRunResult>;
  resolve: (result: DeletionRunResult) => void;
}

// 服务端删除持全局存储锁，本机意图门禁也会把任何在途删除视为未决。
// 因此多个档案的删除必须逐项提交：确认可以随时发生，执行严格串行。
const deletionQueue: DeletionQueueItem[] = [];
let queueDraining = false;

function queueFailure(error: unknown): DeletionRunResult {
  return {
    status: 'failed',
    error: error instanceof Error ? error : new Error(String(error)),
    server_deleted: false,
  };
}

/** 完整命令已落盘时返回 true；记录损坏按“已落盘”处理，宁可保留屏障也不重新露出。 */
function intentPersisted(pid: string): boolean {
  try { return readProfileDeletionIntent(pid) !== null; } catch { return true; }
}

async function runQueuedDeletion(item: DeletionQueueItem): Promise<DeletionRunResult> {
  const { target, command_id: commandId } = item;
  try {
    const pending = readProfileDeletionIntent(target.profile_id);
    if (pending) return await startProfileDeletionInBackground(pending);
    // 用服务端当前列表版本核验；确认卡上的版本可能缺失或已过时。
    const rows = await sampleRequest<Array<{ profile_id: string; version?: unknown }>>('/profiles');
    const row = rows.find(value => value.profile_id === target.profile_id);
    if (!row) throw new Error('档案已不在列表中，无需删除');
    const preview = await previewProfileDeletion(row.profile_id, row.version);
    const intent = await acceptProfileDeletion(
      { ...target, name: preview.profile_name, version: preview.profile_version },
      preview,
      preview.profile_name + '删除档案',
      commandId,
    );
    const outcome = await startProfileDeletionInBackground(intent);
    if (outcome.status === 'deleted') clearDeletionBlocker(target.profile_id);
    return outcome;
  } catch (error) {
    const blocked = blockerFromError(error);
    if (blocked) rememberDeletionBlocker(target.profile_id, blocked);
    // 仅当完整命令尚未落盘时才解除屏障：让档案回到列表，操作者可再次删除。
    // 已落盘的命令保持屏障与续办入口，不允许把半删状态重新露出。
    if (!intentPersisted(target.profile_id)) {
      try { releaseUnacceptedProfileDeletion(target.profile_id, commandId); } catch { /* 屏障不可解除时保持原样，交由续办入口 */ }
      useWorkbenchStore.setState({
        profileDeletionNotice: `「${target.name}」未删除：${error instanceof Error ? error.message : '后台核验未通过'}；档案已回到列表，可再次删除。`,
      });
      window.dispatchEvent(new Event('tcm-profile-list-changed'));
    }
    return queueFailure(error);
  }
}

async function drainDeletionQueue() {
  if (queueDraining) return;
  queueDraining = true;
  try {
    while (deletionQueue.length) {
      const item = deletionQueue.shift()!;
      let result: DeletionRunResult;
      try { result = await runQueuedDeletion(item); }
      catch (error) { result = queueFailure(error); }
      item.resolve(result);
    }
  } finally {
    queueDraining = false;
  }
}

/**
 * 确认删除的唯一入口：先写本机屏障让档案立即从界面撤下，再把整个流程
 * （核验 → 落盘完整命令 → 删除 → 本机清理）排入队列。
 * 入队同步完成，因此连续确认多个档案不会被前一个的执行阻塞。
 */
export function enqueueProfileDeletion(target: DeletionTarget): Promise<DeletionRunResult> {
  const waiting = deletionQueue.find(item => item.target.profile_id === target.profile_id);
  if (waiting) return waiting.promise;
  const commandId = crypto.randomUUID();
  markProfileDeletionPending(target.profile_id, commandId);
  let resolve!: (result: DeletionRunResult) => void;
  const promise = new Promise<DeletionRunResult>(done => { resolve = done; });
  deletionQueue.push({ target, command_id: commandId, promise, resolve });
  void drainDeletionQueue();
  return promise;
}

const localCleanupInFlight = new Set<string>();

/** Reconcile verified deletions without presenting a second confirmation or issuing a DELETE. */
function reconcileDeletedProfiles() {
  const keys = Object.keys(localStorage);
  const intentPrefix = intentKey('');
  const ids = new Set(keys.flatMap(key => {
    const prefix = key.startsWith(DELETED_PROFILE_PREFIX) ? DELETED_PROFILE_PREFIX :
      key.startsWith(intentPrefix) ? intentPrefix : null;
    if (!prefix) return [];
    try { return [decodeURIComponent(key.slice(prefix.length))]; } catch { return []; }
  }));
  for (const pid of ids) {
    if (localCleanupInFlight.has(pid) || profileDeletionJob(pid)?.state === 'running') continue;
    try {
      const marker = readProfileDeletion(pid);
      const intent = readProfileDeletionIntent(pid);
      const verifiedCid = marker?.state === 'deleted' ? marker.command_id :
        intent?.server_deleted ? intent.request.command_id : null;
      const unverified = !verifiedCid && intent?.server_deleted === false && !intent.rejection ? intent : null;
      const cid = verifiedCid ?? unverified?.request.command_id;
      if (!cid || (intent && intent.request.command_id !== cid) ||
          (hasProfileCleanupReceipt(pid, cid) && hasProfileCleanupDone(pid, cid))) continue;
      localCleanupInFlight.add(pid);
      void (async () => {
        if (unverified) {
          const status = await sampleRequest<DeletionOutcome>(`/profiles/${encodeURIComponent(pid)}/delete-commands/${encodeURIComponent(cid)}`, undefined, 'GET', true).catch(() => null);
          if (status?.state !== 'deleted' || status.profile_id !== pid || status.command_id !== cid) return;
          const current = readProfileDeletionIntent(pid);
          if (current?.request.command_id !== cid || current.rejection || profileDeletionJob(pid)?.state === 'running') return;
        }
        await cleanDeletedProfile({ profile_id: pid, request: { command_id: cid } }, { wait: true, silent: true });
        if (unverified) window.dispatchEvent(new Event('tcm-profile-list-changed'));
      })()
        .catch(error => console.warn('已删除档案的本地收尾未完成', error))
        .finally(() => localCleanupInFlight.delete(pid));
    } catch (error) {
      console.warn('已删除档案的本地收尾凭证无法读取', error);
    }
  }
}

export function useProfileDeletionRevision(): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const bump = (event?: Event) => {
      if (event instanceof StorageEvent && event.key &&
          !event.key.startsWith(DELETED_PROFILE_PREFIX) &&
          !event.key.startsWith('tcm-next.profile-delete-intent.v1.') &&
          !event.key.startsWith('tcm-next.profile-cleanup-ack.v1.')) return;
      setRevision(value => value + 1);
      if ((event instanceof StorageEvent && event.key?.startsWith(DELETED_PROFILE_PREFIX)) ||
          (event instanceof CustomEvent && event.type === PROFILE_DELETION_JOB_EVENT &&
            profileDeletionJob(event.detail)?.state === 'failed' && profileDeletionJob(event.detail)?.server_deleted)) {
        reconcileDeletedProfiles();
      }
    };
    reconcileDeletedProfiles();
    window.addEventListener(PROFILE_DELETION_EVENT, bump as EventListener);
    window.addEventListener(PROFILE_DELETION_JOB_EVENT, bump as EventListener);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(PROFILE_DELETION_EVENT, bump as EventListener);
      window.removeEventListener(PROFILE_DELETION_JOB_EVENT, bump as EventListener);
      window.removeEventListener('storage', bump);
    };
  }, []);
  return revision;
}
