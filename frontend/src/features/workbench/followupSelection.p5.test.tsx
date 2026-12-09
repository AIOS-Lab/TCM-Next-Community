import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import Topbar from './Topbar';
import RailLeft from './RailLeft';
import { resolveProfileInput, validAge } from './followupSource';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import * as drafts from '../../api/drafts';

const data = vi.hoisted(() => ({ episodes: [] as Array<{ episode_id: string; chief_complaint: string }>, isError: false, refetch: vi.fn() }));
vi.mock('../../api/queries', () => ({
  useProfiles: () => ({ data: [{ profile_id: 'p', name: '测试档案', gender: 'unknown' }], refetch: vi.fn(), isError: false }),
  useEpisodes: () => ({ data: data.isError ? undefined : data.episodes, isError: data.isError, refetch: data.refetch }),
}));
vi.mock('../../lib/client', () => ({ apiGetChecked: vi.fn(async (path: string) => {
  if (path === '/profiles/p/episodes/ep-second/selection-reference') {
    return { schema_version: 'episode_selection_reference.v1', profile_id: 'p', episode_id: 'ep-second', chief_complaint: '病程乙', encounter_type: 'first_visit' };
  }
  throw new Error(`未配置的隔离请求: ${path}`);
}) }));
vi.mock('./SecondaryDrawer', () => ({ default: () => null }));
vi.mock('./SampleEntry', () => ({ default: () => null }));

const originalRequest = useWorkbenchStore.getState().requestEncounter;
const request = vi.fn().mockResolvedValue({ status: 'opened' });
const inspectDraft = vi.spyOn(drafts, 'inspectDraft');
beforeEach(() => {
  request.mockClear();
  inspectDraft.mockReset().mockResolvedValue({ result: 'inspected', status: 'absent' });
  data.episodes = [];
  data.isError = false;
  data.refetch.mockReset();
  useWorkbenchStore.setState({
    profileId: 'p', railCollapsed: false, step: 1,
    leftSections: { profileOpen: true, catalogOpen: false },
    profileInput: { ...useWorkbenchStore.getState().profileInput, name: '测试档案', gender: 'unknown', age: '' },
    encounterContext: { kind: 'first_visit', workflowId: 'test' },
    requestEncounter: request,
  });
});
afterEach(() => { cleanup(); useWorkbenchStore.setState({ requestEncounter: originalRequest }); });

const twoEpisodes = [
  { episode_id: 'ep-first', chief_complaint: '病程甲' },
  { episode_id: 'ep-second', chief_complaint: '病程乙' },
];

/**
 * A5：左栏「当前档案复诊」第三入口已删除。来源选择仍有两条真实入口：
 * 历史行（预选该行来源）与记录查看「复诊」（不预选，由操作者核验）。
 * 本函数走后者，用于覆盖零候选与读取失败等没有历史行的场景。
 */
function openSourceFromRecordView() {
  act(() => {
    useWorkbenchStore.getState().openProfileRecord('p', { name: '测试档案', gender: 'unknown', age: '' });
  });
  const selection = useWorkbenchStore.getState().recordSelection;
  if (!selection) throw new Error('记录查看引用未建立');
  act(() => {
    fireEvent(window, new CustomEvent('tcm-profile-record-followup', {
      detail: { profileId: 'p', profileInput: selection.profileInput, selectionId: selection.selectionId },
    }));
  });
}

describe('年龄真实性', () => {
  it.each([NaN, Infinity, -1, 151, 1.5, ' ', 'Infinity'])('非法年龄 %s 保持未知', (value) => {
    expect(validAge(value)).toBe('');
  });
  it('出生年按公历年差投影为年龄，未来出生年仍保持未知（ENG-OP-025）', () => {
    expect(resolveProfileInput({ birth_year: new Date().getFullYear() + 1 })?.age).toBe('');
    // 档案主体只持久化出生年；重启后顶栏年龄必须由权威投影恢复，而不是显示「年龄未采」。
    expect(resolveProfileInput({ birth_year: 1990 })?.age).toBe(new Date().getFullYear() - 1990);
    expect(validAge(0)).toBe(0);
    expect(validAge(120)).toBe(120);
  });
});

describe('P5 连续分析来源与未知画像隔离回归', () => {
  // 波次一：顶栏多头入口（新建分析/发起复诊）已按重构计划 §3.1 移除。
  // A5/A6：左栏「当前档案复诊」第三入口同时删除；复诊只保留顶栏主动作与
  // 历史行来源预选两种形态，二者都不在确认前导航。
  it('历史行单病程也须显示来源并经确认后才导航', () => {
    data.episodes = [twoEpisodes[0]];
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('profile-list').querySelector('[data-profile-id="p"]')!);
    expect(screen.getByTestId('profile-drawer')).toBeTruthy();
    request.mockClear();
    fireEvent.click(screen.getByTestId('episode-followup'));
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('ep-first')).toBeTruthy();
  });

  it('已打开档案且无待确认建议时，引导完成首次分析', async () => {
    data.episodes = twoEpisodes;
    useWorkbenchStore.setState({ phase: 'idle', episodeId: 'ep-first', workflowId: 'wf-first', episodeRounds: [{ sealed: true }] as never });
    render(<><Topbar /><RailLeft /></>);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    expect((await screen.findByRole('alert')).textContent).toContain('复诊需确认首次分析结果');
    expect(inspectDraft).toHaveBeenCalledWith('p', 'ep-first');
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
    expect(screen.queryByTestId('followup-source-dialog')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('已打开档案只显示当前病程的待确认建议和两项操作', async () => {
    useWorkbenchStore.setState({ phase: 'idle', episodeId: 'ep-first', workflowId: 'wf-first', episodeRounds: [{ sealed: true }] as never });
    inspectDraft.mockResolvedValue({
      result: 'inspected',
      status: 'present',
      restorable: true,
      receipt: {
        schema_version: 'draft_receipt.v1', draft_id: 'draft-first', state_version: 1, generation_id: null,
        saved_at: 0, status: 'pending', awaiting_state: 'awaiting', review_status: 'passed',
        scope: { profile_id: 'p', episode_id: 'ep-first', workflow_id: 'wf-old' },
      },
      draft: {
        schema_version: 'pending_draft.v1', draft_id: 'draft-first', profile_id: 'p', episode_id: 'ep-first',
        workflow_id: 'wf-old', status: 'awaiting', state_version: 1, saved_at: 0,
        facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] },
        inference: { syndrome: '表证' }, review: {},
      },
    });
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    expect(await screen.findByRole('dialog', { name: '待确认的历史建议' })).toBeTruthy();
    expect(screen.getByTestId('followup-confirm-pending-draft-btn')).toBeTruthy();
    expect(screen.getByTestId('followup-discard-pending-draft-btn')).toBeTruthy();
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('草稿读取失败时保留当前档案并提示重试', async () => {
    useWorkbenchStore.setState({ phase: 'idle', episodeId: 'ep-first', workflowId: 'wf-first', episodeRounds: [{ sealed: true }] as never });
    inspectDraft.mockRejectedValue(new Error('读取失败'));
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('topbar-followup-btn'));
    expect((await screen.findByRole('alert')).textContent).toContain('待确认建议读取失败，请重试');
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('无已安装画像时隐藏顶栏复诊入口', () => {
    const workflowId = useWorkbenchStore.getState().workflowId;
    useWorkbenchStore.setState({
      railCollapsed: true,
      profileId: `prof-${workflowId}`,
      profileInput: { ...useWorkbenchStore.getState().profileInput, name: '', gender: 'unknown', age: '' },
    });
    render(<><Topbar /><RailLeft /></>);
    expect(screen.queryByTestId('topbar-followup-btn')).toBeNull();
    expect(screen.queryByTestId('followup-profile-picker')).toBeNull();
    expect(screen.queryByTestId('followup-source-dialog')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('收起态点击健康档案必须打开健康档案区块', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('dock-profile'));
    expect(screen.getByTestId('profile-accordion-panel')).toBeTruthy();
    expect(screen.getByText('全部档案')).toBeTruthy();
  });

  it('健康档案区块先完全收起，再经收起态图标坞打开时恢复健康档案区块', () => {
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('patient-popover-trigger'));
    expect(screen.queryByTestId('profile-accordion-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('rail-collapse'));
    fireEvent.click(screen.getByTestId('dock-profile'));
    expect(screen.getByTestId('profile-accordion-panel')).toBeTruthy();
    expect(screen.getByText('全部档案')).toBeTruthy();
  });

  it('多病程下没有左栏快捷入口，历史行只预选被点击的那一条', () => {
    data.episodes = twoEpisodes;
    render(<RailLeft />);
    expect(screen.queryByTestId('rail-patient-followup-btn')).toBeNull();
    expect(screen.getAllByTestId('episode-followup')).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId('episode-followup')[1]);
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('ep-second')).toBeTruthy();
  });

  it('快捷新开首次分析不得将未知年龄和性别伪造成 38 岁男性', () => {
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('profile-list').querySelector('[data-profile-id="p"]')!);
    fireEvent.click(screen.getByRole('button', { name: '+ 开始新一轮分析' }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'new_encounter', profileId: 'p',
      profileInput: expect.objectContaining({ gender: 'unknown', age: '' }),
    }));
  });

  it('病程行只预选来源，确认前不导航', () => {
    data.episodes = twoEpisodes;
    render(<RailLeft />);
    fireEvent.click(screen.getAllByTestId('episode-followup')[1]);
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('ep-second')).toBeTruthy();
  });

  it('零候选时提供明确无来源选项，且不宣称没有历史', () => {
    render(<RailLeft />);
    openSourceFromRecordView();
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByText(/本次不关联既有病程/)).toBeTruthy();
    expect(screen.getByText(/不代表没有历史/)).toBeTruthy();
  });

  it('来源列表读取失败显示错误并保留手工输入和重试', () => {
    data.isError = true;
    render(<RailLeft />);
    openSourceFromRecordView();
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByTestId('followup-source-list-error')).toBeTruthy();
    expect(screen.getByLabelText(/病程 ID/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    expect(data.refetch).toHaveBeenCalled();
  });

  it('显式选择并核验第二条后才以该来源发起复诊', async () => {
    data.episodes = twoEpisodes;
    render(<RailLeft />);
    fireEvent.click(screen.getAllByTestId('episode-followup')[1]);
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('ep-second')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认并发起复诊' }));
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      kind: expect.stringMatching(/^(follow_up|start_follow_up)$/), profileId: 'p', sourceEpisodeId: 'ep-second',
    })));
  });

  it('未知性别不显示为男性', () => {
    render(<RailLeft />);
    expect(screen.getByTestId('patient-popover-trigger').textContent).not.toContain('男');
  });
});
