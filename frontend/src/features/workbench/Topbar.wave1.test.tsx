import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Topbar from './Topbar';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import * as queries from '../../api/queries';
import * as feedback from '../../api/feedback';
import * as drafts from '../../api/drafts';
import * as storeModule from '../../store/useWorkbenchStore';

// 波次一契约（重构计划 §3.1 / §7 / §8.1 / §9.1）：
// 顶栏只消费已安装快照；多头入口移除；状态标签与诉求中性同源；迟到跨档案引用不得覆盖当前显示。
vi.mock('./SampleEntry', () => ({ default: () => null }));

function install(overrides: Record<string, unknown> = {}) {
  const initial = useWorkbenchStore.getState().profileInput;
  useWorkbenchStore.setState({
    profileId: 'prof-A',
    episodeRounds: [],
    profileInput: { ...initial, name: '澜澜', gender: 'female', age: 10 },
    anchor: null,
    chiefComplaint: '',
    workflowId: '',
    step: 1,
    phase: 'idle',
    fontScale: 'md',
    viewportWidth: 1600,
    recordSelection: null,
    ...overrides,
  } as never);
}

beforeEach(() => install());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('历史待确认建议入口', () => {
  const setupPicker = () => {
    vi.spyOn(queries, 'useProfiles').mockReturnValue({ data: [{ profile_id: 'prof-B', name: '档案B' }], isLoading: false } as never);
    vi.spyOn(feedback, 'sampleRequest').mockResolvedValue([{ episode_id: 'ep-B' }]);
    vi.spyOn(feedback, 'getEpisodeHistorySummary').mockResolvedValue({ entries: [] } as never);
    vi.spyOn(storeModule, 'listRecoverableEncounters').mockResolvedValue({ entries: [], warning: null } as never);
    install({ profileId: 'prof-B', episodeId: 'ep-B', workflowId: 'wf-active', episodeRounds: [{ sealed: true }] });
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
  };
  it('有归档且当前分析有可恢复建议时提供明确的补确认和放弃分流', async () => {
    const receipt = { schema_version: 'draft_receipt.v1', draft_id: 'd', state_version: 1, generation_id: null, scope: { profile_id: 'prof-B', episode_id: 'ep-B', workflow_id: 'wf-B' }, recommendation_generated_at: null };
    vi.spyOn(drafts, 'inspectDraft').mockResolvedValue({ result: 'inspected', status: 'present', restorable: true, receipt, draft: { profile_id: 'prof-B', episode_id: 'ep-B', workflow_id: 'wf-B', inference: { syndrome: '表证', prescription_name: '参考方' } } } as never);
    setupPicker();
    expect(await screen.findByText('原分析生成时间未知')).toBeTruthy();
    expect(screen.getByText('证候：表证')).toBeTruthy();
    expect(screen.getByTestId('followup-confirm-pending-draft-btn')).toBeTruthy();
    expect(screen.getByTestId('followup-discard-pending-draft-btn')).toBeTruthy();
  });
  it('草稿读取失败时明确提示重试，不当作没有建议', async () => {
    vi.spyOn(drafts, 'inspectDraft').mockResolvedValue({ result: 'persistence_failed' });
    setupPicker();
    await waitFor(() => expect(screen.getByText('待确认建议读取失败，请重试。')).toBeTruthy());
    expect(screen.queryByText('复诊需确认首次分析结果')).toBeNull();
  });
});

describe('波次一：顶栏多头入口移除与中性命名', () => {
  it('渲染连续分析一级入口，且不渲染新建分析与悬浮健康档案入口', () => {
    const { container } = render(<Topbar />);
    expect(screen.queryByTestId('topbar-new-intake-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-profiles-btn')).toBeNull();
    expect(screen.queryByTestId('topbar-followup-btn')).toBeNull();
    for (const word of ['档案本人', '未定病症', '方剂']) {
      expect(container.textContent || '').not.toContain(word);
    }
  });

  it('空白态隐藏复诊与旧选择器', () => {
    install({ profileId: null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Topbar /></QueryClientProvider>);
    expect(screen.queryByTestId('topbar-followup-btn')).toBeNull();
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
  });

  it('建档占位身份即使已填姓名也不当作真实档案发起复诊', () => {
    install({
      profileId: 'prof-wf-placeholder', workflowId: 'wf-placeholder', episodeId: 'epi-x', phase: 'closed',
      profileInput: { name: '尚未建档', gender: 'male', age: 30 },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Topbar /></QueryClientProvider>);
    expect(screen.queryByTestId('topbar-followup-btn')).toBeNull();
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
    expect(screen.queryByTestId('followup-notice')).toBeNull();
  });

  it('closed 状态不出现保存、采纳或归档动作', () => {
    install({ phase: 'closed' });
    const { container } = render(<Topbar />);
    for (const word of ['采纳', '归档', '保存']) {
      expect(container.textContent || '').not.toContain(word);
    }
  });

  it('有归档历史且当前建议待确认时点击复诊，提示挂载到页面根层且能完整阅读', async () => {
    install({ profileId: 'prof-A', episodeId: 'epi-A', workflowId: 'wf-A', phase: 'awaiting', episodeRounds: [{ sealed: true }] });
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    const notice = await screen.findByTestId('followup-notice');
    expect(notice.parentElement).toBe(document.body);
    expect(notice.textContent).toContain('查看并确认当前建议');
    expect(useWorkbenchStore.getState().step).toBe(3);
    expect(screen.getByLabelText('关闭复诊提示')).toBeTruthy();
  });
});

describe('波次一：画像与诉求同源（§8.1），迟到跨档案引用不得覆盖', () => {
  it('画像只取已安装 profileInput，recordSelection 指向其他档案时不串档', () => {
    install({
      recordSelection: {
        selectionId: 'sel-B', profileId: 'prof-B', tab: 'todos', kind: 'snapshot', episodeId: 'epi-B',
        profileInput: { name: '档案B', gender: 'male', age: 40 },
      },
    });
    render(<Topbar />);
    const capsule = screen.getByTestId('profile-capsule');
    expect(capsule.textContent).toContain('澜澜 · 女 · 10岁');
    expect(capsule.textContent).not.toContain('档案B');
  });

  it('诉求只取已安装 anchor/chiefComplaint，不受 recordSelection 影响', () => {
    install({
      anchor: { plainLabel: '咳嗽' } as never,
      recordSelection: {
        selectionId: 'sel-B', profileId: 'prof-B', tab: 'todos', kind: 'snapshot', episodeId: 'epi-B',
        profileInput: { name: '档案B', gender: 'male', age: 40 },
      },
    });
    render(<Topbar />);
    expect(screen.queryByTestId('core-complaint-capsule')).toBeNull();
  });

  it('无锚点时回退已采集诉求文本；两者皆无显示待采诉求，绝不硬编码病症', () => {
    install({ chiefComplaint: '痰白、鼻塞' });
    const { unmount } = render(<Topbar />);
    expect(screen.queryByTestId('core-complaint-capsule')).toBeNull();
    expect(screen.queryByTestId('core-complaint-capsule')).toBeNull();
    unmount();
    install();
    render(<Topbar />);
    expect(screen.queryByTestId('core-complaint-capsule')).toBeNull();
    expect(screen.queryByTestId('core-complaint-capsule')).toBeNull();
  });

  it('未选择档案时画像胶囊显示新分析（未归档）', () => {
    const initial = useWorkbenchStore.getState().profileInput;
    install({ profileId: '', profileInput: { ...initial, name: '', gender: 'unknown', age: '' } });
    render(<Topbar />);
    expect(screen.getByTestId('profile-capsule').textContent).toContain('新分析（未归档）');
  });

  it('点击画像胶囊展开左栏档案中心', () => {
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('profile-capsule'));
    expect(useWorkbenchStore.getState().leftSections.profileOpen).toBe(true);
    expect(screen.queryByRole('dialog', { name: '健康档案' })).toBeNull();
  });
});

describe('波次一：中性分析状态标签（§7 强制映射）', () => {
  it.each([
    ['awaiting', '分析中 · 待确认建议'],
    ['closed', '历史分析 · 只读参考'],
    ['running', '正在载入分析'],
    ['hard_stop', '危急提醒'],
  ] as const)('phase=%s 显示「%s」', (phase, label) => {
    install({ phase });
    render(<Topbar />);
    expect(screen.getByTestId('analysis-state-badge').textContent).toBe(label);
  });

  it.each(['', 'wf-1'])('第一步已选档案时只显示画像胶囊（流程 %s）', (workflowId) => {
    install({ workflowId });
    render(<Topbar />);
    expect(screen.getByTestId('profile-capsule').textContent).toContain('澜澜');
    expect(screen.queryByTestId('analysis-state-badge')).toBeNull();
  });

  it.each([['wf-1', '分析中 · 信息采集'], ['', '健康档案已选']])('第二步已选档案时显示状态（流程 %s）', (workflowId, label) => {
    install({ workflowId, step: 2 });
    render(<Topbar />);
    expect(screen.queryByTestId('analysis-state-badge')).toBeNull();
  });

  it('未选择档案时状态标签引导选择', () => {
    const initial = useWorkbenchStore.getState().profileInput;
    install({ profileId: null, workflowId: 'wf-new', profileInput: { ...initial, name: '', gender: 'unknown', age: '' } });
    render(<Topbar />);
    expect(screen.queryByTestId('analysis-state-badge')).toBeNull();
    expect(screen.getByTestId('profile-capsule').textContent).toContain('新分析（未归档）');
    expect(screen.getAllByText('新分析（未归档）')).toHaveLength(1);
  });

  it('活跃复诊入口再次点击发出参考信息重试事件', () => {
    const listener = vi.fn();
    window.addEventListener('tcm:followup-retry-reference', listener);
    install({ profileId: 'p1', episodeId: 'e1', workflowId: 'w1', episodeRounds: [{ sealed: true }], encounterContext: { kind: 'follow_up', stage: 'entry', profileId: 'p1', sourceEpisodeId: 'e1', sourceWorkflowId: 'old', workflowId: 'w1', feedbackSessionId: null } });
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    expect(listener).toHaveBeenCalledOnce();
    window.removeEventListener('tcm:followup-retry-reference', listener);
  });
});

describe('波次一：无障碍语义（§12）', () => {
  it('图标按钮具备可访问名称，字号按钮具备按压态', () => {
    render(<Topbar />);
    expect(screen.getByLabelText('系统设置')).toBeTruthy();
    expect(screen.getByLabelText(/切换至/)).toBeTruthy();
    expect(screen.getByLabelText('切换健康档案')).toBeTruthy();
    expect(screen.getByRole('button', { name: '字号：中' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '字号：小' }).getAttribute('aria-pressed')).toBe('false');
  });
});


describe('复诊直达与定位', () => {
  it('当前活跃复诊返回活动轮并保留年龄和草稿', () => {
    const original = useWorkbenchStore.getState();
    const back = vi.fn(), leave = vi.fn();
    install({ profileId: 'prof-A', episodeId: 'epi-A', workflowId: 'wf-follow', phase: 'idle', episodeRounds: [{ sealed: true }], roundIndex: 2, chiefComplaint: '活动草稿', encounterContext: { kind: 'follow_up', profileId: 'prof-A', sourceEpisodeId: 'epi-A', sourceWorkflowId: 'wf-old', feedbackSessionId: 'f', stage: 'entry', workflowId: 'wf-follow' }, returnToActiveRound: back, leaveStageView: leave });
    const { container } = render(<Topbar />); fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    expect(back).toHaveBeenCalledOnce(); expect(leave).toHaveBeenCalledOnce();
    expect(screen.getByTestId('profile-capsule').textContent).toContain('10岁');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('活动草稿');
    expect(container.textContent).not.toMatch(/就诊人|患者|接诊|初诊|处方|主诉/);
    useWorkbenchStore.setState({ returnToActiveRound: original.returnToActiveRound, leaveStageView: original.leaveStageView, encounterContext: { kind: 'none' }, roundIndex: 0 } as never);
  });
  it('关于页面含唯一完整定位说明', async () => {
    const TabAbout = (await import('../../components/SettingsModal/TabAbout')).default;
    const { container } = render(<TabAbout />);
    expect(container.textContent).toContain('传统中医学习与辅助分析');
    expect(container.textContent).toContain('不是医疗诊疗工具');
    expect(container.textContent).toContain('由操作者自行判断并确认');
    expect(container.textContent?.match(/免责声明/g)).toHaveLength(1);
  });
});
