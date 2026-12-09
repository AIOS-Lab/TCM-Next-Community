import { getEpisodeHistorySummary } from '../../api/feedback';
import { asDecision } from '../../types/api';
import { safeGetItem, safeRemoveItem, safeSetItem } from '../persistence/preferences';
import type { WorkbenchState } from '../types';
import { newUuid } from '../projections/intake';
import type { StateCreator } from 'zustand';
import { nextNavigationEpoch, nextRoundViewSequence, isCurrentRoundViewSequence } from '../runtime/asyncScope';
import { pureStatePatch } from '../runtime/encounterTransactions';

export const createFollowUpSlice = ((set, get) => ({
  roundIndex: 0,
  episodeRounds: [], viewRoundIndex: null, viewRoundStep: null, viewedRoundData: null, roundViewStatus: 'idle', roundViewError: null,
  invocationId: null, pendingFollowUpCommands: {}, followUpEditState: { busy: false, error: null, coherenceWarning: null },
  setEpisodeRounds: (episodeRounds) => set({ episodeRounds }),
  selectRoundView: async (roundIndex, loaderOrStep = getEpisodeHistorySummary, targetStep) => {
    const s = get();
    const viewRoundStep = typeof loaderOrStep === "number" ? loaderOrStep : targetStep ?? null;
    const loader = typeof loaderOrStep === "function" ? loaderOrStep : getEpisodeHistorySummary;
    if (s.viewRoundIndex === roundIndex && s.viewedRoundData?.roundIndex === roundIndex && s.roundViewStatus === "ready") { set({ viewRoundStep }); return true; }
    const seq = nextRoundViewSequence();
    if (!s.profileId || !s.episodeId) { set({ viewRoundIndex: roundIndex, viewRoundStep, viewedRoundData: null, roundViewStatus: 'error', roundViewError: '历史分析暂不可查看' }); return false; }
    const { profileId, episodeId, workflowId, navigationEpoch } = s;
    set({ viewRoundIndex: roundIndex, viewRoundStep, viewedRoundData: null, roundViewStatus: 'loading', roundViewError: null });
    const current = () => { const now = get(); return isCurrentRoundViewSequence(seq) && now.viewRoundIndex === roundIndex && now.profileId === profileId && now.episodeId === episodeId && now.workflowId === workflowId && now.navigationEpoch === navigationEpoch; };
    try {
      const summary = await loader(profileId, episodeId);
      if (!current()) return false;
      if (summary.profile_id !== profileId || summary.episode_id !== episodeId) throw new Error('scope mismatch');
      const entry = summary.entries.find(item => item.round_index === roundIndex)
        ?? (roundIndex === 0 ? summary.entries.find(item => item.round_index == null) : undefined);
      if (!entry) throw new Error('round missing');
      const fallbackInference = !entry.full_inference && entry.prescription?.status === 'verified' && entry.prescription.data
        ? {
            prescription_name: entry.prescription.data.prescription_name,
            herbs: entry.prescription.data.herbs.map((h) => ({ ...h, dose_gram: h.dose_gram ?? undefined })),
            suggested_doses: entry.prescription.data.confirmed_doses ?? undefined,
          }
        : undefined;
      const resolvedInference = entry.full_inference ?? fallbackInference;
      const rounds = get().episodeRounds.length > 0
        ? get().episodeRounds
        : summary.entries.map(e => ({
            workflow_id: e.workflow_id,
            round_index: e.round_index ?? null,
            encounter_type: e.round_index ? 'follow_up' : 'first_visit',
            sealed: e.sealed === true,
            archived_state: e.archived_state,
          }));
      set({
        episodeRounds: rounds,
        viewedRoundData: {
          previousResult: summary.entries.find(item => item.round_index === roundIndex - 1)?.full_inference ?? null,
          roundIndex,
          workflowId: entry.workflow_id,
          sealed: entry.sealed === true,
          archivedState: entry.archived_state ?? null,
          result: resolvedInference ? { inference: resolvedInference, review: entry.full_review } : null,
          review: entry.full_review ?? null,
          decision: asDecision(entry.full_review?.decision) ?? null,
          firstVisitSnapshot: entry.first_visit_snapshot ?? null,
          followUpSnapshot: entry.follow_up_snapshot ?? null,
          inputSummary: entry,
        },
        roundViewStatus: 'ready',
        roundViewError: null,
      });
      return true;
    } catch { if (current()) set({ roundViewStatus: 'error', roundViewError: '历史分析暂不可查看，请重试' }); return false; }
  },
  returnToActiveRound: () => { nextRoundViewSequence(); set({ viewRoundIndex: null, viewRoundStep: null, viewedRoundData: null, roundViewStatus: 'idle', roundViewError: null }); },
  markRoundSealed: (workflowId) => { if (typeof workflowId !== 'string' || !workflowId.trim()) return; set(s => ({ episodeRounds: s.episodeRounds.map(round => round.workflow_id === workflowId ? { ...round, sealed: true, archived_state: 'ARCHIVED_READONLY' } : round) })); },
  getStableFollowUpCommandId: (stepKey) => {
    const s = get();
    const key = `tcm-next.followup-command.v1.${encodeURIComponent(s.profileId ?? '')}.${encodeURIComponent(s.episodeId ?? '')}.${encodeURIComponent(s.workflowId)}.${stepKey}`;
    const existing = safeGetItem(key) ?? s.pendingFollowUpCommands[stepKey];
    const id = existing || newUuid();
    safeSetItem(key, id);
    set(state => ({ pendingFollowUpCommands: { ...state.pendingFollowUpCommands, [stepKey]: id } }));
    return id;
  },
  clearStableFollowUpCommandId: (stepKey) => {
    const s = get();
    safeRemoveItem(`tcm-next.followup-command.v1.${encodeURIComponent(s.profileId ?? '')}.${encodeURIComponent(s.episodeId ?? '')}.${encodeURIComponent(s.workflowId)}.${stepKey}`);
    set(state => { const commands = { ...state.pendingFollowUpCommands }; delete commands[stepKey]; return { pendingFollowUpCommands: commands }; });
  },
  setEncounterStage: (stage) =>
    set((s) => (s.encounterContext.kind === 'follow_up' ? { encounterContext: { ...s.encounterContext, stage } } : {})),

  setFollowUpSessionId: (sid) =>
    set((s) => (s.encounterContext.kind === 'follow_up' ? { encounterContext: { ...s.encounterContext, feedbackSessionId: sid } } : {})),

  enterFollowUpSession: ({ profileId, sourceEpisodeId, sourceWorkflowId, feedbackSessionId, roundIndex, profileInput }) =>
    set((s) => ({
      ...pureStatePatch(),
      roundIndex: roundIndex ?? null,
      profileId,
      episodeId: sourceEpisodeId,
      profileInput: profileInput ? { ...s.profileInput, ...profileInput } : s.profileInput,
      encounterContext: {
        kind: 'follow_up', profileId, sourceEpisodeId, sourceWorkflowId, feedbackSessionId,
        stage: 'collect', workflowId: null,
      },
      recordSelection: null,
      step: 4,
      maxReachedStep: 4,
      navigationEpoch: nextNavigationEpoch(),
      encounterNavBusy: false,
      encounterNavError: null,
    })),
})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
