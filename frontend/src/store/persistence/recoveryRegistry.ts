import type { RecoverableEncounterSummary, RecoverableEntry } from '../types';
import type { ActiveEncounterSnapshot } from '../../features/workbench/types';
import { readExactScopedEncounter, scopedEncounterKey } from './encounterStorage';

export const RECOVERABLE_INDEX_KEY = 'tcm-next.recoverable-encounters.v1';

export const RECOVERABLE_CLOSED_PREFIX = 'tcm-next.recoverable-closed.v1.';

export function readRecoverableIndex(): { version: 1; entries: RecoverableEntry[] } {
  const raw = localStorage.getItem(RECOVERABLE_INDEX_KEY);
  if (raw === null) return { version: 1, entries: [] };
  const index = JSON.parse(raw);
  if (index?.version !== 1 || !Array.isArray(index.entries)) throw new Error('index_corrupt');
  const seen = new Set<string>();
  for (const e of index.entries) {
    if (!e || typeof e.workflowId !== 'string' || !e.workflowId || seen.has(e.workflowId) ||
        ![e.profileId, e.episodeId, e.sourceEpisodeId].every(id => id === null || typeof id === 'string' && id.length > 0) ||
        !Number.isInteger(e.navigationEpoch) || e.navigationEpoch < 0 ||
        typeof e.scopedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(e.scopedDigest)) throw new Error('index_corrupt');
    seen.add(e.workflowId);
  }
  return index;
}

export function revokeRecoverableEncounter(workflowId: string): boolean {
  try {
    const key = RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(workflowId);
    const raw = JSON.stringify({ version: 1, workflowId, closed: true });
    const existing = localStorage.getItem(key);
    if (existing !== null && existing !== raw) return false;
    localStorage.setItem(key, raw);
    if (localStorage.getItem(key) !== raw) return false;
    const index = readRecoverableIndex();
    const next = JSON.stringify({ version: 1, entries: index.entries.filter(e => e.workflowId !== workflowId) });
    localStorage.setItem(RECOVERABLE_INDEX_KEY, next);
    return localStorage.getItem(RECOVERABLE_INDEX_KEY) === next;
  } catch {
    return false;
  }
}

export async function scopedDigest(raw: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function snapshotSignature(snap: ActiveEncounterSnapshot): string {
  return JSON.stringify(snap, (key, value) => key === 'savedAt' ? undefined : value);
}

/** Verify the previous registration before overwriting; corrupt evidence is never silently re-signed. */
export async function registeredSnapshotIsValid(workflowId: string): Promise<boolean> {
  try {
    if (!readRecoverableIndex().entries.some(entry => entry.workflowId === workflowId)) return true;
    const previous = await inspectRecoverableEncounter(workflowId);
    return previous.status === 'ok' || previous.status === 'closed';
  } catch { return false; }
}

/** Caller holds the navigation lock; only a successful owning save may refresh its registration. */
export async function refreshRegisteredEncounter(workflowId: string): Promise<boolean> {
  try {
    const indexRaw = localStorage.getItem(RECOVERABLE_INDEX_KEY);
    const index = readRecoverableIndex();
    const previous = index.entries.find(entry => entry.workflowId === workflowId);
    if (!previous) return true;
    const closedKey = RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(workflowId);
    // Closed archives are deliberately excluded from recoverable registration.
    if (localStorage.getItem(closedKey) !== null) return true;
    const exact = readExactScopedEncounter(workflowId);
    if (exact.status !== 'ok') return false;
    const snap = exact.snapshot;
    const source = snap.encounterContext?.kind === 'follow_up' ? snap.encounterContext.sourceEpisodeId : null;
    if (snap.phase === 'closed' || snap.profileId !== previous.profileId || source !== previous.sourceEpisodeId) return false;
    const digest = await scopedDigest(exact.raw);
    if (localStorage.getItem(RECOVERABLE_INDEX_KEY) !== indexRaw ||
        localStorage.getItem(scopedEncounterKey(workflowId)) !== exact.raw || localStorage.getItem(closedKey) !== null) return false;
    const entry: RecoverableEntry = { ...previous, episodeId: snap.episodeId,
      navigationEpoch: snap.navigationEpoch ?? 0, scopedDigest: digest };
    const raw = JSON.stringify({ version: 1, entries: index.entries.map(item => item.workflowId === workflowId ? entry : item) });
    localStorage.setItem(RECOVERABLE_INDEX_KEY, raw);
    return localStorage.getItem(RECOVERABLE_INDEX_KEY) === raw;
  } catch { return false; }
}

/** 仅证明本地精确记录一致；不证明未决命令完整、旧页退出或允许编辑恢复。 */
export async function listRecoverableEncounters(profileId: string | null, sourceEpisodeId: string | null): Promise<{
  entries: RecoverableEncounterSummary[];
  warning: string | null;
}> {
  try {
    const index = readRecoverableIndex();
    const entries: RecoverableEncounterSummary[] = [];
    let warning: string | null = null;
    for (const entry of index.entries) {
      if (entry.profileId !== profileId || entry.sourceEpisodeId !== sourceEpisodeId) continue;
      const result = await inspectRecoverableEncounter(entry.workflowId);
      if (result.status === 'closed') continue;
      if (result.status !== 'ok') {
        warning = '部分已保全现场无法核验，原记录已保留。';
        continue;
      }
      entries.push({
        workflowId: entry.workflowId,
        savedAt: result.snapshot.savedAt,
        status: result.snapshot.pendingOperation ? 'pending_operation' : 'verified',
        chiefComplaint: result.snapshot.chiefComplaint,
        step: result.snapshot.step,
      });
    }
    return { entries, warning };
  } catch {
    return { entries: [], warning: '本地现场索引不可核验，未将其解释为空记录。' };
  }
}

/** 隔离读取原语；不作为生产恢复准入或跨标签互斥证明。 */
export async function inspectRecoverableEncounter(workflowId: string): Promise<
  | { status: 'ok'; snapshot: ActiveEncounterSnapshot }
  | { status: 'missing' | 'closed' | 'corrupt' | 'unavailable' }
> {
  let indexRaw: string | null;
  let closedRaw: string | null;
  try {
    indexRaw = localStorage.getItem(RECOVERABLE_INDEX_KEY);
    closedRaw = localStorage.getItem(RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(workflowId));
  } catch {
    return { status: 'unavailable' };
  }
  try {
    readRecoverableIndex();
    if (closedRaw !== null) {
      const tombstone = JSON.parse(closedRaw);
      return tombstone?.version === 1 && tombstone.workflowId === workflowId && tombstone.closed === true
        ? { status: 'closed' } : { status: 'corrupt' };
    }
    if (indexRaw === null) return { status: 'missing' };
    const index = JSON.parse(indexRaw);
    if (index?.version !== 1 || !Array.isArray(index.entries)) return { status: 'corrupt' };
    const entries = index.entries.filter((entry: RecoverableEntry) => entry?.workflowId === workflowId);
    if (entries.length === 0) return { status: 'missing' };
    if (entries.length !== 1) return { status: 'corrupt' };
    const entry = entries[0] as RecoverableEntry;
    const exact = readExactScopedEncounter(workflowId);
    if (exact.status !== 'ok') return exact;
    const snap = exact.snapshot;
    const context = snap.encounterContext;
    if (!context) return { status: 'corrupt' };
    const source = context.kind === 'follow_up' ? context.sourceEpisodeId : null;
    if (snap.phase === 'closed' || snap.profileId !== entry.profileId || snap.episodeId !== entry.episodeId ||
        source !== entry.sourceEpisodeId || snap.navigationEpoch !== entry.navigationEpoch ||
        !/^[a-f0-9]{64}$/.test(entry.scopedDigest)) return { status: 'corrupt' };
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(exact.raw));
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return digest === entry.scopedDigest ? { status: 'ok', snapshot: snap } : { status: 'corrupt' };
  } catch (error) {
    return { status: error instanceof SyntaxError || error instanceof TypeError ? 'corrupt' : 'unavailable' };
  }
}
