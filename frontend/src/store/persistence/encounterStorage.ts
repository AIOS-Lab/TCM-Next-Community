import type { ActiveEncounterSnapshot, PendingDraftRecord, PendingDraftSummary } from '../../features/workbench/types';
import { readJson } from './preferences';
import { isPlainObject, migrateSnapshot, snapshotHasContent } from '../projections/snapshots';
import { profileIsDeleted } from '../../lib/profileDeletionLocal';

export const ACTIVE_ENCOUNTER_KEY = 'tcm-next.activeEncounter.v1';

export const PENDING_DRAFTS_KEY = 'tcm-next.pendingDrafts.v1';

/** 草稿架条目上限：超出时淘汰最旧条目，避免 localStorage 无界增长 */
export const PENDING_DRAFT_LIMIT = 20;

/** 快照写入节流间隔（ms）：避免每次按键都写盘（R3-1 §2.5 第 2 步） */
export const ACTIVE_ENCOUNTER_WRITE_INTERVAL_MS = 400;

/** 读取待决断草稿记录（含完整快照）；每条独立判定并内存升级到 v4 */
export function readPendingDraftRecords(): PendingDraftRecord[] {
  const raw = readJson(PENDING_DRAFTS_KEY);
  if (!Array.isArray(raw)) return [];
  const out: PendingDraftRecord[] = [];
  for (const it of raw) {
    if (!isPlainObject(it)) continue;
    if (typeof it.workflowId !== 'string' || !it.workflowId) continue;
    const snap = migrateSnapshot(it.snapshot);
    if (!snap || profileIsDeleted(snap.profileId) || !snapshotHasContent(snap)) continue;
    out.push({ ...(it as unknown as PendingDraftRecord), snapshot: snap });
  }
  return out;
}

/** 草稿架展示用的摘要列表（剔除快照体积） */
export function readPendingDrafts(): PendingDraftSummary[] {
  return readPendingDraftRecords().map(({ snapshot: _snapshot, ...summary }) => summary);
}

export function scopedEncounterKey(workflowId: string): string {
  return `${ACTIVE_ENCOUNTER_KEY}.${workflowId}`;
}

/** 精确读取指定现场；不回退全局键，也不把读取失败或损坏当作不存在。 */
export function readExactScopedEncounter(workflowId: string):
  | { status: 'ok'; snapshot: ActiveEncounterSnapshot; raw: string }
  | { status: 'missing' | 'corrupt' | 'unavailable' } {
  let raw: string | null;
  try {
    raw = localStorage.getItem(scopedEncounterKey(workflowId));
  } catch {
    return { status: 'unavailable' };
  }
  if (raw === null) return { status: 'missing' };
  try {
    const snapshot = migrateSnapshot(JSON.parse(raw));
    if (!snapshot || snapshot.workflowId !== workflowId) return { status: 'corrupt' };
    return { status: 'ok', snapshot, raw };
  } catch {
    return { status: 'corrupt' };
  }
}

/** 读取活跃分析快照：先 scoped 键，无结果回退全局键（合同 §3.4） */
export function readActiveEncounter(workflowId?: string): ActiveEncounterSnapshot | null {
  let raw: unknown = null;
  if (workflowId) {
    raw = readJson(scopedEncounterKey(workflowId));
    const scoped = migrateSnapshot(raw);
    if (scoped && !profileIsDeleted(scoped.profileId)) return scoped;
  }
  const current = migrateSnapshot(readJson(ACTIVE_ENCOUNTER_KEY));
  return current && !profileIsDeleted(current.profileId) ? current : null;
}
