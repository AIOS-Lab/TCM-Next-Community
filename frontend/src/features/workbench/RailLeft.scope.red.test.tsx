import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RailLeft from './RailLeft';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import * as workbenchModule from '../../store/useWorkbenchStore';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  inspectDraft: vi.fn(),
  restoreDraftExplicit: vi.fn(),
  sampleRequest: vi.fn(),
}));
const episodeState = vi.hoisted(() => ({
  data: [] as Array<{ episode_id: string; chief_complaint?: string }>,
}));
vi.mock('../../lib/client', () => ({ apiGet: mocks.apiGet, apiGetChecked: mocks.apiGet }));
vi.mock('../../api/feedback', () => ({ sampleRequest: mocks.sampleRequest }));
// 只替换网络函数，保留真实常量与 REINSPECT_CODES（draftRestore 依赖它们）
vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return {
    ...actual,
    inspectDraft: mocks.inspectDraft,
    restoreDraftExplicit: mocks.restoreDraftExplicit,
  };
});
vi.mock('../../api/queries', () => ({
  useProfiles: () => ({ data: [
    { profile_id: 'A', name: '甲', gender: 'male', age: 40 },
    { profile_id: 'B', name: '乙', gender: 'female', age: 35 },
  ], refetch: vi.fn(), isError: false }),
  useEpisodes: () => ({ data: episodeState.data, refetch: vi.fn(), isLoading: false, isError: false }),
}));
vi.mock('./SecondaryDrawer', () => ({ default: () => null }));

/** 纯读回执（§3.2 形状） */
function receipt(profileId = 'A', episodeId = 'ep-A', draftId = 'draft-A', version = 1) {
  return {
    schema_version: 'draft_receipt.v1',
    draft_id: draftId,
    state_version: version,
    generation_id: null,
    saved_at: 1,
    status: 'awaiting_operator_confirmation',
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    review_status: 'pending',
    scope: { profile_id: profileId, episode_id: episodeId, workflow_id: 'wf-A' },
  };
}

function presentResponse(profileId = 'A', episodeId = 'ep-A') {
  return {
    result: 'inspected',
    schema_version: 'draft_inspect.v1',
    status: 'present',
    scope: { profile_id: profileId, episode_id: episodeId },
    draft: { draft_id: 'draft-A' },
    receipt: receipt(profileId, episodeId),
    restorable: true,
    block_reason: null,
    delete_status_known: true,
  };
}

function absentResponse(profileId = 'A', episodeId = 'ep-A') {
  return {
    result: 'inspected',
    schema_version: 'draft_inspect.v1',
    status: 'absent',
    scope: { profile_id: profileId, episode_id: episodeId },
    draft: null,
    receipt: null,
    restorable: false,
    block_reason: null,
    delete_status_known: true,
  };
}

function restoredResponse(profileId = 'A', episodeId = 'ep-A') {
  const r = receipt(profileId, episodeId);
  return {
    result: 'restored',
    schema_version: 'draft_restore.v1',
    draft: { draft_id: 'draft-A', state_version: 1, saved_at: 1, chief_complaint: '甲主诉' },
    receipt: r,
    hydrated: true,
    session_state: 'AWAITING_OPERATOR_CONFIRMATION',
    session_version: 1,
    workflow_id: 'wf-A',
  };
}

beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: false } });
  localStorage.clear();
  episodeState.data = [];
  mocks.apiGet.mockReset();
  mocks.inspectDraft.mockReset();
  mocks.restoreDraftExplicit.mockReset();
  mocks.sampleRequest.mockReset();
  mocks.inspectDraft.mockResolvedValue(absentResponse());
  useWorkbenchStore.setState({
    railCollapsed: false,
    recordSelection: null,
    recordSelectionNotice: null,
    profileId: null,
    episodeId: null,
    step: 1,
    phase: 'idle',
    result: null,
    anchor: null,
    chiefComplaint: '',
    confirmedFacts: {},
    temporaryDrafts: [],
    encounterNavBusy: false,
    draftVerification: null,
    backendDraft: null,
    encounterContext: { kind: 'first_visit', workflowId: 'initial' },
    workflowId: 'initial',
    profileInput: {
      ...useWorkbenchStore.getState().profileInput,
      name: '',
      gender: 'male',
      age: 38,
      phone: '',
    },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('健康档案转交事件进入纯净 Step 1，重复触发不重复建档、无建档请求', async () => {
  useWorkbenchStore.setState({ railCollapsed: true, profileId: 'A', chiefComplaint: '旧现场主诉' });
  render(<RailLeft />);
  await act(async () => { window.dispatchEvent(new Event('tcm-profile-create-requested')); });
  await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
  expect(useWorkbenchStore.getState().step).toBe(1);
  expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
  expect(useWorkbenchStore.getState().railCollapsed).toBe(false);
  expect(screen.queryByTestId('new-profile-modal')).toBeNull();
  await act(async () => { window.dispatchEvent(new Event('tcm-profile-create-requested')); });
  expect(useWorkbenchStore.getState().profileId).toBeNull();
  expect(mocks.sampleRequest).not.toHaveBeenCalled();
});

describe('连续分析保存失败后重试安全', () => {
  it('左栏同人新开首次分析创建独立工作流并保全原输入', async () => {
    useWorkbenchStore.setState({ profileId: 'A', workflowId: 'first-existing', chiefComplaint: '原首次分析未分析内容' });
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]')!);
    await waitFor(() => expect((screen.getByRole('button', { name: '+ 开始新一轮分析' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '+ 开始新一轮分析' }));
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).not.toBe('first-existing'));
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
    expect(useWorkbenchStore.getState().profileId).toBe('A');
  });
  it('同档案分析落地改变分析版本后重新核验恢复能力，旧检查不得覆盖新结果', async () => {
    let resolveOld!: (value: null) => void;
    const prefetch = vi.spyOn(workbenchModule, 'prefetchEncounterRecoveryAdmission')
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValue({ verify: async () => true });
    useWorkbenchStore.setState({ profileId: 'A', episodeId: 'ep-A', encounterEpoch: 1 });
    render(<RailLeft />);
    expect(prefetch).toHaveBeenCalledTimes(1);
    await act(async () => { useWorkbenchStore.setState({ encounterEpoch: 2 }); });
    await waitFor(() => expect(prefetch).toHaveBeenCalledTimes(2));
    // 恢复能力不再占用全局空状态文案；旧检查迟回也不得打断当前档案页。
    await waitFor(() => expect(screen.getByText('全部档案')).toBeTruthy());
    await act(async () => { resolveOld(null); });
    expect(screen.getByText('全部档案')).toBeTruthy();
  });
  it('历史行再次打开来源选择会替换旧在途核验，旧结果不能提交', async () => {
    episodeState.data = [{ episode_id: 'ep-old', chief_complaint: '旧病程' }];
    useWorkbenchStore.setState({ profileId: 'A', chiefComplaint: '原现场' });
    let resolve!: (value: unknown) => void;
    mocks.apiGet.mockImplementation(() => new Promise((done) => { resolve = done; }));
    // A5：左栏当前档案复诊入口已删除；来源选择只从历史行或记录查看发起。
    render(<RailLeft />);
    const workflow = useWorkbenchStore.getState().workflowId;
    fireEvent.click(screen.getByTestId('episode-followup'));
    fireEvent.change(screen.getByTestId('followup-source-id-input'), { target: { value: 'old' } });
    fireEvent.click(screen.getByText('确认并发起复诊'));
    fireEvent.click(screen.getByTestId('episode-followup'));
    expect(screen.getAllByTestId('followup-source-dialog')).toHaveLength(1);
    await act(async () => resolve({ schema_version: 'episode_selection_reference.v1', profile_id: 'A', episode_id: 'old' }));
    expect(useWorkbenchStore.getState().workflowId).toBe(workflow);
    fireEvent.click(screen.getByText('取消'));
    expect(screen.queryByTestId('followup-source-dialog')).toBeNull();
  });
  it('目标变化时放弃确认不可继承到连续分析', async () => {
    useWorkbenchStore.setState({ profileId: 'A', chiefComplaint: '原现场' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('保存失败'); });
    await act(async () => { await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'B' }); });
    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('nav-abandon-toggle'));
    expect(screen.getByTestId('nav-abandon-confirm')).toBeTruthy();
    await act(async () => { await useWorkbenchStore.getState().requestEncounter({ kind: 'follow_up', profileId: 'A', sourceEpisodeId: 'old' }); });
    expect(screen.queryByTestId('nav-abandon-confirm')).toBeNull();
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('原现场');
  });
  it.each(['nav-retry', 'nav-abandon-toggle'])('%s 必须重新选择，不重放旧来源', async (button) => {
    useWorkbenchStore.setState({ profileId: 'A', chiefComplaint: '原现场' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('保存失败'); });
    await act(async () => {
      await useWorkbenchStore.getState().requestEncounter({ kind: 'start_follow_up', profileId: 'A', sourceEpisodeId: 'old' });
    });
    render(<RailLeft />);
    const workflow = useWorkbenchStore.getState().workflowId;
    fireEvent.click(screen.getByTestId(button));
    expect(screen.getByTestId('followup-source-dialog')).toBeTruthy();
    expect(useWorkbenchStore.getState().lastNavTarget).toBeNull();
    fireEvent.change(screen.getByTestId('followup-source-id-input'), { target: { value: 'new' } });
    let reject!: (error: Error) => void;
    mocks.apiGet.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.click(screen.getByText('确认并发起复诊'));
    await act(async () => reject(new Error('来源已删除')));
    expect(screen.getByTestId('followup-source-verify-error').textContent).toContain('来源已删除');
    expect(useWorkbenchStore.getState().workflowId).toBe(workflow);
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('原现场');
    fireEvent.click(screen.getByText('取消'));
    expect(screen.queryByTestId('nav-save-failure')).toBeNull();
    expect(screen.getByTestId('nav-unsaved-warning').textContent).toContain('尚未可靠保存');
  });
});

function selectPatient(name: string) {
  fireEvent.click(screen.getByText(name));
}

describe('档案行导航合同（A4）', () => {
  it('点击档案主行进入该档案工作面，不建立只读查看引用', async () => {
    mocks.apiGet.mockResolvedValue([{ episode_id: 'ep-A' }]);
    mocks.inspectDraft.mockResolvedValue(presentResponse());
    mocks.restoreDraftExplicit.mockResolvedValue(restoredResponse());
    render(<RailLeft />);
    selectPatient('甲');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('A'));
    const state = useWorkbenchStore.getState();
    expect(state.recordSelection).toBeNull();
    expect(state.step).toBe(1);
    expect(state.profileInput.name).toBe('甲');
    expect(state.backendDraft).toBeNull();
    expect(mocks.inspectDraft).not.toHaveBeenCalled();
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });

  it('切换到 B 后替换工作面身份，不把 A 的现场带入 B', async () => {
    render(<RailLeft />);
    selectPatient('甲');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('A'));
    const workflowA = useWorkbenchStore.getState().workflowId;
    const epochA = useWorkbenchStore.getState().navigationEpoch;
    selectPatient('乙');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('B'));
    const state = useWorkbenchStore.getState();
    expect(state.workflowId).not.toBe(workflowA);
    expect(state.navigationEpoch).toBeGreaterThan(epochA);
    expect(state.recordSelection).toBeNull();
    expect(state.profileInput.name).toBe('乙');
    expect(state.backendDraft).toBeNull();
    expect(mocks.inspectDraft).not.toHaveBeenCalled();
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });

  it('T04 组件层：A→B→A 以新的现场身份隔离迟到读取，不复活旧查看引用', async () => {
    render(<RailLeft />);
    selectPatient('甲');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('A'));
    const firstWorkflow = useWorkbenchStore.getState().workflowId;
    const firstEpoch = useWorkbenchStore.getState().navigationEpoch;
    selectPatient('乙');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('B'));
    selectPatient('甲');
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('A'));
    const state = useWorkbenchStore.getState();
    expect(state.workflowId).not.toBe(firstWorkflow);
    expect(state.navigationEpoch).toBeGreaterThan(firstEpoch + 1);
    expect(state.recordSelection).toBeNull();
    expect(state.backendDraft).toBeNull();
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });

  it('快照写入正常时可以切换分析', async () => {
    useWorkbenchStore.setState({ profileId: 'A', chiefComplaint: '未保存主诉' });
    const result = await useWorkbenchStore.getState().requestEncounter({ kind: 'follow_up', profileId: 'B', sourceEpisodeId: 'ep-B' });
    expect(result.status).toBe('opened');
    expect(useWorkbenchStore.getState().profileId).toBe('B');
  });

  it('快照写入失败不得切换并丢弃当前现场', async () => {
    useWorkbenchStore.setState({ profileId: 'A', chiefComplaint: '未保存主诉' });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    const result = await useWorkbenchStore.getState().requestEncounter({ kind: 'follow_up', profileId: 'B', sourceEpisodeId: 'ep-B' });
    expect(setItem).toHaveBeenCalled();
    expect(result.status).not.toBe('opened');
    expect(useWorkbenchStore.getState().profileId).toBe('A');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('未保存主诉');
  });
});
