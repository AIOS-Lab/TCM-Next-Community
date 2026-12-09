// 波 1 契约：补问状态族、补问方法、快照补问字段全部移除；
// 旧快照中的 followupAnswers 只读兼容、不再恢复为活动状态。
import { beforeEach, describe, expect, it } from 'vitest';
import {
  snapshotFromState,
  snapshotToStatePatch,
  useWorkbenchStore,
} from './useWorkbenchStore';
import type { ActiveEncounterSnapshot } from '../features/workbench/types';

const store = () => useWorkbenchStore.getState();

beforeEach(() => {
  useWorkbenchStore.setState({
    workflowId: 'wf-wave1',
    step: 1,
    chiefComplaint: '',
    confirmedFacts: {},
    candidateFacts: [],
    inputRevision: 3,
    frozenRevision: null,
  });
});

describe('独立补问机制移除', () => {
  it('运行态不再暴露触发/回答/提交补问的方法与字段', () => {
    const state = store() as unknown as Record<string, unknown>;
    expect(state.triggerFollowup).toBeUndefined();
    expect(state.answerFollowupQuestion).toBeUndefined();
    expect(state.currentSupplementaryQa).toBeUndefined();
    expect(state.freezeFollowup).toBeUndefined();
    expect(state.followupQuestions).toBeUndefined();
    expect(state.followupAnswers).toBeUndefined();
    expect(state.followupState).toBeUndefined();
    expect(state.followupNotice).toBeUndefined();
  });

  it('正式分析冻结只记录输入 revision', () => {
    store().freezeInput();
    expect(store().frozenRevision).toBe(3);
  });

  it('新快照不含补问字段', () => {
    const snap = snapshotFromState(store());
    expect('followupAnswers' in snap).toBe(false);
  });

  it('旧快照携带 followupAnswers 时只读兼容，不恢复活动状态', () => {
    const legacy = {
      ...snapshotFromState(store()),
      followupAnswers: { q1: { status: 'answered' } },
    } as ActiveEncounterSnapshot;
    const patch = snapshotToStatePatch(legacy) as unknown as Record<string, unknown>;
    expect(patch.followupAnswers).toBeUndefined();
    expect(patch.followupQuestions).toBeUndefined();
  });
});
