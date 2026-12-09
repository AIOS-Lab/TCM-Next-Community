// 2026-09-21 SPEC §3.3 / §4.5 / §5.4 前端闭环行为回归（jsdom + 真实 store，非逻辑替身）：
// - 弃用成功：清推理/草稿/交流，保留档案与四诊事实，回第一阶段；
// - 草稿恢复：进入第四阶段待确认态，终审版本口径取自草稿 state_version；
// - 轮次纪元：推演完成 / 调整 / 弃用 / 恢复均自增，用于整体丢弃在途的旧方案交流响应。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkbenchStore } from './useWorkbenchStore';
import type { FinalPack } from '../types/api';
import type { PendingDraft } from '../api/drafts';

const pack = {
  inference: { syndrome: '太阳伤寒表实证', prescription_name: '麻黄汤', herbs: [], suggested_doses: 3 },
  review: { decision: 'pass', objections: [] },
  awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
  fact_source: 'ledger',
} as unknown as FinalPack;

function baseState() {
  return {
    workflowId: 'wf-closure',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    step: 3 as const,
    profileInput: { ...useWorkbenchStore.getState().profileInput, name: '张三', age: 40 },
    chiefComplaint: '往来寒热',
    confirmedFacts: {
      '四诊.问诊.寒热': {
        factKey: '四诊.问诊.寒热',
        factVal: '往来寒热',
        status: 'observed' as const,
        source: 'operator_confirmed' as const,
        declared: true,
      },
    },
    result: pack,
    review: { decision: 'pass' as const, objections: [] },
    decision: 'pass' as const,
    phase: 'awaiting' as const,
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    consultMessages: [],
    backendDraft: null,
    adjustDiff: null,
    encounterEpoch: 0,
  };
}

beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({ ...baseState() });
});

describe('2026-09-21 闭环前端行为', () => {
  it('未绑定档案时按 workflow 派生稳定唯一作用域并水合 store', () => {
    useWorkbenchStore.setState({ workflowId: 'wf-scope-1', profileId: null, episodeId: null });
    const first = useWorkbenchStore.getState().ensureEncounterScope();
    expect(first).toEqual({ profileId: 'prof-wf-scope-1', episodeId: 'epi-wf-scope-1' });
    expect(useWorkbenchStore.getState().profileId).toBe('prof-wf-scope-1');
    expect(useWorkbenchStore.getState().episodeId).toBe('epi-wf-scope-1');
    expect(useWorkbenchStore.getState().ensureEncounterScope()).toEqual(first);
  });

  it('已绑定档案时保持原作用域，不被 workflow 覆盖', () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-scope-2', profileId: 'prof-existing', episodeId: 'epi-existing',
    });
    expect(useWorkbenchStore.getState().ensureEncounterScope()).toEqual({
      profileId: 'prof-existing', episodeId: 'epi-existing',
    });
  });

  it('弃用成功：清推理与草稿、保留档案与四诊事实、回第一阶段', () => {
    useWorkbenchStore.setState({
      backendDraft: { draftId: 'd1', stateVersion: 13, savedAt: 1, generationId: 'g1' },
      consultMessages: [
        { messageId: 'm1', role: 'agent', text: '辨析文本', references: [], createdAt: 1 },
      ],
    });
    const before = useWorkbenchStore.getState();

    useWorkbenchStore.getState().applyDiscardSuccess();
    const after = useWorkbenchStore.getState();

    // 清推理与草稿
    expect(after.result).toBeNull();
    expect(after.review).toBeNull();
    expect(after.decision).toBeNull();
    expect(after.phase).toBe('idle');
    expect(after.confirmMeta).toBeNull();
    expect(after.backendDraft).toBeNull();
    expect(after.consultMessages).toEqual([]);
    // 回第一阶段
    expect(after.step).toBe(1);
    // 保留档案与四诊事实
    expect(after.profileInput.name).toBe(before.profileInput.name);
    expect(after.chiefComplaint).toBe('往来寒热');
    expect(after.confirmedFacts['四诊.问诊.寒热'].factVal).toBe('往来寒热');
    // 纪元自增（在途旧方案交流响应据此作废）
    expect(after.encounterEpoch).toBe(before.encounterEpoch + 1);
  });

  it('草稿恢复：进入第四阶段待确认，版本口径取草稿 state_version，并恢复交流历史', () => {
    const draft = {
      schema_version: 'pending_prescription_draft.v1',
      draft_id: 'draft-x',
      profile_id: 'prof-1',
      episode_id: 'epi-1',
      workflow_id: 'wf-old',
      status: 'awaiting_operator_confirmation',
      state_version: 17,
      awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
      generation_id: 'gen-draft',
      saved_at: 1700000000,
      facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] },
      chief_complaint: '草稿主诉',
      anchor: { diseaseId: 'd1', groupId: 'g1', plainLabel: '伤寒' },
      profile_snapshot: { name: '李四', gender: 'male', age: 52 },
      inference: { syndrome: '太阳伤寒表实证', prescription_name: '麻黄汤' },
      review: { decision: 'pass' },
      decision: 'pass',
      consult_context: {
        messages: [
          { message_id: 'h1', role: 'operator', text: '为什么用麻黄', references: [] },
          { message_id: 'h2', role: 'agent', text: '因为表实无汗', references: [] },
        ],
      },
    } as unknown as PendingDraft;
    // 显式恢复的真实路径先以 resume_draft 回填目标草稿的 workflow/profile/episode，
    // 再载入草稿；本用例补上该前置作用域，不放松 applyBackendDraft 的严格门禁。
    useWorkbenchStore.setState({ workflowId: 'wf-old', profileId: 'prof-1', episodeId: 'epi-1' });
    const epochBefore = useWorkbenchStore.getState().encounterEpoch;

    useWorkbenchStore.getState().applyBackendDraft(draft);
    const st = useWorkbenchStore.getState();

    expect(st.phase).toBe('awaiting');
    expect(st.confirmMeta).toEqual({ state: 'AWAITING_OPERATOR_CONFIRMATION', version: 17 });
    expect(st.backendDraft?.draftId).toBe('draft-x');
    expect(st.generationId).toBe('gen-draft');
    expect(st.consultMessages.map((m) => m.text)).toEqual(['为什么用麻黄', '因为表实无汗']);
    expect(st.chiefComplaint).toBe('草稿主诉');
    expect(st.profileInput.name).toBe('李四');
    expect(st.encounterEpoch).toBe(epochBefore + 1);
  });

  it('推演完成与调整成功同样自增纪元（在途旧方案响应被整体丢弃的依据）', () => {
    const e0 = useWorkbenchStore.getState().encounterEpoch;
    useWorkbenchStore.getState().applyFinal(pack);
    expect(useWorkbenchStore.getState().encounterEpoch).toBe(e0 + 1);

    const e1 = useWorkbenchStore.getState().encounterEpoch;
    useWorkbenchStore.getState().applyAdjustResult(
      {
        inference: { syndrome: '新证型', prescription_name: '桂枝汤' },
        review: { decision: 'pass' },
        awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
      } as unknown as FinalPack,
      { herbs_added: ['葛根'] },
      {
        state: 'AWAITING_OPERATOR_CONFIRMATION',
        version: 18,
        generationId: 'gen-new',
        backendDraft: { draftId: 'd2', stateVersion: 18, savedAt: 2, generationId: 'gen-new' },
      },
    );
    const st = useWorkbenchStore.getState();
    expect(st.encounterEpoch).toBe(e1 + 1);
    expect(st.adjustDiff).toEqual({ herbs_added: ['葛根'] });
    expect(st.confirmMeta).toEqual({ state: 'AWAITING_OPERATOR_CONFIRMATION', version: 18 });
  });

  it('弃用后本地快照被清除：刷新不会回到已作废的待确认态', () => {
    const removeSpy = vi.spyOn(Storage.prototype, 'removeItem');
    useWorkbenchStore.getState().applyDiscardSuccess();
    const keys = removeSpy.mock.calls.map((c) => String(c[0]));
    expect(keys.some((k) => k.includes('activeEncounter'))).toBe(true);
    removeSpy.mockRestore();
  });
});
