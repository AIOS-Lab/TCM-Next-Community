// 整病程删除入口（SPEC §6.5 第三行，jsdom 真实渲染）：
//   ① 确认短语缺失/不精确：不发请求（按钮禁用，点击无请求）；
//   ② deleted：请求体对齐后端 WorkbenchDeleteRequest 全字段，条目移除；
//   ③ deleting / version_conflict / persistence_failed(503)：各自如实提示且条目保留；
//   ④ 拿不到当前分析状态版本：不发请求并提示先打开该病程。
// 说明：mock 传输层 apiPost（lib/client），真实走 api/records.deleteEpisodeRecord，
// 以证明实际发出的请求体（含 target / confirmation），而非仅断言组件入参。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import RailLeft from './RailLeft';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const { apiPostMock, refetchEpisodesMock, episodesState } = vi.hoisted(() => {
  const episodesState = { list: [] as Array<Record<string, unknown>> };
  const refetchEpisodesMock = vi.fn(() => {
    // 模拟重新拉取：被删除的条目从列表消失
    episodesState.list = episodesState.list.filter((e) => e.episode_id !== 'ep-1');
  });
  const apiPostMock = vi.fn();
  return { apiPostMock, refetchEpisodesMock, episodesState };
});

vi.mock('../../api/queries', () => ({
  useProfiles: () => ({
    data: [{ profile_id: 'prof-1', name: '张三', gender: 'male', birth_year: 1990, relationship_tag: '本人' }],
    refetch: vi.fn(),
  }),
  useEpisodes: (pid: string | null) => ({
    data: pid === 'prof-1' ? episodesState.list : [],
    refetch: refetchEpisodesMock,
  }),
}));
vi.mock('../../lib/client', () => ({
  apiPost: (...args: unknown[]) => apiPostMock(...args),
  apiGet: () => Promise.reject(new Error('no network in unit test')),
  CONSULT_TIMEOUT_MS: 120_000,
  COMMAND_TIMEOUT_MS: 480_000,
  CONFIRM_TIMEOUT_MS: 60_000,
  DEFAULT_TIMEOUT_MS: 30_000,
}));

const EPISODES = [
  { profile_id: 'prof-1', episode_id: 'ep-1', chief_complaint: '不寐首次分析' },
  { profile_id: 'prof-1', episode_id: 'ep-2', chief_complaint: '咳嗽连续分析' },
];

function openDeleteDialog() {
  // popover 已展开时再点 trigger 会将其收起，先判后开
  if (!screen.queryByTestId('episode-list')) {
  }
  fireEvent.click(screen.getAllByTestId('episode-delete')[0]);
}

beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: false } });
  apiPostMock.mockReset();
  refetchEpisodesMock.mockClear();
  episodesState.list = EPISODES.map((e) => ({ ...e }));
  useWorkbenchStore.setState({
    workflowId: 'wf-del',
    profileId: 'prof-1',
    episodeId: 'ep-1',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 7 },
    backendDraft: null,
  });
});

afterEach(() => cleanup());

describe('整病程删除入口', () => {
  it('未勾选确认时不发送删除请求', () => {
    render(<RailLeft />);
    openDeleteDialog();
    expect((screen.getByTestId('delete-confirm') as HTMLButtonElement).disabled).toBe(true);

    expect(screen.queryByText('DELETE-EPISODE')).toBeNull();
    expect((screen.getByTestId('delete-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('delete-confirm'));
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it('勾选中文确认后发送请求（全字段对齐契约）；deleted 后条目移除并关闭对话框', async () => {
    apiPostMock.mockResolvedValue({
      result: 'deleted', profile_id: 'prof-1', episode_id: 'ep-1', command_id: 'cmd-x',
    });
    render(<RailLeft />);
    openDeleteDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    fireEvent.click(screen.getByTestId('delete-confirm'));

    await act(async () => {});
    expect(apiPostMock).toHaveBeenCalledTimes(1);
    expect(apiPostMock.mock.calls[0][0]).toBe('/workbench/records/delete');
    const body = apiPostMock.mock.calls[0][1] as Record<string, unknown>;
    expect(body.profile_id).toBe('prof-1');
    expect(body.episode_id).toBe('ep-1');
    expect(body.workflow_id).toBe('wf-del');
    expect(body.expected_version).toBe(7);
    expect(body.target).toBe('episode');
    expect(body.confirmation).toBe('DELETE-EPISODE');
    expect(typeof body.command_id).toBe('string');

    expect(refetchEpisodesMock).toHaveBeenCalled();
    // 对话框关闭且该条目已从列表移除
    expect(screen.queryByTestId('delete-confirm')).toBeNull();
    expect(document.querySelector('[data-episode-id="ep-1"]')).toBeNull();
    expect(document.querySelector('[data-episode-id="ep-2"]')).not.toBeNull();
  });

  it('deleting / version_conflict / persistence_failed 各自如实提示，条目保留、对话框不关闭', async () => {
    render(<RailLeft />);

    // deleting（409）
    apiPostMock.mockResolvedValueOnce({ result: 'deleting', error: { code: 'deleting' } });
    openDeleteDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    fireEvent.click(screen.getByTestId('delete-confirm'));
    await act(async () => {});
    expect(screen.getByTestId('delete-notice').textContent).toContain('删除正在进行中');
    expect(document.querySelector('[data-episode-id="ep-1"]')).not.toBeNull();

    // 关闭后重开，version_conflict（409）
    fireEvent.click(screen.getByTestId('delete-cancel'));
    openDeleteDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    apiPostMock.mockResolvedValueOnce({
      result: 'state_conflict', error: { code: 'version_conflict' }, message: '页面版本已过期',
    });
    fireEvent.click(screen.getByTestId('delete-confirm'));
    await act(async () => {});
    expect(screen.getByTestId('delete-notice').textContent).toContain('刷新');
    expect(document.querySelector('[data-episode-id="ep-1"]')).not.toBeNull();

    // 关闭后重开，503 persistence_failed
    fireEvent.click(screen.getByTestId('delete-cancel'));
    openDeleteDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    apiPostMock.mockResolvedValueOnce({
      result: 'persistence_failed', error: { code: 'persistence_failed', message: '存储不可用' },
    });
    fireEvent.click(screen.getByTestId('delete-confirm'));
    await act(async () => {});
    expect(screen.getByTestId('delete-notice').textContent).toContain('删除失败');
    expect(screen.getByTestId('delete-notice').textContent).toContain('存储不可用');
    expect(document.querySelector('[data-episode-id="ep-1"]')).not.toBeNull();
    expect(apiPostMock).toHaveBeenCalledTimes(3);
  });

  it('无法取得当前分析状态版本时不发请求，并提示先打开该病程', async () => {
    useWorkbenchStore.setState({ confirmMeta: null, backendDraft: null });
    render(<RailLeft />);
    openDeleteDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: '我确认删除此分析记录' }));
    fireEvent.click(screen.getByTestId('delete-confirm'));
    await act(async () => {});
    expect(apiPostMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('delete-notice').textContent).toContain('先在左侧打开该分析');
  });
});
