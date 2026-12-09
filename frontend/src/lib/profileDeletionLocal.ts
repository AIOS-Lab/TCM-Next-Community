/** 持久本机屏障；只写已确认发送的目标身份，不保存健康正文。 */
export const DELETED_PROFILE_PREFIX = 'tcm-next.profile-deletion.v1.';
export const PROFILE_DELETION_EVENT = 'tcm-profile-deletion';
export function profileIsDeleted(pid: string | null | undefined): boolean {
  return !!pid && localStorage.getItem(DELETED_PROFILE_PREFIX + encodeURIComponent(pid)) !== null;
}
export function assertProfileWritable(pid: string | null | undefined) {
  if (profileIsDeleted(pid)) throw new Error('该档案正在删除或已删除，旧现场不可写回');
}
export function assertLocalValueWritable(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  for (const key of ['profile_id', 'profileId']) if (typeof row[key] === 'string') assertProfileWritable(row[key] as string);
  for (const child of Object.values(row)) if (child && typeof child === 'object') assertLocalValueWritable(child);
}
export interface LocalProfileDeletion { profile_id: string; command_id: string; state: 'pending' | 'deleted' }
export function readProfileDeletion(pid: string): LocalProfileDeletion | null {
  const raw = localStorage.getItem(DELETED_PROFILE_PREFIX + encodeURIComponent(pid));
  if (raw === null) return null;
  const value = JSON.parse(raw);
  if (value?.profile_id !== pid || typeof value.command_id !== 'string' || !value.command_id || !['pending', 'deleted'].includes(value.state)) throw new Error('本机删除屏障不可核验');
  return value;
}
function mark(pid: string, commandId: string, state: LocalProfileDeletion['state']) {
  const key = DELETED_PROFILE_PREFIX + encodeURIComponent(pid);
  const old = readProfileDeletion(pid);
  if (old && old.command_id !== commandId) throw new Error('本机删除命令冲突');
  if (old?.state === 'deleted' && state === 'pending') return;
  const raw = JSON.stringify({ profile_id: pid, command_id: commandId, state });
  if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('本机删除屏障回读失败');
  window.dispatchEvent(new CustomEvent(PROFILE_DELETION_EVENT, { detail: pid }));
}
export const markProfileDeletionPending = (pid: string, commandId: string) => mark(pid, commandId, 'pending');
export const markProfileDeleted = (pid: string, commandId: string) => mark(pid, commandId, 'deleted');
/** Only an authenticated, original-command zero-intent rejection may call this. */
export function releaseUnacceptedProfileDeletion(pid: string, commandId: string) {
  const old = readProfileDeletion(pid);
  if (old && (old.state !== 'pending' || old.command_id !== commandId)) throw new Error('本机删除屏障不可解除');
  const key = DELETED_PROFILE_PREFIX + encodeURIComponent(pid);
  localStorage.removeItem(key);
  if (localStorage.getItem(key) !== null) throw new Error('本机未受理屏障解除未确认');
  window.dispatchEvent(new CustomEvent(PROFILE_DELETION_EVENT, { detail: pid }));
}

export const PROFILE_CLEANUP_ACK_PREFIX = 'tcm-next.profile-cleanup-ack.v1.';
// A copied/restored sessionStorage is not proof of this Document's cleanup.
// Keep the identity in this module instance only; refresh requires local recheck.
let documentId: string | undefined;
function currentDocumentId(): string {
  return documentId ??= crypto.randomUUID();
}
export function recordProfileCleanup(pid: string, commandId: string, status: 'complete' | 'failed') {
  const tab = currentDocumentId();
  const key = PROFILE_CLEANUP_ACK_PREFIX + encodeURIComponent(pid) + '.' + encodeURIComponent(commandId) + '.' + tab;
  const raw = JSON.stringify({ profile_id: pid, command_id: commandId, tab_id: tab, status });
  localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('本标签清理回执未可靠保存');
}

export function hasProfileCleanupReceipt(pid: string, commandId: string): boolean {
  const tab = currentDocumentId();
  const key = PROFILE_CLEANUP_ACK_PREFIX + encodeURIComponent(pid) + '.' + encodeURIComponent(commandId) + '.' + tab;
  const raw = localStorage.getItem(key);
  if (raw === null) return false;
  const value = JSON.parse(raw);
  if (value.profile_id !== pid || value.command_id !== commandId || value.tab_id !== tab || !['complete', 'failed'].includes(value.status)) throw new Error('本标签清理回执不可核验');
  return value.status === 'complete';
}

/**
 * 设备级收尾事实：本机记录已经清完，刷新或换标签都不该再被当成待办。
 * 与按 Document 隔离的 `hasProfileCleanupReceipt` 分工不同：后者证明“这个标签页
 * 自己清过”，用于 sessionStorage 归属确认；前者证明“这台机器的显式记录已清”，
 * 决定健康档案中心是否还要提示续办。删除屏障本身继续保留，不随收尾消失。
 */
export const CLEANUP_DONE_PREFIX = 'tcm-next.profile-cleanup-done.v1.';
export function markProfileCleanupDone(pid: string, commandId: string) {
  const key = CLEANUP_DONE_PREFIX + encodeURIComponent(pid);
  const raw = JSON.stringify({ profile_id: pid, command_id: commandId });
  if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
  if (localStorage.getItem(key) !== raw) throw new Error('本机收尾完成标记未可靠保存');
}
export function hasProfileCleanupDone(pid: string, commandId: string): boolean {
  const raw = localStorage.getItem(CLEANUP_DONE_PREFIX + encodeURIComponent(pid));
  if (raw === null) return false;
  try {
    const value = JSON.parse(raw);
    return value?.profile_id === pid && value?.command_id === commandId;
  } catch { return false; }
}

/** Reachable tabs clean their own sessionStorage; closed/offline tabs remain unconfirmed. */
export function registerProfileDeletionCleanup(clean: (record: LocalProfileDeletion) => Promise<void>) {
  if (typeof window === 'undefined') return;
  window.addEventListener('storage', event => {
    if (!event.key?.startsWith(DELETED_PROFILE_PREFIX) || !event.newValue) return;
    let value: LocalProfileDeletion;
    try { value = readProfileDeletion(decodeURIComponent(event.key.slice(DELETED_PROFILE_PREFIX.length)))!; }
    catch { return; } // Presence still fences writes; corrupt records cannot authorize cleanup.
    if (value?.state !== 'deleted') return;
    void clean(value).catch(() => { try { recordProfileCleanup(value.profile_id, value.command_id, 'failed'); } catch { /* no success acknowledgement */ } });
  });
}
