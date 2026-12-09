import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RailLeft from './RailLeft';
import { pureStatePatch, useWorkbenchStore } from '../../store/useWorkbenchStore';

const mocks = vi.hoisted(() => ({
  apiGetChecked: vi.fn(),
  getEpisodeHistorySummary: vi.fn(),
  inspectDraft: vi.fn(),
  deleteEpisodeRecord: vi.fn(),
}));

const dataState = vi.hoisted(() => ({
  profiles: [] as Array<Record<string, unknown>>,
  episodes: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../lib/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/client')>();
  return {
    ...actual,
    apiGet: mocks.apiGetChecked,
    apiGetChecked: mocks.apiGetChecked,
  };
});

vi.mock('../../api/feedback', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/feedback')>();
  return {
    ...actual,
    getEpisodeHistorySummary: mocks.getEpisodeHistorySummary,
  };
});

vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return {
    ...actual,
    inspectDraft: mocks.inspectDraft,
  };
});

vi.mock('../../api/records', () => ({
  deleteEpisodeRecord: mocks.deleteEpisodeRecord,
}));

vi.mock('../../api/queries', () => ({
  useProfiles: () => ({ data: dataState.profiles, refetch: vi.fn(), isError: false }),
  useEpisodes: (pid: string | null) => ({
    data: pid ? dataState.episodes : [],
    refetch: vi.fn(),
    isLoading: false,
    isError: false,
  }),
}));

vi.mock('./SecondaryDrawer', () => ({ default: () => null }));

function archivedSummary(profileId: string, episodeId: string, withFollowUp = false) {
  const entries: Array<Record<string, unknown>> = [
    {
      workflow_id: `wf-${episodeId}-0`,
      round_index: 0,
      encounter_type: 'first_visit',
      sealed: true,
      archived_state: 'ARCHIVED_READONLY',
      recorded_at: 1795850000,
      confirmation_event_id: 'ev-c0',
      closure_event_id: 'ev-x0',
      archived_with_risk: false,
      prescription: {
        status: 'verified',
        reason: 'none',
        data: { prescription_name: '桂枝汤', herbs: [{ name: '桂枝', dose_gram: 9 }], confirmed_doses: 3, review_band: 'green' },
      },
      full_inference: { syndrome: '太阳中风证', prescription_name: '桂枝汤', herbs: [{ name: '桂枝', dose_gram: 9 }], suggested_doses: 3 },
      full_review: { decision: 'pass', band: 'green', opinion: '方证相符' },
      first_visit_snapshot: {
        step1_intake: {
          profile_snapshot: { name: '张三' },
          entry: null,
          chief_complaint: '恶风发热汗出',
          safety_screen: {},
          time_process: null,
        },
        intake_capture: { current: [], history: [] },
      },
    },
  ];
  if (withFollowUp) {
    entries.push({
      workflow_id: `wf-${episodeId}-1`,
      round_index: 1,
      encounter_type: 'follow_up',
      sealed: true,
      archived_state: 'ARCHIVED_READONLY',
      recorded_at: 1795950000,
      confirmation_event_id: 'ev-c1',
      closure_event_id: 'ev-x1',
      archived_with_risk: false,
      prescription: {
        status: 'verified',
        reason: 'none',
        data: { prescription_name: '桂枝加葛根汤', herbs: [{ name: '葛根', dose_gram: 12 }], confirmed_doses: 3, review_band: 'green' },
      },
      full_inference: { syndrome: '太阳病项背强几几', prescription_name: '桂枝加葛根汤', herbs: [{ name: '葛根', dose_gram: 12 }], suggested_doses: 3 },
      full_review: { decision: 'pass', band: 'green', opinion: '复诊通过' },
      follow_up_snapshot: { execution_report: { adherence: 'as_prescribed' }, collection_answers: [], fixed_facts: [], last_surface: null },
    });
  }
  return {
    schema_version: 'episode_history_summary.v2' as const,
    profile_id: profileId,
    episode_id: episodeId,
    chief_complaint: '恶风发热汗出',
    reference_status: 'archived' as const,
    truncated: false,
    entries,
  };
}

beforeEach(() => {
  localStorage.clear();
  mocks.apiGetChecked.mockReset();
  mocks.getEpisodeHistorySummary.mockReset();
  mocks.inspectDraft.mockReset();
  mocks.deleteEpisodeRecord.mockReset();
  mocks.inspectDraft.mockResolvedValue({ result: 'inspected', schema_version: 'draft_inspect.v1', status: 'absent', restorable: false });
  dataState.profiles = [
    { profile_id: 'p-arch', name: '已归档甲', gender: 'male', age: 40, archive_state: 'archived', version: 1 },
    { profile_id: 'p-other', name: '其他乙', gender: 'female', age: 30, archive_state: 'unfinished', version: 1 },
  ];
  dataState.episodes = [];
  useWorkbenchStore.setState({
    ...pureStatePatch('wf-init'),
    leftSections: { profileOpen: true, catalogOpen: false },
    railCollapsed: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('缺陷 A：点击已归档档案与历史分析记录加载多页签只读视图', () => {
  it('点击无本地草稿的已归档档案自动载入初诊第 3 步只读视图，保持 recordSelection 为 null', async () => {
    mocks.apiGetChecked.mockResolvedValue([{ episode_id: 'ep-1', chief_complaint: '恶风发热汗出', created_at: 1795850000 }]);
    mocks.getEpisodeHistorySummary.mockResolvedValue(archivedSummary('p-arch', 'ep-1', false));

    render(<RailLeft />);
    fireEvent.click(screen.getByText('已归档甲'));

    await waitFor(() => expect(useWorkbenchStore.getState().viewRoundIndex).toBe(0));
    const st = useWorkbenchStore.getState();
    expect(st.profileId).toBe('p-arch');
    expect(st.episodeId).toBe('ep-1');
    expect(st.viewRoundStep).toBe(3);
    expect(st.roundViewStatus).toBe('ready');
    expect(st.viewedRoundData?.result?.inference?.prescription_name).toBe('桂枝汤');
    expect(st.recordSelection).toBeNull();
  });

  it('已归档档案包含复诊轮次时默认载入最新复诊轮次并填充全部 episodeRounds', async () => {
    mocks.apiGetChecked.mockResolvedValue([{ episode_id: 'ep-2', chief_complaint: '恶风发热汗出', created_at: 1795850000 }]);
    mocks.getEpisodeHistorySummary.mockResolvedValue(archivedSummary('p-arch', 'ep-2', true));

    render(<RailLeft />);
    fireEvent.click(screen.getByText('已归档甲'));

    await waitFor(() => expect(useWorkbenchStore.getState().viewRoundIndex).toBe(1));
    const st = useWorkbenchStore.getState();
    expect(st.episodeRounds.map((r) => r.round_index)).toEqual([0, 1]);
    expect(st.viewedRoundData?.result?.inference?.prescription_name).toBe('桂枝加葛根汤');
  });

  it('档案存在活跃本机待确认草稿时，点击档案行不自动进入历史只读视图', async () => {
    useWorkbenchStore.setState({
      profileId: 'p-arch',
      episodeId: 'ep-1',
      workflowId: 'wf-pending',
      phase: 'awaiting',
      step: 3,
      chiefComplaint: '未确认',
      result: { inference: { prescription_name: '桂枝汤', suggested_doses: 3 } } as never,
    });
    useWorkbenchStore.getState().upsertPendingDraft();
    // 回到首页纯净态再点击 p-arch
    useWorkbenchStore.setState({ ...pureStatePatch('wf-home'), pendingDrafts: useWorkbenchStore.getState().pendingDrafts });

    render(<RailLeft />);
    fireEvent.click(screen.getByText('已归档甲'));

    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('p-arch'));
    expect(mocks.apiGetChecked).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().viewRoundIndex).toBeNull();
  });

  it('异步切档守卫：点击甲后在途切换到乙，甲的迟到历史摘要不得覆盖乙', async () => {
    let resolveArchSummary!: (v: unknown) => void;
    mocks.apiGetChecked.mockImplementation(async (url: string) => {
      if (url.includes('p-arch')) return [{ episode_id: 'ep-1', created_at: 100 }];
      return [];
    });
    mocks.getEpisodeHistorySummary.mockImplementation(
      () => new Promise((resolve) => { resolveArchSummary = resolve; }),
    );

    render(<RailLeft />);
    fireEvent.click(screen.getByText('已归档甲'));
    await waitFor(() => expect(mocks.getEpisodeHistorySummary).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText('其他乙'));
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('p-other'));

    await act(async () => {
      resolveArchSummary(archivedSummary('p-arch', 'ep-1', false));
    });

    const st = useWorkbenchStore.getState();
    expect(st.profileId).toBe('p-other');
    expect(st.episodeId).toBeNull();
    expect(st.viewRoundIndex).toBeNull();
  });

  it('点击「历史分析记录（当前档案）」整行直接载入该病程只读视图，不触发复诊弹窗', async () => {
    dataState.episodes = [{ episode_id: 'ep-hist', chief_complaint: '既往失眠分析' }];
    useWorkbenchStore.setState({ profileId: 'p-arch', profileInput: { ...useWorkbenchStore.getState().profileInput, name: '已归档甲' } });
    mocks.getEpisodeHistorySummary.mockResolvedValue(archivedSummary('p-arch', 'ep-hist', false));

    render(<RailLeft />);
    const item = await screen.findByTestId('episode-item');
    fireEvent.click(item);

    await waitFor(() => expect(useWorkbenchStore.getState().viewRoundIndex).toBe(0));
    expect(useWorkbenchStore.getState().episodeId).toBe('ep-hist');
    expect(screen.queryByTestId('followup-source-dialog')).toBeNull();
  });

  it('已载入的已归档病程走既有 DELETE-EPISODE 确认删除后退出只读并清空状态', async () => {
    dataState.episodes = [{ episode_id: 'ep-del-arch', chief_complaint: '要删除的归档记录' }];
    useWorkbenchStore.setState({
      profileId: 'p-arch',
      episodeId: 'ep-del-arch',
      workflowId: 'wf-del-arch',
      viewRoundIndex: 0,
      roundViewStatus: 'ready',
      viewedRoundData: {
        roundIndex: 0,
        workflowId: 'wf-orig',
        sealed: true,
        archivedState: 'ARCHIVED_READONLY',
        result: null,
        review: null,
        decision: null,
      },
    });
    mocks.deleteEpisodeRecord.mockResolvedValue({ result: 'deleted', profile_id: 'p-arch', episode_id: 'ep-del-arch' });

    render(<RailLeft />);
    fireEvent.click(screen.getByTestId('episode-delete'));
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    fireEvent.click(screen.getByTestId('delete-confirm'));

    await waitFor(() => expect(mocks.deleteEpisodeRecord).toHaveBeenCalledTimes(1));
    expect(mocks.deleteEpisodeRecord.mock.calls[0][0].expected_version).toBe(1);
    expect(useWorkbenchStore.getState().viewRoundIndex).toBeNull();
    expect(useWorkbenchStore.getState().episodeId).toBeNull();
  });
});
