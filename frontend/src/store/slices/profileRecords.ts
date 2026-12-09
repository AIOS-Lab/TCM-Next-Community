import { withIntentNavigationLock } from '../../lib/intentNavigationLock';
import { genWorkflowId } from '../../lib/id';
import type { EncounterTarget, RecordSelection, SwitchResult } from '../../features/workbench/types';
import { RECORD_VIEW_KEY, safeRemoveItem } from '../persistence/preferences';
import type { WorkbenchState } from '../types';
import { ACTIVE_ENCOUNTER_KEY, readPendingDrafts, scopedEncounterKey } from '../persistence/encounterStorage';
import { revokeRecoverableEncounter, snapshotSignature } from '../persistence/recoveryRegistry';
import { snapshotFromState } from '../projections/snapshots';
import type { StateCreator } from 'zustand';
import { nextRecordSelectionId } from '../runtime/asyncScope';
import { pureStatePatch, localIntentGateAllows, requestEncounterUnderLock } from '../runtime/encounterTransactions';

const initialWorkflowId = genWorkflowId();

export const createProfileRecordsSlice = ((set, get) => ({
  recordSelection: null,
  recordSelectionNotice: null,
  openProfileRecord: (profileId, profileInput = {}, options = {}) => {
    const selection: RecordSelection = { profileId, profileInput: { ...profileInput },
      tab: options.tab ?? 'current', ...options, selectionId: nextRecordSelectionId() };
    let notice: string | null = null;
    try {
      const raw = JSON.stringify({ version: 1, profileId, tab: selection.tab,
        ...(selection.workflowId ? { workflowId: selection.workflowId } : {}),
        ...(selection.episodeId ? { episodeId: selection.episodeId } : {}) });
      localStorage.setItem(RECORD_VIEW_KEY, raw);
      if (localStorage.getItem(RECORD_VIEW_KEY) !== raw) throw new Error('readback');
    } catch { notice = '已载入查看；本机未能记住此次选择，刷新后请重新选择。原记录未改动。'; }
    set({ recordSelection: selection, recordSelectionNotice: notice });
  },
  closeProfileRecord: () => {
    let notice: string | null = null;
    try {
      localStorage.removeItem(RECORD_VIEW_KEY);
      if (localStorage.getItem(RECORD_VIEW_KEY) !== null) throw new Error('readback');
    } catch { notice = '已返回原现场；本机查看引用未能清除，刷新后可能仍显示刚才的档案。'; }
    set({ recordSelection: null, recordSelectionNotice: notice });
  },
  workflowId: initialWorkflowId,
  profileId: null,
  episodeId: null,

  // 两层身份必须为同一分析，不在初始化时分别分配。
  encounterContext: { kind: 'first_visit', workflowId: initialWorkflowId },
  encounterNavBusy: false,
  navigationEpoch: 0,
  draftVerification: null,
  draftRestoreRequested: false,
  encounterNavError: null,
  lastNavTarget: null,
  pendingOperation: null,
  profileDeletionPending: false,
  profileDeletionNotice: null,

  setProfile: (id) => set({ profileId: id, episodeId: null }),
  setEpisode: (id) => set({ episodeId: id }),
  ensureEncounterScope: () => {
    const s = get();
    const profileId = s.profileId || `prof-${s.workflowId}`;
    const episodeId = s.episodeId || `epi-${s.workflowId}`;
    if (profileId !== s.profileId || episodeId !== s.episodeId) {
      set({ profileId, episodeId });
    }
    return { profileId, episodeId };
  },

  /**
   * 「开启新分析」（R3-1 §2.3.6）：
   * 若当前活跃分析未归档，先将其冻结为草稿，再重置为纯净态。
   */
  reset: () => {
    const s = get();
    if (s.phase === 'awaiting' && s.result) get().upsertPendingDraft();
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (s.workflowId) safeRemoveItem(scopedEncounterKey(s.workflowId));
    set({ ...pureStatePatch(), pendingDrafts: readPendingDrafts() });
  },

  /**
   * 统一分析导航事务（合同 C1.2 §3.1/§3.8）。
   * 求值顺序严格自上而下：busy → running → 专项未准入 → unchanged → 严格保存 → 单次提交目标身份。
   * 严格保存失败一律 blocked/save_failed，保持原工作区，不递增 epoch、不提交目标身份。
   */
  requestEncounter: async (target: EncounterTarget): Promise<SwitchResult> => {
    try { return await withIntentNavigationLock(() => requestEncounterUnderLock(target)); }
    catch { return { status: 'blocked', reason: 'busy' }; }
  },

  /** 保存失败后经操作者二次确认，显式放弃现场并重走导航（合同 §3.8） */
  abandonAndSwitch: async (target: EncounterTarget, opts: { confirmed: boolean }): Promise<SwitchResult> => {
    if (opts.confirmed !== true) return { status: 'cancelled', reason: 'none' };
    try { return await withIntentNavigationLock(async () => {
    const s = get();
    const signature = snapshotSignature(snapshotFromState(s));
    const pid = 'profileId' in target ? target.profileId : null;
    if (s.encounterNavBusy || s.phase === 'running' || !await localIntentGateAllows([s.profileId, pid]) ||
        snapshotSignature(snapshotFromState(get())) !== signature) return { status: 'blocked', reason: 'busy' };
    if (!s.encounterNavError || !s.encounterNavError.reason.startsWith('save')) {
      return { status: 'blocked', reason: 'save_failed' };
    }
    const wid = s.workflowId;
    if (!revokeRecoverableEncounter(wid)) return { status: 'blocked', reason: 'save_failed' };
    // §3.8：先显式丢弃当前现场，再清旧键（顺序与合同一致，避免旧键被后续节流写回）
    set({ ...pureStatePatch(), encounterNavError: null, lastNavTarget: null, encounterNavBusy: false });
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (wid) safeRemoveItem(scopedEncounterKey(wid));
    return requestEncounterUnderLock(target);
    }); } catch { return { status: 'blocked', reason: 'busy' }; }
  },

})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
