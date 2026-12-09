// 2026-09-23 三色审验意见与红标一次反问 SPEC 前端组件测试 (SPEC §8.1)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import RightSide from './RightSide';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack, Review } from '../../types/api';

const sampleInference = {
  syndrome: '太阳伤寒表实证',
  prescription_name: '麻黄汤',
  herbs: [{ name: '麻黄', dose_gram: 9, role: '君' }],
  suggested_doses: 2,
  dose_rationale: '发汗解表，2 剂即止。',
};

function setupState(review: Review, decision = 'pass') {
  useWorkbenchStore.setState({
    workflowId: 'wf-3color-test',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    result: {
      inference: sampleInference,
      review,
    } as unknown as FinalPack,
    review,
    decision: decision as any,
    phase: 'awaiting',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 1 },
    thinking: [],
    lowAckChecked: false,
    riskAckChecked: false,
    archivedWithRisk: false,
    rightPanelTab: 'prescription',
    consultMessages: [],
    consultState: 'idle',
    artifactCollapsed: false,
  });
}

beforeEach(() => {
  (globalThis as any).fetch = vi.fn(() => Promise.reject(new Error('no network in unit test')));
});

afterEach(() => cleanup());

it('等待审核、审核失败和正式结果依次呈现', () => {
  setupState({});
  useWorkbenchStore.setState({ review: null, decision: null, phase: 'running', error: null,
    agents: { intake: 'done', reasoning: 'done', review: 'run' } });
  render(<RightSide />);
  const opinion = () => screen.getByTestId('review-opinion-text').textContent;
  expect(opinion()).toBe('审核中');
  act(() => useWorkbenchStore.getState().setError('审核模型调用失败，请重试'));
  expect(opinion()).toBe('审核未完成');
  act(() => useWorkbenchStore.getState().applyReview({ decision: 'pass', band: 'green' }));
  expect(opinion()).toBe('未记录审核意见');
  act(() => useWorkbenchStore.getState().applyReview({ decision: 'pass', band: 'green', opinion: '同轮审核意见' }));
  expect(opinion()).toBe('同轮审核意见');
});

it.each([
  [undefined, '本次分析暂无中成药参考结果。'],
  ['empty', '本次分析明确无中成药备选。'],
  ['blocked', '本次中成药参考因安全原因未展示。'],
])('成药参考 %s 在候选与历史显示相同状态', (cpmStatus, message) => {
  const review: Review = { decision: 'retry', band: 'amber', opinion: '建议暂不实施' };
  setupState(review, 'retry');
  const inference = { ...sampleInference, cpm_status: cpmStatus,
    cpm_blocked_reason: '请依主方调理。', cpm_alternatives: [] };
  useWorkbenchStore.setState({ viewRoundIndex: null, error: null, result: { inference, review } });
  render(<RightSide />);
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText(/请依主方|请遵定制/)).toBeNull();
  act(() => useWorkbenchStore.setState({ viewRoundIndex: 0, roundViewStatus: 'ready',
    viewedRoundData: { roundIndex: 0, workflowId: 'old', sealed: true, archivedState: 'ARCHIVED_READONLY',
      result: { inference, review }, review, decision: 'retry' } }));
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.queryByText(/请依主方|请遵定制/)).toBeNull();
  act(() => useWorkbenchStore.getState().returnToActiveRound());
});

describe('SPEC §8.1 三色审验与红标反问右栏渲染', () => {
  it('绿标渲染：显示绿标徽标与必填意见，不渲染空的两层标题，无反问框', () => {
    setupState({
      decision: 'pass',
      band: 'green',
      opinion: '已检查范围内未发现需操作者特别权衡的问题',
      classical_note: '',
      modern_note: '',
    });
    render(<RightSide />);

    expect(screen.getByTestId('review-band-badge').textContent).toContain('绿标');
    expect(screen.getByTestId('review-opinion-text').textContent).toBe(
      '已检查范围内未发现需操作者特别权衡的问题'
    );
    expect(screen.queryByTestId('review-classical-note')).toBeNull();
    expect(screen.queryByTestId('review-modern-note')).toBeNull();
    expect(screen.queryByTestId('review-challenge-box')).toBeNull();
  });

  it('黄标渲染：显示黄标、方剂意见、经方层与现代层说明，需勾选知情确认方可归档', () => {
    setupState({
      decision: 'retry',
      band: 'amber',
      opinion: '方药温燥偏盛，档案本人微渴，需防耗伤津液',
      classical_note: '经方虽主发汗，但当遵仲景温覆微汗之旨，防过汗亡阳伤津',
      modern_note: '药典常规监测体液平衡与电解质',
      objections: ['温燥与口渴微矛盾'],
    });
    render(<RightSide />);

    expect(screen.getByTestId('review-band-badge').textContent).toContain('黄标');
    expect(screen.getByTestId('review-opinion-text').textContent).toContain('方药温燥偏盛');
    fireEvent.click(screen.getByTestId('review-details-toggle'));
    expect(screen.getByTestId('review-classical-note').textContent).toContain('遵仲景温覆微汗');
    expect(screen.getByTestId('review-modern-note').textContent).toContain('药典常规监测');

    // 黄标归档前必须知情确认
    const confirmBtn = screen.getByRole('button', { name: /采纳建议并保存/ });
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);

    const checkbox = screen.getByTestId('risk-ack-checkbox') as HTMLInputElement;
    act(() => {
      fireEvent.click(checkbox);
    });
    expect(checkbox.checked).toBe(true);
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it('解释性追问并排渲染：呈现标头、两层说明、追问问题及推理席答辩内容', () => {
    setupState({
      decision: 'low_confidence',
      band: 'amber',
      review_action: 'challenge',
      opinion: '该剂量高于常规认知，需先说明依据',
      classical_note: '经方剂量需因人因证权衡',
      modern_note: '未核验：缺乏该剂量上限的直接依据',
      challenge: '请说明该剂量所依据的方源、证候特征与配伍关系？',
      challenge_status: 'replied',
      challenge_result: 'supported',
      challenge_reply: {
        stance: 'narrow',
        rationale: '考虑当前外感表实急迫，建议收窄用药指征，微汗即止，不必改方',
        proposed_changes: ['收窄指征至仅限表实闭汗', '服药后饮热粥助汗'],
        fact_refs: ['四诊.问诊.寒热'],
        evidence_refs: ['knowledge://verified/shanghan-35'],
      },
    });
    render(<RightSide />);

    expect(screen.getByTestId('review-band-badge').textContent).toContain('黄标');
    fireEvent.click(screen.getByTestId('review-details-toggle'));
    expect(screen.getByTestId('review-challenge-box')).toBeDefined();
    expect(screen.getByText('请说明该剂量所依据的方源、证候特征与配伍关系？')).toBeDefined();
    expect(screen.getByText('已收到推理席答辩')).toBeDefined();

    const replyBox = screen.getByTestId('challenge-reply-content');
    expect(replyBox.textContent).toContain('建议收窄范围');
    expect(replyBox.textContent).toContain('建议收窄用药指征');
    expect(replyBox.textContent).toContain('服药后饮热粥助汗');
    expect(screen.getByTestId('challenge-result-badge').textContent).toContain('依据经核验可成立');
  });

  it('依据不足的答辩不得显示为解释成立，且必须提示风险不降低', () => {
    setupState({
      decision: 'low_confidence',
      band: 'amber',
      review_action: 'challenge',
      opinion: '该配伍不常见，需先说明依据',
      classical_note: '经方配伍需有法度',
      modern_note: '未核验：缺乏配伍直接依据',
      challenge: '请说明该配伍的依据？',
      challenge_status: 'replied',
      challenge_result: 'insufficient',
      challenge_result_reason: '答复未给出任何可核验的档案本人事实或依据引用',
      challenge_reply: {
        stance: 'maintain',
        rationale: '档案本人体质特殊，因人制宜，故守原方',
        proposed_changes: [],
      },
    });
    render(<RightSide />);

    fireEvent.click(screen.getByTestId('review-details-toggle'));
    const badge = screen.getByTestId('challenge-result-badge');
    expect(badge.textContent).toContain('依据不足');
    expect(badge.textContent).not.toContain('可成立');
    expect(screen.getByText(/风险等级不因此降低/)).toBeDefined();
  });

  it('无追问动作时不渲染追问区块（避免空壳）', () => {
    setupState({
      decision: 'pass',
      band: 'green',
      review_action: 'none',
      opinion: '已检查范围内未发现需特别权衡的问题',
    });
    render(<RightSide />);

    fireEvent.click(screen.getByTestId('review-details-toggle'));
    expect(screen.queryByTestId('review-challenge-box')).toBeNull();
  });
});


it('保留审核异议并隐藏内部剂数字段路径', () => {
  setupState({
    decision: 'low_confidence',
    band: 'amber',
    opinion: '审核发现 /dose_rationale 尚有冲突',
    objections: ['[internal_conflict] /dose_rationale 与 suggested_doses 冲突'],
    unresolved_conflicts: [],
  }, 'low_confidence');
  render(<RightSide />);
  expect(screen.getByTestId('review-opinion-text').textContent).toBe('审核发现 剂数依据 尚有冲突');
  expect(screen.queryByText(/未解矛盾：无/)).toBeNull();
  fireEvent.click(screen.getByTestId('review-details-toggle'));
  expect(screen.getByRole('heading', { name: '质控异议' })).toBeTruthy();
  expect(screen.getByText(/剂数依据.*建议剂数.*冲突/)).toBeTruthy();
  expect(screen.queryByText(/dose_rationale|suggested_doses/)).toBeNull();
});
