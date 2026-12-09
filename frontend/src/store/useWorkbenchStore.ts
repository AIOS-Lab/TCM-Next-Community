// 工作台运行时状态（Zustand）：UI 瞬态 + 单次首次分析链会话态 + 三段式渐进工作流。
// 契约依据：《2026-09-20-工作台UI与动态四诊交互SPEC》v1.0
import { create } from 'zustand';
import type { WorkbenchState } from './types';
import { bindWorkbenchStore } from './runtime/storeRef';
import { observeProfileDeletion, scheduleEncounterWrite } from './runtime/encounterTransactions';
import { DELETED_PROFILE_PREFIX, PROFILE_DELETION_EVENT } from '../lib/profileDeletionLocal';
import { PENDING_DRAFTS_KEY, readPendingDrafts } from './persistence/encounterStorage';
import { runSlots } from './runtime/analysisRunRuntime';
import { emptyAnalysisRun } from './analysisRun';
import { createAnalysisSlice } from './slices/analysis';
import { createFollowUpSlice } from './slices/followUp';
import { createProfileRecordsSlice } from './slices/profileRecords';
import { createIntakeSlice } from './slices/intake';
import { createLayoutSlice } from './slices/layout';
import { createDraftsSlice } from './slices/drafts';

export type { Phase, AgentState, Connection, FontScale, ThemeMode, PanelStageGroup, PanelPreferences, SupplementRound, EncounterNavError, AsyncScope, SaveFailure, ActiveSaveOutcome, DraftsSaveOutcome, StrictSaveOutcome, RecoverableEntry, EncounterRecoveryCapabilityTransport, EncounterRecoveryAdmission, RecoverableEncounterSummary, DraftLegacy, Clarify, EpisodeRound, RoundViewData, ActiveScope, FollowUpCommandStep, WorkbenchState, WorkbenchSnapshotSource, SnapshotContinuation, PendingRun } from './types';
export type { ResultPanelLayout } from './projections/layout';
export { defaultPanelPreferences, getPanelStageGroup, isResultPanel, resultPanelMaxWidth, resultPanelWidth, FALLBACK_LAYOUT, foldedFrRatio, foldedNeedsDrawer } from './projections/layout';
export { newUuid, upsertCaptureFact, supplementFactVersion, closeSupplement, isPlaceholderProfileIdentity } from './projections/intake';
export { ACTIVE_ENCOUNTER_SCHEMA_VERSION, VALID_PHASES, VALID_ASSEMBLY_STATES, isPlainObject, migrateSnapshot, snapshotHasContent, defaultProfileInput, snapshotFromState, PERSISTED_FIELDS, hasPersistedChange, summaryOf, isSystemFactKey, isInternalFactValue, resolveDraftChiefComplaint, draftFactsToState, backendDraftToSnapshot, snapshotToStatePatch } from './projections/snapshots';
export { FONT_SCALE_KEY, THEME_KEY, VALID_FONT_SCALES, PANEL_PREFERENCES_KEY, LEFT_SECTIONS_KEY, readPanelPreferences, readLeftSections, RAIL_FOLD_KEY, RAIL_WIDTH_KEY, ARTIFACT_WIDTH_KEY, RESULT_ARTIFACT_WIDTH_KEY, readPanelWidth, RECORD_VIEW_KEY, readFontScale, initFontScale, readThemeMode, initThemeMode, safeGetItem, safeSetItem, safeRemoveItem, readJson, readRailFold, readRailWidth } from './persistence/preferences';
export { ACTIVE_ENCOUNTER_KEY, PENDING_DRAFTS_KEY, PENDING_DRAFT_LIMIT, ACTIVE_ENCOUNTER_WRITE_INTERVAL_MS, readPendingDraftRecords, readPendingDrafts, scopedEncounterKey, readExactScopedEncounter, readActiveEncounter } from './persistence/encounterStorage';
export { RECOVERABLE_INDEX_KEY, RECOVERABLE_CLOSED_PREFIX, readRecoverableIndex, revokeRecoverableEncounter, scopedDigest, snapshotSignature, registeredSnapshotIsValid, refreshRegisteredEncounter, listRecoverableEncounters, inspectRecoverableEncounter } from './persistence/recoveryRegistry';
export { analysisScope, pendingCurrent, runSlots } from './runtime/analysisRunRuntime';
export { readLastRecordSelection, seedNavigationEpoch, captureAsyncScope, isCurrentScope, isCurrentNavScope, applyAsyncResult, matchesActiveScope } from './runtime/asyncScope';
export { closeEncounterSafely, prefetchEncounterRecoveryAdmission, recoverEncounterTransaction, applyRecordSelectionSnapshot, pureStatePatch, inspectPreservedAnalysisCandidate, openFeedbackAnalysis, flushPendingEncounterWrite, detachDeletedProfile, purgeWorkbenchProfile, listProfileEncounterRecords, continueLocalEncounter, recallPendingDraftSafely, clearLocalEncounterDraftsSafely } from './runtime/encounterTransactions';

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  ...createAnalysisSlice(set, get),
  ...createFollowUpSlice(set, get),
  ...createProfileRecordsSlice(set, get),
  ...createIntakeSlice(set, get),
  ...createLayoutSlice(set, get),
  ...createDraftsSlice(set, get),
}));
bindWorkbenchStore(useWorkbenchStore);

useWorkbenchStore.subscribe(scheduleEncounterWrite);
/** 跨标签页监听（F-1 闭环）：当其他标签页完成归档或草稿变更时，自动同步草稿架列表 */
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === PENDING_DRAFTS_KEY) {
      useWorkbenchStore.setState({ pendingDrafts: readPendingDrafts() });
    }
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener(PROFILE_DELETION_EVENT, ((event: CustomEvent<string>) => observeProfileDeletion(event.detail)) as EventListener);
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(DELETED_PROFILE_PREFIX)) {
      try { observeProfileDeletion(decodeURIComponent(event.key.slice(DELETED_PROFILE_PREFIX.length))); }
      catch { /* corrupt presence continues to fence every write and recovery */ }
    }
  });
}
useWorkbenchStore.subscribe((s, previous) => {
  if (s.analysisRun !== previous.analysisRun || !s.activeRun && !s.pendingRun) return;
  if (s.navigationEpoch !== previous.navigationEpoch || s.workflowId !== previous.workflowId || s.profileId !== previous.profileId ||
      s.episodeId !== previous.episodeId || s.inputRevision !== previous.inputRevision || s.analysisInvalidated || s.phase === 'closed') {
    useWorkbenchStore.setState({ ...runSlots(emptyAnalysisRun(s.navigationEpoch)), pendingRun: null });
  }
});
