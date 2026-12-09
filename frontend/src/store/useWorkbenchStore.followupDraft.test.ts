// 复诊待确认草稿恢复专项：后端草稿的 workflow 与首诊不同，
// 但同一 profile + episode 下必须投影为第四步，而不是回落首诊第三步。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backendDraftToSnapshot,
  pureStatePatch,
  snapshotFromState,
  snapshotToStatePatch,
  useWorkbenchStore,
} from './useWorkbenchStore';
import type { PendingDraft } from '../api/drafts';
import { readConfirmIntent, writeConfirmIntent } from '../lib/confirmIntent';

const store = () => useWorkbenchStore.getState();

function followUpDraft(): PendingDraft {
  return {
    schema_version: 'pending_prescription_draft.v1',
    draft_id: 'draft-followup',
    profile_id: 'prof-lan',
    episode_id: 'ep-lan',
    workflow_id: 'wf-followup',
    encounter_type: 'follow_up',
    status: 'awaiting_operator_confirmation',
    state_version: 10,
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    generation_id: 'gen-followup',
    saved_at: 1795086937,
    facts: {
      observed: {
        历史就诊基准: { workflow_id: 'wf-source' },
        患者主诉: '本次复诊核对：咳嗽明显减轻',
      },
      denied: {},
      unknown: {},
      unobserved: [],
    },
    profile_snapshot: { name: '澜澜', gender: 'female', age: 10 },
    chief_complaint: '本次复诊核对：咳嗽明显减轻',
    inference: { prescription_name: '杏苏散化裁', suggested_doses: 2 },
    review: { decision: 'pass' },
    decision: 'pass',
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  useWorkbenchStore.setState({
    ...pureStatePatch(),
    workflowId: 'wf-source',
    profileId: 'prof-lan',
    episodeId: 'ep-lan',
    step: 3,
    phase: 'awaiting',
    result: { inference: { prescription_name: '杏苏散加减' } } as never,
    encounterContext: { kind: 'first_visit', workflowId: 'wf-source' },
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('复诊待确认草稿恢复', () => {
  it('投影为第四步 follow_up，来源 workflow 取自历史就诊基准', () => {
    const snap = backendDraftToSnapshot(followUpDraft(), { name: '澜澜' }, 'wf-source');
    expect(snap.step).toBe(4);
    expect(snap.workflowId).toBe('wf-followup');
    expect(snap.encounterKind).toBe('follow_up');
    expect(snap.encounterContext).toMatchObject({
      kind: 'follow_up',
      profileId: 'prof-lan',
      sourceEpisodeId: 'ep-lan',
      sourceWorkflowId: 'wf-source',
      stage: 'analyze',
      workflowId: 'wf-followup',
    });
  });

  it('同档案同病程的复诊草稿可跨 workflow 应用，并落到第四步', () => {
    store().applyBackendDraft(followUpDraft());
    const st = store();
    expect(st.workflowId).toBe('wf-followup');
    expect(st.step).toBe(4);
    expect(st.encounterContext).toMatchObject({ kind: 'follow_up', stage: 'analyze' });
    expect((st.result?.inference as Record<string, unknown>)?.prescription_name).toBe('杏苏散化裁');
    expect(st.draftVerification).toBeNull();
  });

  it('不同档案的首诊草稿仍拒绝跨 scope 应用', () => {
    store().applyBackendDraft({
      ...followUpDraft(),
      profile_id: 'prof-other',
      encounter_type: 'first_visit',
    } as PendingDraft);
    expect(store().draftVerification?.code).toBe('draft_scope_mismatch');
    expect(store().step).toBe(3);
  });

  it('恢复复诊草稿后保留服务端轮次，并在刷新后拒绝不同轮次的回填', () => {
    const analysisInput = { input_snapshot_id: 'snapshot-2', input_digest: 'sha256:digest' };
    const draft = { ...followUpDraft(), round_index: 2, analysis_input: analysisInput };
    store().applyBackendDraft(draft);
    expect(store().roundIndex).toBe(2);
    expect(store().result?.analysis_input).toEqual(analysisInput);
    expect(backendDraftToSnapshot(draft).result).toMatchObject({ analysis_input: analysisInput });
    const restored = snapshotToStatePatch(snapshotFromState(store()));
    expect(restored.roundIndex).toBe(2);
    useWorkbenchStore.setState(restored);
    store().applyBackendDraft({ ...draft, round_index: 1 });
    expect(store().roundIndex).toBe(2);
    expect(store().draftVerification?.code).toBe('draft_scope_mismatch');
  });

  it('草稿携带 feedback_session_id 时恢复为可继续确认归档的第四步会话（ENG-OP-007）', () => {
    const draft = { ...followUpDraft(), feedback_session_id: 'fs-followup' } as PendingDraft;
    const snap = backendDraftToSnapshot(draft, {}, 'wf-source');
    expect(snap.encounterContext).toMatchObject({ kind: 'follow_up', feedbackSessionId: 'fs-followup' });
    store().applyBackendDraft(draft);
    expect(store().encounterContext).toMatchObject({ kind: 'follow_up', feedbackSessionId: 'fs-followup', stage: 'analyze' });
  });

  it('同一会话恢复时沿用当前现场句柄，不把句柄丢成 null', () => {
    store().applyBackendDraft(followUpDraft());
    expect(store().encounterContext).toMatchObject({ kind: 'follow_up', feedbackSessionId: null });
    useWorkbenchStore.setState({
      encounterContext: { kind: 'follow_up', profileId: 'prof-lan', sourceEpisodeId: 'ep-lan', sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-live', stage: 'analyze', workflowId: 'wf-followup' },
    });
    store().applyBackendDraft(followUpDraft());
    expect(store().encounterContext).toMatchObject({ kind: 'follow_up', feedbackSessionId: 'fs-live' });
  });

  it('不同复诊 workflow 的草稿不得继承当前会话句柄', () => {
    useWorkbenchStore.setState({
      encounterContext: { kind: 'follow_up', profileId: 'prof-lan', sourceEpisodeId: 'ep-lan', sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-other', stage: 'analyze', workflowId: 'wf-other' },
    });
    store().applyBackendDraft({ ...followUpDraft(), workflow_id: 'wf-second' } as PendingDraft);
    expect(store().workflowId).toBe('wf-second');
    expect(store().encounterContext).toMatchObject({ kind: 'follow_up', feedbackSessionId: null });
  });

  it('复诊待确认草稿摘要使用第四步，不回落第三步（ENG-OP-011）', () => {
    store().applyBackendDraft(followUpDraft());
    store().upsertPendingDraft();
    expect(store().pendingDrafts[0]?.step).toBe(4);
  });

  it('服务端草稿 absent 时清除过期复诊现场并回到来源首诊只读查看（ENG-OP-024）', () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-followup',
      step: 4,
      phase: 'awaiting',
      result: { inference: { prescription_name: '桑杏汤加减' } } as never,
      encounterContext: { kind: 'follow_up', profileId: 'prof-lan', sourceEpisodeId: 'ep-lan', sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-live', stage: 'analyze', workflowId: 'wf-followup' },
    });
    expect(store().discardStaleFollowUpSurface()).toBe(true);
    const st = store();
    expect(st.phase).toBe('idle');
    expect(st.step).toBe(1);
    expect(st.result).toBeNull();
    expect(st.recordSelection).toMatchObject({ profileId: 'prof-lan', workflowId: 'wf-source', episodeId: 'ep-lan' });
  });

  it('归档完成后清除同分析的未决确认意图，避免“已归档”与“待核验续办”并存（ENG-OP-026）', () => {
    const scope = { profile_id: 'prof-lan', episode_id: 'ep-lan', workflow_id: 'wf-followup' };
    const written = writeConfirmIntent({
      schema_version: 'confirm_intent.v1', command_id: 'cmd-archive', phase: 'uncertain',
      scope, request_body: { workflow_id: 'wf-followup', profile_id: 'prof-lan', episode_id: 'ep-lan' },
      created_at: Date.now(), updated_at: Date.now(),
    });
    expect(written.ok).toBe(true);
    useWorkbenchStore.setState({
      workflowId: 'wf-followup', profileId: 'prof-lan', episodeId: 'ep-lan', phase: 'awaiting',
    });
    expect(store().finishArchive(false)).toBe(true);
    expect(readConfirmIntent().view).toBeNull();
    expect(store().phase).toBe('closed');
    expect(store().error).toBeNull();
  });

  it('首诊审核续审上下文在快照往返恢复后保留 frozenRevision 与 inputRevision', () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-retry-1',
      inputRevision: 7,
      frozenRevision: 7,
      reviewRetryContext: {
        commandId: 'cmd-retry', expectedState: 'REVIEW_1', expectedVersion: 3,
        workflowId: 'wf-retry-1', frozenRevision: 7, frozenArgs: { workflowId: 'wf-retry-1' },
      },
    });
    const patch = snapshotToStatePatch(snapshotFromState(store())) as Record<string, unknown>;
    expect(patch.inputRevision).toBe(7);
    expect(patch.frozenRevision).toBe(7);
    expect(patch.reviewRetryContext).toMatchObject({ commandId: 'cmd-retry', frozenRevision: 7 });
  });
});
