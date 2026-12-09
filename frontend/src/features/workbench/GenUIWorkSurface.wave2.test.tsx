// A 段波 2（统一问题 Schema 与生成式第二步）：只验证组件可见行为与事实映射，
// 不冒充真实模型调用或真实浏览器 E2E。
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import GenUIWorkSurface from './GenUIWorkSurface';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { AssemblyQuestion } from './types';

const q = (over: Partial<AssemblyQuestion>): AssemblyQuestion => ({
  questionId: 'q1',
  kind: 'single_choice',
  role: 'fast_track',
  tier: 'A_MAIN',
  text: '当前寒热与汗出更接近哪一组？',
  reason: '用于选择后续采集路径，不代表最终辨证',
  weight: 50,
  routeEffect: 'verify',
  evidenceRef: null,
  options: [
    { optionId: 'a', label: '恶寒重、无汗', factKey: '四诊.问诊.测试寒热', factVal: '恶寒发热.恶寒重发热轻' },
    { optionId: 'b', label: '发热、汗出', factKey: '四诊.问诊.测试汗出', factVal: '汗出如常' },
  ],
  allowUnknown: true,
  allowUnobserved: true,
  required: false,
  visibleWhen: null,
  ...over,
});

function seed(questions: AssemblyQuestion[]) {
  useWorkbenchStore.setState({
    step: 2,
    confirmedFacts: {},
    captureCurrent: [],
    viewRoundIndex: null, viewStep: null, phase: 'idle', result: null, episodeRounds: [], captureHistory: [],
    candidateFacts: [],
    assemblyQuestions: questions,
    assemblyState: 'ready',
    assemblyError: null,
    supplementState: 'idle',
    supplementQuestions: [],
    anchor: { diseaseId: 'wind_cold', groupId: 'resp', plainLabel: '外感风寒' },
    currentClinicalContext: {
      stageLabel: '表证阶段',
      primaryFocus: '恶寒、无汗',
      focusDimensions: ['寒热', '汗出'],
      prunedDimensions: [],
      clinicalDirectionHint: '方向待四诊核验',
    },
    anchorRelation: 'consistent',
  });
}

beforeEach(() => {
  cleanup();
  localStorage.clear();
});

describe('生成式第二步 · 统一问集渲染', () => {
  it('父问题选项驱动子问题可见性，选择后写入 observed 事实', async () => {
    seed([
      q({}),
      q({
        questionId: 'q-child',
        role: 'differentiation',
        text: '是否有明显口渴？',
        options: [
          { optionId: 'c', label: '口渴喜冷饮', factKey: '四诊.问诊.测试口渴', factVal: '口渴喜冷饮' },
          { optionId: 'd', label: '口不渴', factKey: '四诊.问诊.测试口渴', factVal: '口不渴' },
        ],
        visibleWhen: { questionId: 'q1', optionIds: ['a'] },
      }),
    ]);
    render(<GenUIWorkSurface />);

    expect(screen.getByTestId('question-q1')).toBeTruthy();
    expect(screen.queryByTestId('question-q-child')).toBeNull();

    fireEvent.click(screen.getByTestId('option-q1-a'));
    await waitFor(() => expect(useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试寒热']).toBeTruthy());
    const fact = useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试寒热'];
    expect(fact?.status).toBe('observed');
    expect(fact?.factVal).toBe('恶寒发热.恶寒重发热轻');
    expect(screen.getByTestId('question-q-child')).toBeTruthy();
  });

  it('不确定与未采集分别写入 unknown / unobserved，绝不按正常计算', async () => {
    seed([q({})]);
    render(<GenUIWorkSurface />);

    fireEvent.click(screen.getByText('不确定'));
    await waitFor(() => expect(useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试寒热']?.status).toBe('unknown'));
    expect(useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试汗出']?.status).toBe('unknown');

    fireEvent.click(within(screen.getByTestId('question-q1')).getByRole('button', { name: '未采集' }));
    await waitFor(() => expect(useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试寒热']?.status).toBe('unobserved'));
    expect(useWorkbenchStore.getState().confirmedFacts['四诊.问诊.测试汗出']?.status).toBe('unobserved');
  });

  it('空问集只保留固定四诊，装配失败时才提示', () => {
    seed([]);
    const { container } = render(<GenUIWorkSurface />);
    expect(container.querySelector('.stage2-fixed')).toBeTruthy();
    expect(screen.queryByText(/本轮没有可展示的问题集/)).toBeNull();
    act(() => useWorkbenchStore.setState({ assemblyState: 'fallback' }));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => useWorkbenchStore.setState({ assemblyState: 'failed' }));
    expect(screen.getByRole('alert').textContent).toContain('可继续录入四诊');
  });

  it('routeEffect 只改变采集详略提示，weight 不参与路由', async () => {
    seed([q({ weight: 1, routeEffect: 'verify' })]);
    render(<GenUIWorkSurface />);
    fireEvent.click(screen.getByTestId('option-q1-a'));
    await waitFor(() => expect(screen.getByText(/已按快速通道展开/)).toBeTruthy());

    cleanup();
    seed([q({ weight: 100, routeEffect: 'full' })]);
    render(<GenUIWorkSurface />);
    fireEvent.click(screen.getByTestId('option-q1-a'));
    await waitFor(() => expect(screen.getByText(/当前按完整采集展开/)).toBeTruthy());
  });
});

it('已确认当前事实不再显示重复补问，固定区仍回显', () => {
  seed([q({ options: [{ optionId: 'a', label: '恶寒', factKey: '四诊.问诊.寒热', factVal: '怕冷/畏寒' }] })]);
  useWorkbenchStore.getState().setMultiFact('四诊.问诊.寒热', ['怕冷/畏寒']);
  render(<GenUIWorkSurface />);
  expect(screen.queryByTestId('question-q1')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全身寒热' }));
  expect(screen.getByRole('button', { name: '怕冷/畏寒' }).getAttribute('aria-pressed')).toBe('true');
});

it('历史未确认的维度仍可在本次采集', () => {
  const key = '四诊.问诊.测试寒热';
  seed([q({ options: [{ optionId: 'a', label: '恶寒', factKey: key, factVal: '恶寒' }] })]);
  useWorkbenchStore.setState({ captureHistory: [{ fact_id: 'history', key, state: 'observed', value_kind: 'text', value: '既往恶寒', time_scope: 'history', source: { kind: 'legacy' }, captured_at: '2026-01-01', fact_revision: 1 }] });
  render(<GenUIWorkSurface />);
  expect(screen.getByTestId('question-q1')).toBeTruthy();
});
it('封存后固定采集和生成问题均为只读', () => {
  seed([q({})]);
  useWorkbenchStore.setState({ workflowId: 'wf-sealed', episodeRounds: [{ workflow_id: 'wf-sealed', round_index: 0, encounter_type: 'first_visit', sealed: true, archived_state: 'ARCHIVED_READONLY' }] });
  render(<GenUIWorkSurface />);
  expect(screen.getByTestId('option-q1-a').closest('fieldset')?.disabled).toBe(true);
  expect(screen.queryByText('进入要素核对')).toBeNull();
});

it('补问位于固定四诊之后，已答和空问集隐藏面板', () => {
  seed([]);
  useWorkbenchStore.setState({ supplementState: 'success', supplementQuestions: [{ target_key: '四诊.问诊.动态补问.1', topic: '不适位置', depends_on_keys: [], question: '不适集中在哪里？', answer_mode: 'choice', choices: ['但寒不热'] }] });
  const { container } = render(<GenUIWorkSurface />);
  expect(screen.getByText('不适集中在哪里？')).toBeTruthy();
  expect(container.querySelector('.stage2-fixed')!.compareDocumentPosition(container.querySelector('.stage2-supplement')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(() => useWorkbenchStore.getState().setConfirmedFact('四诊.问诊.动态补问.1', '不适位置：前额'));
  expect(container.querySelector('.stage2-supplement')).toBeNull();
  act(() => useWorkbenchStore.setState({ supplementState: 'empty', supplementQuestions: [] }));
  expect(container.querySelector('.stage2-supplement')).toBeNull();
});

it('生成补问时，不影响舌象、体感和脉象录入', async () => {
  seed([]);
  useWorkbenchStore.setState({ supplementState: 'pending' });
  render(<GenUIWorkSurface />);
  for (const [key, option, drawer] of [
    ['四诊.望诊.舌象.舌质.颜色', '淡红(正常)', ''], ['四诊.闻诊.语声', '声音洪亮有力', '声音气力'],
    ['四诊.问诊.寒热', '怕冷/畏寒', '全身寒热'], ['四诊.切诊.脉象.整体脉势', '轻按即得(浮)', '脉象'],
  ]) {
    if (drawer) fireEvent.click(screen.getByRole('button', { name: drawer }));
    fireEvent.click(screen.getByRole('button', { name: option }));
    await waitFor(() => expect(useWorkbenchStore.getState().captureCurrent.some(f => f.key === key)).toBe(true));
  }
});

it.each(['pending', 'failed'] as const)('补问%s不阻止进入核对', (supplementState) => {
  seed([]);
  useWorkbenchStore.setState({ supplementState });
  render(<GenUIWorkSurface />);
  fireEvent.click(screen.getByRole('button', { name: /进入要素核对/ }));
  expect(useWorkbenchStore.getState().step).toBe(3);
});

it('补问选项按固定四诊格式显示，提交原始选项值', async () => {
  seed([]);
  const choice = '恶寒发热.恶寒重发热轻';
  const question = { target_key: '四诊.问诊.动态补问.1', topic: '不适位置', depends_on_keys: [], question: '不适集中在哪里？', answer_mode: 'choice' as const, choices: [choice] };
  useWorkbenchStore.setState({ supplementState: 'success', supplementQuestions: [question] });
  const answerSupplement = vi.spyOn(useWorkbenchStore.getState(), 'answerSupplement').mockResolvedValue(true);
  try {
    const { container } = render(<GenUIWorkSurface />);
    const panel = within(container.querySelector<HTMLElement>('.stage2-supplement')!);
    const label = '恶寒发热（恶寒重发热轻）';
    expect(panel.queryByText(choice)).toBeNull();
    expect(screen.queryByText(/本轮没有可展示的问题集/)).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: label }));
    await waitFor(() => expect(answerSupplement).toHaveBeenCalledWith(question, choice));
  } finally {
    answerSupplement.mockRestore();
  }
});
