import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { sampleRequest, type Profile } from '../../api/feedback';
import ProfileCenterDetails from './ProfileCenterDetails';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('../../api/feedback', async (original) => ({ ...await original<object>(), sampleRequest: vi.fn() }));
vi.mock('./FeedbackPanel', () => ({ default: ({ sourceEpisode }: { sourceEpisode: string | null }) => <div>反馈来源：{sourceEpisode ?? '无'}</div> }));

const profile: Profile = { profile_id: 'synthetic-profile', name: '测试档案', gender: 'female', age: 0, version: 2 };
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('从可信接口回读号码，并通过版本化 PATCH 显式清除', async () => {
  const request = vi.mocked(sampleRequest);
  request.mockResolvedValueOnce({ profile_id: profile.profile_id, version: 2, phone: '000123' });
  request.mockResolvedValueOnce({ profile: { ...profile, version: 3 } });
  const saved = vi.fn();
  render(<ProfileCenterDetails profile={profile} onSaved={saved} />);
  fireEvent.click(screen.getByRole('button', { name: '修改档案' }));
  const phone = await screen.findByDisplayValue('000123');
  expect(request).toHaveBeenNthCalledWith(1, '/profiles/synthetic-profile/contact', undefined, 'GET', true);
  fireEvent.change(phone, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存档案修改' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(request).toHaveBeenNthCalledWith(2, '/profiles/synthetic-profile',
    expect.objectContaining({ expected_version: 2, profile: expect.objectContaining({ phone: null }) }), 'PATCH', true);
});

it('独立反馈可选历史来源，已完成记录可读全文', async () => {
  const request = vi.mocked(sampleRequest);
  request.mockResolvedValueOnce([{ episode_id: 'ep-synthetic', chief_complaint: '历史分析甲' }]);
  request.mockResolvedValueOnce({ notes: [{ feedback_id: 'done', operator_completed_at: 0 }] });
  request.mockResolvedValueOnce({ note: { feedback_id: 'done', messages: [{ text: '历史反馈原文' }] } });
  render(<ProfileCenterDetails profile={profile} onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '反馈近况' }));
  await screen.findByRole('option', { name: '历史分析甲' });
  fireEvent.change(screen.getByRole('combobox', { name: '历史来源' }), { target: { value: 'ep-synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: '继续反馈' }));
  expect(screen.getByText('反馈来源：ep-synthetic')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '已完成反馈' }));
  fireEvent.click(await screen.findByRole('button', { name: new Date(0).toLocaleString() }));
  expect(await screen.findByText('历史反馈原文')).toBeTruthy();
});

it('查看历史来源与完成反馈不改变当前分析身份且零写请求', async () => {
  const request = vi.mocked(sampleRequest);
  request.mockResolvedValueOnce([{ episode_id: 'ep-history', chief_complaint: '历史说明' }])
    .mockResolvedValueOnce({ notes: [{ feedback_id: 'note-history', operator_completed_at: 0 }] })
    .mockResolvedValueOnce({ note: { messages: [{ text: '历史反馈内容' }] } });
  useWorkbenchStore.setState({ profileId: 'active', episodeId: 'ep-active', workflowId: 'wf-active', navigationEpoch: 7 });
  const before = useWorkbenchStore.getState();
  const identity = [before.profileId, before.episodeId, before.workflowId, before.navigationEpoch];
  render(<ProfileCenterDetails profile={profile} onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '反馈近况' }));
  await screen.findByRole('option', { name: '历史说明' });
  fireEvent.change(screen.getByLabelText('历史来源'), { target: { value: 'ep-history' } });
  fireEvent.click(screen.getByRole('button', { name: '已完成反馈' }));
  fireEvent.click(await screen.findByRole('button', { name: new Date(0).toLocaleString() }));
  await screen.findByText('历史反馈内容');
  const after = useWorkbenchStore.getState();
  expect([after.profileId, after.episodeId, after.workflowId, after.navigationEpoch]).toEqual(identity);
  expect(request.mock.calls.every(([, , method]) => method === undefined || method === 'GET')).toBe(true);
});

it('历史反馈读取失败展示重试，不冒充空记录', async () => {
  vi.mocked(sampleRequest).mockRejectedValueOnce(new Error('unavailable'));
  render(<ProfileCenterDetails profile={profile} onSaved={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '已完成反馈' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: '重试读取' })).toBeTruthy();
  expect(screen.queryByText('暂无已完成反馈。')).toBeNull();
});
