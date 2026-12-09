import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import FollowupSourceDialog from './FollowupSourceDialog';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/client', () => ({ apiGet: api.get, apiGetChecked: api.get }));

const reference = (id: string) => ({ schema_version: 'episode_selection_reference.v1', profile_id: 'p', episode_id: id, chief_complaint: '', encounter_type: 'first_visit' });
let resolveReference: (value: unknown) => void;
const deferred = () => new Promise((resolve) => { resolveReference = resolve; });
const renderDialog = (close = vi.fn()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><FollowupSourceDialog profileId="p" preselectedEid={null} onClose={close} /></QueryClientProvider>);
};
const choose = (id: string) => fireEvent.change(screen.getByTestId('followup-source-id-input'), { target: { value: id } });
const confirm = () => fireEvent.click(screen.getByText('确认并发起复诊'));

beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({ profileId: 'p', phase: 'idle', encounterNavBusy: false, encounterContext: { kind: 'first_visit', workflowId: 'test' } });
  api.get.mockReset();
  api.get.mockImplementation((path: string) => path.endsWith('/episodes') ? Promise.resolve([]) : deferred());
});
afterEach(cleanup);

describe('连续分析选择真实 store 集成', () => {
  it('未选择来源不能提交，取消使待核验事务失效', async () => {
    const close = vi.fn();
    renderDialog(close);
    const initial = useWorkbenchStore.getState().workflowId;
    confirm();
    expect(screen.getByText(/请选择来源/)).toBeTruthy();
    choose('a'); confirm();
    fireEvent.click(screen.getByText('取消'));
    await act(async () => resolveReference(reference('a')));
    expect(close).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().workflowId).toBe(initial);
  });
  it('核验期间候选 A-B-A 变化使旧结果失效', async () => {
    renderDialog();
    const initial = useWorkbenchStore.getState().workflowId;
    choose('a'); confirm(); choose('b'); choose('a');
    await act(async () => resolveReference(reference('a')));
    expect(useWorkbenchStore.getState().workflowId).toBe(initial);
    expect(useWorkbenchStore.getState().encounterContext.kind).toBe('first_visit');
  });
  it('明确选择无来源后才创建无来源连续分析', async () => {
    renderDialog();
    fireEvent.click(screen.getByText(/本次不关联既有病程/));
    confirm();
    await waitFor(() => expect(useWorkbenchStore.getState().encounterContext).toMatchObject({ kind: 'follow_up', sourceEpisodeId: null }));
  });
  it('核验期间真实导航 A-B-A 后迟到结果不得覆盖新现场', async () => {
    const close = vi.fn();
    renderDialog(close);
    choose('a'); confirm();
    await act(async () => {
      await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'other' });
      await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'p' });
    });
    const workflow = useWorkbenchStore.getState().workflowId;
    await act(async () => resolveReference(reference('a')));
    expect(useWorkbenchStore.getState().workflowId).toBe(workflow);
    expect(useWorkbenchStore.getState().encounterContext.kind).toBe('first_visit');
    expect(close).not.toHaveBeenCalled();
  });
  it('同来源重复发起仍创建新工作流', async () => {
    api.get.mockImplementation((path: string) => path.endsWith('/episodes') ? Promise.resolve([]) : Promise.resolve(reference('a')));
    const view = renderDialog();
    choose('a'); confirm();
    await waitFor(() => expect(useWorkbenchStore.getState().encounterContext.kind).toBe('follow_up'));
    const previous = useWorkbenchStore.getState().workflowId;
    view.unmount();
    renderDialog(); choose('a'); confirm();
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).not.toBe(previous));
  });
  it('非数组列表作为失败显示而非空列表', async () => {
    api.get.mockResolvedValue({ invalid: true });
    renderDialog();
    expect(await screen.findByTestId('followup-source-list-error')).toBeTruthy();
    expect(screen.queryByText(/当前未读取到候选病程/)).toBeNull();
  });
});
