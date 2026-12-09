// 波 1 契约：第一步不再承载独立补问；输入停顿不触发模型，第二步是唯一生成式采集入口。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import Step1Intake from './Step1Intake';
import * as intakeApi from '../../api/intake';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const store = () => useWorkbenchStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  useWorkbenchStore.setState({
    step: 1, viewStep: null, viewRoundIndex: null, phase: 'idle', episodeRounds: [], safetyScreen: {}, timeProcess: null,
    anchor: null,
    chiefComplaint: '',
    confirmedFacts: {},
    assemblyState: 'idle',
    inputRevision: 1,
    frozenRevision: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('第一步统一采集入口', () => {
  it('输入稳定后不再触发独立补问，也不出现补问面板', async () => {
    render(<Step1Intake />);
    act(() => {
      store().setChiefComplaint('入睡困难，夜间盗汗');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });

    expect(screen.queryByTestId('followup-panel')).toBeNull();
    expect(screen.queryByTestId('followup-notice')).toBeNull();
    expect(screen.queryByText(/推理前补充问诊/)).toBeNull();
    expect((screen.getByTestId('goto-step2') as HTMLButtonElement).disabled).toBe(false);
  });

  it('输入版本仍随字段变化递增，供正式分析冻结使用', () => {
    const before = store().inputRevision;
    act(() => {
      store().setChiefComplaint('胃脘隐痛');
    });
    expect(store().inputRevision).toBe(before + 1);
  });
});

describe('第一步减负录入', () => {
  it('单一目录入口展开左栏并聚焦，已选锚点可移除', () => {
    useWorkbenchStore.setState({ railCollapsed: true, leftSections: { profileOpen: true, catalogOpen: false } });
    render(<Step1Intake />);
    expect(screen.queryByLabelText('一级病症目录')).toBeNull();
    expect(screen.queryByLabelText('时间与既往过程')).toBeNull();
    expect(screen.getByText('未指定').closest('.intake-card-head')?.textContent).toContain('诉求与特征');
    fireEvent.click(screen.getByRole('button', { name: '从左侧目录选择' }));
    expect(store()).toMatchObject({ railCollapsed: false, leftSections: { profileOpen: false, catalogOpen: true } });
    act(() => store().setAnchor({ diseaseId: 'resp', groupId: 'resp', plainLabel: '外感呼吸' }));
    expect(screen.getByText('外感呼吸')).toBeTruthy();
    fireEvent.click(screen.getByTitle('清除已选目录'));
    expect(store().anchor).toBeNull();
  });

  it('快选单选、复点清除，并保存既有时间过程结构', () => {
    render(<Step1Intake />);
    expect(store().timeProcess).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '今天' }));
    fireEvent.click(screen.getByRole('button', { name: '2–3天' }));
    fireEvent.click(screen.getByRole('button', { name: '渐重' }));
    fireEvent.click(screen.getByRole('button', { name: '已用中药' }));
    expect(store().timeProcess).toMatchObject({
      onset_time: '2–3天', time_interval_to_now: '2–3天', time_precision: 'relative',
      progression_trend: 'worsening', past_treatments: { state: 'observed', items: [{ description: '已用中药' }] },
    });
    expect(screen.getByRole('button', { name: '今天' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '2–3天' }));
    fireEvent.click(screen.getByRole('button', { name: '未用药' }));
    expect(store().timeProcess).toMatchObject({ onset_time: null, past_treatments: { state: 'denied', items: [] } });
  });

  it('安全排查沿用档案并保持四态互斥', () => {
    useWorkbenchStore.setState({ profileInput: { ...store().profileInput, chronicDiseases: ['高血压', '偏头痛'] } });
    render(<Step1Intake />);
    const chronic = within(screen.getByRole('group', { name: '慢病史' }));
    const extra = chronic.getByPlaceholderText('其他慢病补充（选填）') as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: '沿用档案记录' }));
    expect(chronic.getByRole('button', { name: '高血压' }).getAttribute('aria-pressed')).toBe('true');
    expect(extra.value).toBe('偏头痛');
    fireEvent.click(chronic.getByRole('button', { name: '不清楚' }));
    expect(extra.value).toBe('');
    expect(chronic.getByRole('button', { name: '不清楚' }).matches('.ui-capsule.is-neutral[aria-pressed="true"]')).toBe(true);
    expect(chronic.getByRole('button', { name: '高血压' }).getAttribute('aria-pressed')).toBe('false');
    expect(store().safetyScreen.chronic_diseases).toMatchObject({ state: 'unknown', values: [], original_text: null });
    fireEvent.click(chronic.getByRole('button', { name: '无' }));
    expect(chronic.getByRole('button', { name: '无' }).matches('.ui-capsule.is-neutral[aria-pressed="true"]')).toBe(true);
    expect(chronic.getByRole('button', { name: '不清楚' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chronic.getByRole('button', { name: '糖尿病' }));
    fireEvent.change(extra, { target: { value: '偏头痛' } });
    expect(store().safetyScreen.chronic_diseases).toMatchObject({ state: 'present', values: ['糖尿病', '偏头痛'], original_text: '糖尿病、偏头痛' });
    fireEvent.click(chronic.getByRole('button', { name: '糖尿病' }));
    fireEvent.change(extra, { target: { value: '' } });
    expect(store().safetyScreen.chronic_diseases?.state).toBe('unconfirmed');
  });

  it('已封存首步回显旧日期且禁止修改', () => {
    useWorkbenchStore.setState({
      viewRoundIndex: 0,
      timeProcess: {
        onset_time: '2026-11-20', time_interval_to_now: '7天前', time_precision: 'day', time_source: 'operator_stated',
        progression_trend: 'unknown', past_treatments: { state: 'unobserved', items: [] }, original_text: null,
        confirmed_by: 'operator', described_at: null,
      },
    });
    render(<Step1Intake />);
    expect(screen.getByText('2026-11-20')).toBeTruthy();
    expect(screen.getByRole('button', { name: '今天' }).closest('fieldset')?.disabled).toBe(true);
    expect(screen.queryByTestId('goto-step2')).toBeNull();
  });
});

it('首页不再呈现快捷体感录入，即使恢复了旧值', () => {
  const legacy = { triggers: ['受凉吹风'], sensations: ['怕冷/恶寒'], patterns: ['夜间明显'] };
  useWorkbenchStore.setState({ quickSensations: legacy });
  render(<Step1Intake />);
  expect(screen.queryByLabelText('快捷体感与诱因')).toBeNull();
  expect(screen.queryByRole('group', { name: '常见诱因' })).toBeNull();
  expect(store().quickSensations).toEqual(legacy);
});

it.each([
  ['新建', null],
  ['旧草稿', { triggers: ['受凉吹风'], sensations: ['怕冷/恶寒'], patterns: [] }],
] as const)('%s：首步有效提交发送空快捷体感结构，并进入四诊', async (_, quick) => {
  const preflight = vi.spyOn(intakeApi, 'postPreflight').mockResolvedValue({ status: 200, body: { request_id: 'test', status: 'allow', intake_ref: 'intake-test' } });
  const supplement = vi.spyOn(intakeApi, 'postSupplement').mockImplementation(async ({ request_id, encounter_id, input_revision }) => ({ status: 200, body: { request_id, encounter_id, input_revision, status: 'ok', questions: [] } }));
  useWorkbenchStore.setState({
    profileInput: { ...store().profileInput, gender: 'female', age: 32 },
    chiefComplaint: '清涕反复两天',
    quickSensations: quick ? { triggers: [...quick.triggers], sensations: [...quick.sensations], patterns: [...quick.patterns] } : null,
  });
  try {
    render(<Step1Intake />);
    await act(async () => { fireEvent.click(screen.getByTestId('goto-step2')); });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ intake: expect.objectContaining({
      chief_complaint: '清涕反复两天', quick_sensations: { triggers: [], sensations: [], patterns: [] },
    }) }));
    expect(store().step).toBe(2);
  } finally {
    preflight.mockRestore();
    supplement.mockRestore();
  }
});
