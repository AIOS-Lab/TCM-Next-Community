// 第二轮修复 SPEC §6.4 组件级交互验证（jsdom 真实渲染，非逻辑替身）：
// R-1 Gate 1 回顶与逐条缺失提示；R-2 Step 2 菜单可查但只读锁定。
// 布局计算与计算样式由 Playwright 真机浏览器承担，此处只断言 DOM 行为与状态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Step1Intake from './Step1Intake';
import SecondaryDrawer from './SecondaryDrawer';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

beforeEach(() => {
  document.body.innerHTML = '<div id="center-scroll"></div>';
  // jsdom 未实现 Element.scrollTo，用 spy 记录调用（真实浏览器走原生平滑滚动）
  (Element.prototype as any).scrollTo = vi.fn();
  useWorkbenchStore.setState({
    step: 1,
    anchor: null,
    chiefComplaint: '',
    candidateFacts: [],
    confirmedFacts: {},
    assemblyState: 'idle',
    assemblyError: null,
    assemblyArchetypes: [],
    currentClinicalContext: null,
    anchorRelation: null,
    workSurfaceStatus: 'fresh',
    generationId: null,
    profileInput: {
      name: '', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected',
    },
  });
  // 装配请求在组件测试中默认不发出真实网络调用
  (globalThis as any).fetch = vi.fn(() => Promise.reject(new Error('no network in unit test')));
});

afterEach(() => cleanup());

describe('R-1 Gate 1 回顶醒目提示', () => {
  it('档案沿用和时间快捷选项使用统一按钮样式', () => {
    render(<Step1Intake />);
    expect(screen.getByRole('button', { name: '沿用档案记录' }).classList.contains('btn')).toBe(true);
    for (const name of ['今天', '2–3天', '一周内', '半月以上', '长期反复']) {
      expect(screen.getByRole('button', { name }).classList.contains('ui-capsule')).toBe(true);
    }
  });

  it('缺失项时点击下一步：视口回顶 + 顶部逐条列出缺失原因', () => {
    render(<Step1Intake />);
    const btn = screen.getByTestId('goto-step2');
    fireEvent.click(btn);

    expect((Element.prototype as any).scrollTo).toHaveBeenCalled();
    const bar = screen.getByTestId('gate1-error-bar');
    expect(bar.getAttribute('role')).toBe('alert');
    expect(bar.textContent).toContain('请选择病症目录或填写自述');
  });

  it('补上任一有效来源后错误即时移除', () => {
    render(<Step1Intake />);
    fireEvent.click(screen.getByTestId('goto-step2'));
    expect(screen.getByTestId('gate1-error-bar').textContent).toContain('请选择病症目录或填写自述');

    act(() => useWorkbenchStore.getState().setProfileInput({ name: '张三' }));
    expect(screen.getByTestId('gate1-error-bar')).toBeTruthy();

    act(() => useWorkbenchStore.getState().setProfileInput({ gender: 'male' }));
    expect(screen.getByTestId('gate1-error-bar')).toBeTruthy();
    act(() => useWorkbenchStore.getState().setChiefComplaint('咳嗽'));
    expect(screen.queryByTestId('gate1-error-bar')).toBeNull();
  });

  it('性别和年龄标为辨证必填，联系方式仍可跳过', () => {
    render(<Step1Intake />);
    expect(screen.getAllByLabelText('必填').map(mark => mark.textContent)).toEqual(['*', '*']);
    expect(screen.queryByText('辨证必填')).toBeNull();
    expect(screen.getAllByText('选填')).toHaveLength(2);
    expect(screen.queryByText(/慢病随访联系|家庭档案索引/)).toBeNull();
  });

  it('手机号未填但其余齐备时不再弹软提示，直接发起确定性预检', async () => {
    act(() => useWorkbenchStore.getState().setProfileInput({ gender: 'male', age: 33 }));
    useWorkbenchStore.getState().setChiefComplaint('持续咳嗽');
    render(<Step1Intake />);
    fireEvent.click(screen.getByTestId('goto-step2'));
    expect(screen.queryByText('档案本人手机号未填写提醒')).toBeNull();
    expect(screen.queryByTestId('gate1-error-bar')).toBeNull();
    await waitFor(() => expect(useWorkbenchStore.getState().assemblyState).not.toBe('idle'));
    expect(globalThis.fetch).toHaveBeenCalled();
  });
});

describe('R-2 Step 2 菜单可查但只读锁定', () => {
  it('Step 2 点击二级病症：锚点不变 + 就地锁定提示 + 返回按钮', () => {
    useWorkbenchStore.setState({
      step: 2,
      anchor: { diseaseId: 'resp_common_cold', groupId: 'resp', plainLabel: '普通感冒' },
    });
    render(<SecondaryDrawer groupId="resp" onClose={() => {}} />);

    expect(screen.getByTestId('drawer-readonly-badge')).toBeTruthy();
    const items = screen.getAllByText(/感冒|咳嗽|哮喘|肺炎/);
    fireEvent.click(items[0]);

    expect(useWorkbenchStore.getState().anchor?.diseaseId).toBe('resp_common_cold');
    const notice = screen.getByTestId('anchor-lock-notice');
    expect(notice.textContent).toContain('当前四诊工作面已锁定');
    expect(screen.getByTestId('anchor-lock-back')).toBeTruthy();
  });

  it('点「返回第一步修改」回到 Step 1 且锚点保留', () => {
    useWorkbenchStore.setState({
      step: 2,
      anchor: { diseaseId: 'resp_common_cold', groupId: 'resp', plainLabel: '普通感冒' },
    });
    render(<SecondaryDrawer groupId="resp" onClose={() => {}} />);
    fireEvent.click(screen.getAllByText(/普通感冒 \/ 伤风受凉/)[0]);
    fireEvent.click(screen.getByTestId('anchor-lock-back'));

    expect(useWorkbenchStore.getState().step).toBe(1);
    expect(useWorkbenchStore.getState().anchor?.diseaseId).toBe('resp_common_cold');
  });

  it('Step 1 下点击二级病症正常更新锚点', () => {
    render(<SecondaryDrawer groupId="resp" onClose={() => {}} />);
    expect(screen.queryByTestId('drawer-readonly-badge')).toBeNull();
    const target = screen.getAllByText(/普通感冒 \/ 伤风受凉/)[0];
    fireEvent.click(target);
    expect(useWorkbenchStore.getState().anchor?.diseaseId).toBeTruthy();
  });

  it('危急重症入口触发安全提示且不改写普通病症锚点', () => {
    useWorkbenchStore.setState({
      step: 2,
      anchor: { diseaseId: 'resp_common_cold', groupId: 'resp', plainLabel: '普通感冒' },
    });
    render(<SecondaryDrawer groupId="emer" onClose={() => {}} />);
    fireEvent.click(screen.getAllByText(/剧烈压榨性胸痛 \/ 背部放射/)[0]);
    expect(screen.getByTestId('safety-notice')).toBeTruthy();
    expect(useWorkbenchStore.getState().anchor?.diseaseId).toBe('resp_common_cold');
  });
});

it.each([
  ['选择「外感呼吸」', 'resp'],
  ['普通感冒 / 伤风受凉', 'resp_common_cold'],
])('填好辨证资料后仅在左栏选择 %s 即可发起固定四诊', async (label, diseaseId) => {
  useWorkbenchStore.getState().setProfileInput({ gender: 'female', age: 0 });
  render(<><Step1Intake /><SecondaryDrawer groupId="resp" onClose={() => {}} /></>);
  fireEvent.click(diseaseId === 'resp' ? screen.getByRole('button', { name: /^选择「/ }) : screen.getAllByText(label, { exact: false })[0]);
  expect(useWorkbenchStore.getState().anchor?.diseaseId).toBe(diseaseId);
  expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
  fireEvent.click(screen.getByTestId('goto-step2'));
  expect(screen.queryByTestId('gate1-error-bar')).toBeNull();
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
});

it('旧档案有自述但缺辨证资料时聚焦性别并保留原输入', () => {
  useWorkbenchStore.getState().setChiefComplaint('夜间咳嗽');
  render(<Step1Intake />);
  fireEvent.click(screen.getByTestId('goto-step2'));
  expect(document.activeElement?.id).toBe('intake-gender');
  const alert = screen.getByText(/请补充性别、有效年龄/);
  expect(alert.getAttribute('role')).toBe('alert');
  expect(alert.previousElementSibling).toBe(screen.getByRole('textbox', { name: '手机号码' }).closest('.intake-basics-grid'));
  expect(useWorkbenchStore.getState().chiefComplaint).toBe('夜间咳嗽');
  expect(globalThis.fetch).not.toHaveBeenCalled();
});
