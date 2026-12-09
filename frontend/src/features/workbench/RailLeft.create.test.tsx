import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RailLeft from './RailLeft';
import { pureStatePatch, useWorkbenchStore } from '../../store/useWorkbenchStore';

const { request, refetch, profileState, episodeIds } = vi.hoisted(() => ({
  request: vi.fn(),
  refetch: vi.fn(),
  episodeIds: [] as Array<string | null>,
  profileState: {
    isError: false,
    data: [] as Array<{ profile_id: string; name: string; birth_year?: number; age?: number; version?: number }>,
  },
}));
vi.mock('../../api/feedback', () => ({ sampleRequest: request }));
vi.mock('../../api/queries', () => ({
  useProfiles: () => ({ data: profileState.data, refetch, isError: profileState.isError }),
  useEpisodes: (profileId: string | null) => {
    episodeIds.push(profileId);
    return { data: [], refetch: vi.fn(), isLoading: false, isError: false };
  },
}));

beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: false } });
  localStorage.clear();
  request.mockReset();
  refetch.mockReset();
  episodeIds.length = 0;
  refetch.mockResolvedValue({ isError: false });
  profileState.isError = false;
  profileState.data = [];
  useWorkbenchStore.setState({
    ...pureStatePatch('wf-original'),
    railCollapsed: false,
    profileId: 'existing',
    chiefComplaint: '尚未完成的旧主诉',
    profileInput: {
      ...useWorkbenchStore.getState().profileInput,
      name: '原档案本人', gender: 'male', age: 40, phone: '13800000000',
    },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('新建档案与档案行导航', () => {
  it('新建档案直接回到纯净 Step 1，不弹窗也不即时创建档案', async () => {
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('rail-new-profile'));
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
    expect(useWorkbenchStore.getState().step).toBe(1);
    expect(useWorkbenchStore.getState().profileInput.name).toBe('');
    expect(useWorkbenchStore.getState().profileInput.phone).toBe('');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
    expect(screen.queryByTestId('new-profile-modal')).toBeNull();
    expect(request).not.toHaveBeenCalledWith('/profiles', expect.anything(), 'POST', expect.anything());
  });

  it('共用建档事件同样进入纯净工作面，重复触发不保留旧输入', async () => {
    render(<RailLeft />);
    fireEvent(window, new Event('tcm-profile-create-requested'));
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
    expect(screen.queryByTestId('new-profile-modal')).toBeNull();
    expect(useWorkbenchStore.getState().profileInput.name).toBe('');
  });

  it('点击档案主行经统一导航的 select_profile 意图进入', async () => {
    profileState.data = [{ profile_id: 'A', name: '甲', version: 1 }];
    const original = useWorkbenchStore.getState().requestEncounter;
    const request = vi.fn().mockResolvedValue({ status: 'opened', reason: 'none' });
    useWorkbenchStore.setState({ requestEncounter: request });
    try {
      render(<RailLeft />);
      fireEvent.click(screen.getByText('甲'));
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'select_profile',
        profileId: 'A',
        profileInput: expect.objectContaining({ name: '甲' }),
      }));
    } finally {
      useWorkbenchStore.setState({ requestEncounter: original });
    }
  });

  it('点击档案主行进入该档案工作面，而不是只读查看', async () => {
    profileState.data = [{ profile_id: 'age-target', name: '目标', birth_year: 1990, version: 1 }];
    render(<RailLeft />);
    fireEvent.click(screen.getByText('目标'));
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('age-target'));
    expect(useWorkbenchStore.getState().recordSelection).toBeNull();
    expect(useWorkbenchStore.getState().profileInput.age).toBe(new Date().getFullYear() - 1990);
  });

  it('开始新分析位于选中档案行，列表底部不再有重复的当前档案复诊', async () => {
    profileState.data = [{ profile_id: 'existing', name: '原档案本人', version: 1 }];
    render(<RailLeft />);
    fireEvent.click(within(screen.getByTestId('profile-list')).getByText('原档案本人'));
    const action = await screen.findByRole('button', { name: '+ 开始新一轮分析' });
    expect(action.closest('[data-testid="profile-drawer"]')).not.toBeNull();
    expect(screen.queryByTestId('rail-patient-followup-btn')).toBeNull();
    fireEvent.click(action);
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).not.toBe('wf-original'));
    expect(useWorkbenchStore.getState().profileId).toBe('existing');
  });

  it('未选中档案不显示缺少两类来源的草稿数字', () => {
    profileState.data = [
      { profile_id: 'existing', name: '当前', version: 1 },
      { profile_id: 'other', name: '其他', version: 1 },
    ];
    useWorkbenchStore.setState({
      pendingDrafts: [
        { workflowId: 'wf-a', profileId: 'existing', patientName: '当前' } as never,
        { workflowId: 'wf-b', profileId: 'other', patientName: '其他' } as never,
      ],
    });
    render(<RailLeft />);
    const list = screen.getByTestId('profile-list');
    expect(list.querySelector('[data-profile-id="existing"]')?.textContent).toContain('待确认 1');
    expect(list.querySelector('[data-profile-id="other"]')?.textContent).toContain('待确认 1');
    expect(list.querySelector('[data-testid="profile-draft-toggle"]')).toBeNull();
  });

  it('建档占位身份即使已填姓名也不请求该档案的病程', async () => {
    const workflowId = useWorkbenchStore.getState().workflowId;
    useWorkbenchStore.setState({
      profileId: `prof-${workflowId}`,
      profileInput: { ...useWorkbenchStore.getState().profileInput, name: '走查纯净-占位', gender: 'female', age: 34 },
    });
    render(<RailLeft />);
    await waitFor(() => expect(episodeIds.length).toBeGreaterThan(0));
    expect(episodeIds.every((id) => id === null)).toBe(true);
    expect(screen.queryByText(/历史分析记录读取失败/)).toBeNull();
  });

  it('刷新恢复的查看引用指向不存在档案时自动返回现场', async () => {
    profileState.data = [{ profile_id: 'existing', name: '原档案本人', version: 1 }];
    useWorkbenchStore.getState().openProfileRecord('prof-missing', { name: '缺失' });
    render(<RailLeft />);
    await waitFor(() => expect(useWorkbenchStore.getState().recordSelection).toBeNull());
    expect(screen.getByText(/原查看记录已不存在或已被删除/)).toBeTruthy();
  });

  it('查看历史记录时标题显示所指档案且专科目录仍可打开', () => {
    profileState.data = [{ profile_id: 'existing', name: '原档案本人', version: 1 }];
    useWorkbenchStore.getState().openProfileRecord('existing', { name: '原档案本人' });
    render(<RailLeft />);
    const header = screen.getByTestId('patient-popover-trigger');
    expect(header.textContent).toContain('原档案本人');
    expect(header.textContent).not.toContain('读取中');
    fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    fireEvent.click(screen.getByText('外感呼吸'));
    expect(screen.getByTestId('secondary-drawer')).toBeTruthy();
  });

  it('行内删除的辅助语义明确为整份档案', async () => {
    profileState.data = [{ profile_id: 'existing', name: '原档案本人', version: 1 }];
    render(<RailLeft />);
    expect(screen.getByTestId('profile-list').querySelector('[data-testid="profile-delete-btn"]')).toBeNull();
    fireEvent.click(within(screen.getByTestId('profile-list')).getByText('原档案本人'));
    expect(await screen.findByRole('button', { name: '删除整份档案' })).toBeTruthy();
  });

  it('列表读取失败时显示错误', () => {
    profileState.isError = true;
    render(<RailLeft />);
    expect(screen.getByRole('alert').textContent).toContain('档案列表读取失败');
  });
});
