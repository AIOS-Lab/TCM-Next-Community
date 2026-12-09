// 波次四（重构计划 §7.5 / §7.6 / §9.4 / §10 / §11.5）：右栏双态流转组件级证据。
// awaiting 呈现中立采纳/确认/研析动作；closed 整页只读、隐藏保存与归档、仅提供连续分析入口。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import RightSide from './RightSide';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack } from '../../types/api';

const samplePack = {
  inference: {
    syndrome: '太阳伤寒表实证',
    prescription_name: '麻黄汤',
    herbs: [],
    suggested_doses: 3,
    dose_rationale: '表实无汗，推导 3 剂。',
  },
} as unknown as FinalPack;

function resetTo(state: Record<string, unknown>) {
  useWorkbenchStore.setState({
    workflowId: 'wf-w4',
    profileId: 'prof-w4',
    episodeId: 'epi-w4',
    result: null,
    review: null,
    decision: null,
    phase: 'idle',
    confirmMeta: null,
    thinking: [],
    lowAckChecked: false,
    riskAckChecked: false,
    archivedWithRisk: false,
    rightPanelTab: 'prescription',
    consultMessages: [],
    consultState: 'idle',
    backendDraft: { draftId: 'd1', stateVersion: 5, savedAt: 1, generationId: null },
    draftOp: 'idle',
    draftNotice: null,
    error: null,
    artifactCollapsed: false,
    ...state,
  });
}

beforeEach(() => {
  (globalThis as any).fetch = vi.fn(() => Promise.reject(new Error('no network in unit test')));
});
afterEach(() => cleanup());

describe('波次四 · awaiting 在办建议态中立动作（§9.4 / §10）', () => {
  it('标题为 AI 方剂建议，呈现采纳建议并保存 / 保存稍后 / 与 AI 研析化裁', () => {
    resetTo({ result: samplePack, phase: 'awaiting', decision: 'pass', confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 5 } });
    render(<RightSide />);
    expect(screen.getByRole('tab', { name: '研析结果' })).toBeTruthy();
    expect(screen.getByTestId('action-save-draft').textContent).toContain('暂存草稿');
    expect(screen.getByTestId('action-confirm').textContent).toContain('采纳建议并保存');
    expect(screen.getByTestId('action-open-consult').textContent).toContain('与 AI 研析化裁');
    // 不得恢连续分析疗化旧称
    expect(screen.queryByText(/接受方案并归档/)).toBeNull();
    expect(screen.queryByText(/处方结论/)).toBeNull();
  });
});

describe('波次四 · closed 历史只读态与连续分析入口（§7.6 / §11.5）', () => {
  it('closed 显示历史分析 · 只读参考，隐藏保存与归档按钮，仅提供复诊入口', () => {
    resetTo({ result: samplePack, phase: 'closed', confirmMeta: null });
    render(<RightSide />);
    expect(screen.getByTestId('closed-readonly-badge').textContent).toContain('历史分析 · 只读参考');
    expect(screen.queryByTestId('side-decision-status')).toBeNull();
    expect(screen.getByTestId('action-continue-analysis').textContent).toContain('复诊');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
    expect(screen.queryByTestId('action-save-draft')).toBeNull();
  });

  it('点击复诊走 start_follow_up，不得再用 new_encounter 冒充复诊', () => {
    const request = vi.fn((_target: unknown) => Promise.resolve({ status: 'opened' }));
    resetTo({ result: samplePack, phase: 'closed', confirmMeta: null, requestEncounter: request as never });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-continue-analysis'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toEqual(expect.objectContaining({
      kind: 'start_follow_up', profileId: 'prof-w4', sourceEpisodeId: 'epi-w4', sourceWorkflowId: 'wf-w4',
    }));
  });

  it('closed 误触写操作不可达：归档与采纳入口均不渲染', () => {
    resetTo({ result: samplePack, phase: 'closed', confirmMeta: null, archivedWithRisk: true });
    render(<RightSide />);
    expect(screen.queryByTestId('action-confirm')).toBeNull();
    expect(screen.queryByTestId('action-save-draft')).toBeNull();
    expect(screen.queryByTestId('action-discard')).toBeNull();
  });

  it('复诊第四步生成建议后可点击“与 AI 研析化裁”并切回采纳保存', () => {
    resetTo({
      step: 4,
      result: samplePack,
      phase: 'awaiting',
      decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 5 },
      encounterContext: {
        kind: 'follow_up', profileId: 'prof-w4', sourceEpisodeId: 'epi-w4',
        feedbackSessionId: 'fs-w4', stage: 'analyze', workflowId: 'wf-w4',
      },
    });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-open-consult'));
    expect(useWorkbenchStore.getState().rightPanelTab).toBe('consult');
    expect(screen.getByRole('tab', { name: 'AI 讨论' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('panel-tab-prescription'));
    expect(screen.getByTestId('action-confirm')).toBeTruthy();
  });
});