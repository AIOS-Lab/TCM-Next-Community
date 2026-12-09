// P6.5–P6.7 整档案删除前端入口（组件层，网络替身）。
// 覆盖：影响预览、确认短语未填不发请求、服务端未确认不切换、当前档案解绑。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RailLeft from './RailLeft';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ProfileDeleteDialog from './ProfileDeleteDialog';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../api/feedback', () => ({ sampleRequest: request }));
vi.mock('./FeedbackPanel', () => ({ default: () => null }));
vi.mock('../../lib/feedbackLocal', () => ({ purgeFeedbackProfile: vi.fn(async () => undefined), inspectLocalOperationIntents: vi.fn(async () => ({ status: 'clear' })), FEEDBACK_CREATE_INTENT_KEY: 'legacy-test' }));

const PREVIEW = {
  profile_id: 'P1', profile_name: '甲', profile_version: 3,
  episode_count: 2, episode_ids: ['EP1', 'EP2'], feedback_note_count: 1,
  follow_up_admission_count: 1, preview_id: 'signed-preview', inventory_digest: 'a'.repeat(64), total_count: 9,
  deletes: ['档案画像与其全部病程（含草稿、事件、投影、确认记录）'],
  retains: ['自由对话会话（sessions/、chat-spaces/）与其他档案数据'],
  rebuilds: ['受影响共享摘要及目录向量按剩余原始对象重建'],
  confirmation_hint: '输入档案姓名 + 「删除档案」以确认',
  irreversible: true,
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, _options: unknown, work: (lock: object) => unknown) => work({}) } });
  request.mockReset();
  request.mockImplementation(async (path: string) => {
    if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
    if (path.endsWith('/delete-preview')) return PREVIEW;
    if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P1', command_id: path.split('/').pop(), state: 'prepared' };
    if (path.endsWith('/episodes')) return [];
    if (path.endsWith('/feedback-notes')) return { notes: [] };
    return { result: 'deleted', profile_id: 'P1', command_id: (request.mock.calls[request.mock.calls.length - 1]?.[1] as any)?.command_id, state: 'deleted' };
  });
  useWorkbenchStore.setState({ profileId: 'P1', episodeId: 'EP1', workflowId: 'WF1', navigationEpoch: 4, railCollapsed: false, leftSections: { profileOpen: true, catalogOpen: false } });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function mountProfiles() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><RailLeft /></QueryClientProvider>);
}

async function openPreview() {
  mountProfiles();
  fireEvent.click(await screen.findByText('甲', { selector: 'strong' }));
  fireEvent.click(await screen.findByRole('button', { name: '删除整份档案' }));
  await waitFor(() => expect(screen.getByRole('dialog', { name: '删除档案确认' })).toBeTruthy());
}

describe('整档案删除入口', () => {
  it('新建意图持久化后首次直发，不探查状态', async () => {
    const { acceptProfileDeletion, completeProfileDeletion } = await import('./profileDeletionRun');
    const intent = await acceptProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 }, PREVIEW, '甲删除档案', 'fresh-id');
    expect(JSON.parse(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')!)).toEqual(intent);
    expect((await completeProfileDeletion(intent)).status).toBe('deleted');
    expect(request.mock.calls.map(c => c[0])).toEqual(['/profiles/P1/delete']);
    expect(request).toHaveBeenCalledWith('/profiles/P1/delete', intent.request, 'POST', true);
  });

  it('恢复的原意图先查询，404 后仍以原载荷原键重放', async () => {
    const { acceptProfileDeletion, completeProfileDeletion, readProfileDeletionIntent } = await import('./profileDeletionRun');
    const intent = await acceptProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 }, PREVIEW, '甲删除档案', 'resume-id');
    const restored = readProfileDeletionIntent('P1')!;
    request.mockImplementation(async (path: string) => {
      if (path.includes('/delete-commands/')) throw Object.assign(new Error('未知'), { status: 404 });
      return { result: 'deleted', profile_id: 'P1', command_id: 'resume-id', state: 'deleted' };
    });
    expect((await completeProfileDeletion(restored)).status).toBe('deleted');
    expect(request.mock.calls).toEqual([
      ['/profiles/P1/delete-commands/resume-id', undefined, 'GET', true],
      ['/profiles/P1/delete', intent.request, 'POST', true],
    ]);
  });
  it('确认卡缺少版本时，队列用重新读取的版本请求预览', async () => {
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    const result = await enqueueProfileDeletion({ profile_id: 'P1', name: '甲' });
    expect(request).toHaveBeenCalledWith('/profiles/P1/delete-preview', { expected_version: 3 }, 'POST', true);
    expect(result.status).toBe('deleted');
  });

  it('重新读取仍缺少版本时恢复列表并通知，不发预览或删除请求', async () => {
    request.mockResolvedValue([{ profile_id: 'P1', version: null }]);
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    const result = await enqueueProfileDeletion({ profile_id: 'P1', name: '甲' });
    expect(result.status).toBe('failed');
    expect(request.mock.calls).toEqual([['/profiles']]);
    expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('重新读取后仍无法确认档案版本，暂不能删除');
  });

  it('服务端列表已无目标时仍可续办本机收尾，且不再发送删除', async () => {
    localStorage.setItem('tcm-next.profile-delete-intent.v1.P1', JSON.stringify({
      profile_id: 'P1', name: '甲', server_deleted: true,
      request: { command_id: 'original-delete', expected_version: 3, preview_id: 'signed-preview', inventory_digest: 'a'.repeat(64), confirmation: '甲删除档案' },
    }));
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [];
      throw new Error('本机收尾不应访问业务端点');
    });
    useWorkbenchStore.setState({ profileId: 'P2', chiefComplaint: '其他档案的当前分析' });
    mountProfiles();
    await waitFor(() => expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull());
    expect(screen.queryByRole('button', { name: /核验并续办删除/ })).toBeNull();
    expect(useWorkbenchStore.getState()).toMatchObject({ profileId: 'P2', chiefComplaint: '其他档案的当前分析' });
    expect(request.mock.calls.every(c => c[0] === '/profiles')).toBe(true);
  });

  it.each(['deleted', 'prepared', 'mismatched'])('页面加载只读核验残留删档命令：%s', async state => {
    const key = 'tcm-next.profile-delete-intent.v1.P1';
    const original = { profile_id: 'P1', name: '甲', server_deleted: false,
      request: { command_id: 'original-delete', expected_version: 3, preview_id: 'signed-preview', inventory_digest: 'a'.repeat(64), confirmation: '甲删除档案' } };
    const statusPath = '/profiles/P1/delete-commands/original-delete';
    localStorage.setItem(key, JSON.stringify(original));
    request.mockImplementation(async (path: string) => path === statusPath ? {
      result: 'status', profile_id: 'P1', command_id: state === 'mismatched' ? 'other' : 'original-delete',
      state: state === 'prepared' ? 'prepared' : 'deleted',
    } : []);
    mountProfiles();
    await waitFor(() => expect(request).toHaveBeenCalledWith(statusPath, undefined, 'GET', true));
    if (state === 'deleted') {
      await waitFor(() => expect(localStorage.getItem(key)).toBeNull());
      await waitFor(() => expect(screen.queryByRole('button', { name: /核验并续办删除/ })).toBeNull());
    } else {
      expect(await screen.findByRole('button', { name: '核验并续办删除「甲」' })).toBeTruthy();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
    }
    expect(request.mock.calls.filter(([path]) => path === statusPath)).toHaveLength(1);
    expect(request.mock.calls.some(([path]) => String(path).endsWith('/delete'))).toBe(false);
  });

  it('原命令状态不可核验时保留请求且不自动重发', async () => {
    const original = { profile_id: 'P1', name: '甲', server_deleted: false,
      request: { command_id: 'original-delete', expected_version: 3, preview_id: 'signed-preview', inventory_digest: 'a'.repeat(64), confirmation: '甲删除档案' } };
    localStorage.setItem('tcm-next.profile-delete-intent.v1.P1', JSON.stringify(original));
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [];
      throw Object.assign(new Error('存储暂时不可达'), { status: 503 });
    });
    mountProfiles();
    fireEvent.click(await screen.findByRole('button', { name: '核验并续办删除「甲」' }));
    fireEvent.click(await screen.findByRole('button', { name: '核验并续办' }));
    // 后台合同：确认后弹窗立即移交，失败不再要求弹窗停留；通知必须指向待核验入口。
    const { profileDeletionJob } = await import('./profileDeletionRun');
    await waitFor(() => expect(profileDeletionJob('P1')?.state).toBe('failed'));
    expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('核验并续办');
    expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull();
    expect(JSON.parse(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')!)).toEqual(original);
    expect(request.mock.calls.some(c => String(c[0]).endsWith('/delete'))).toBe(false);
  });

  it('确认卡只呈现档案业务信息，不展示工程清单，也不要求手动输入', async () => {
    await openPreview();
    await screen.findByTestId('delete-summary-name');
    expect(screen.getByText('删除后不可恢复。')).toBeTruthy();
    expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲');
    expect(screen.getByTestId('delete-summary-age')).toBeTruthy();
    expect(screen.getByTestId('delete-summary-created')).toBeTruthy();
    expect(screen.getByTestId('delete-summary-followup')).toBeTruthy();
    expect(screen.queryByLabelText('删除确认短语')).toBeNull();
    expect(screen.queryByText(/自由对话会话/)).toBeNull();
    expect(screen.queryByText(/受影响共享摘要及目录向量/)).toBeNull();
    expect(screen.queryByText(/删除对象/)).toBeNull();
    expect(request.mock.calls.some(c => String(c[0]).endsWith('/delete'))).toBe(false);
  });

  it('确认卡按档案真实字段展示年龄、日期、诉求与复诊情况', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: '女', birth_year: 1990, created_at: 1700000000, version: 3 }];
      if (path.endsWith('/episodes')) return [
        { episode_id: 'e1', chief_complaint: '咳嗽两周', encounter_type: 'first_visit', created_at: 1700000100 },
        { episode_id: 'e2', chief_complaint: '复诊调方', encounter_type: 'follow_up', created_at: 1700000200 },
      ];
      if (path.endsWith('/history-summary')) return { entries: path.includes('/e1/') ? [{ round_index: 0 }, { round_index: 1 }] : [] };
      if (path.endsWith('/delete-preview')) return PREVIEW;
      return [];
    });
    render(<ProfileDeleteDialog target={{ profile_id: 'P1', name: '甲', version: 3 }} onClose={() => {}} onDeleted={() => {}} />);
    await screen.findByTestId('delete-summary-name');
    expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲');
    expect(screen.getByTestId('delete-summary-age').textContent).toBe(`${new Date().getFullYear() - 1990} 岁`);
    expect(screen.getByTestId('delete-summary-created').textContent).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(screen.getByTestId('delete-summary-complaint').textContent).toBe('复诊调方');
    expect(screen.getByTestId('delete-summary-followup').textContent).toBe('有（1 次）');
  });

  it('确认值由已核验档案名自动生成，服务端拒绝时保留当前分析', async () => {
    await openPreview();
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) return PREVIEW;
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/feedback-notes')) return { notes: [] };
      // 状态查询 404 表示未登记，执行器按契约继续发送删除；删除本身返回 422 才算服务端拒绝。
      if (path.includes('/delete-commands/')) throw Object.assign(new Error('未登记'), { status: 404, code: 'not_found', body: {} });
      throw Object.assign(new Error('确认短语必须为「甲删除档案」'), { status: 422, code: 'validation_failed', body: {} });
    });
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    // 确认后弹窗按后台合同立即移交；服务端拒绝以状态栏与续办入口承接，不再弹窗停留。
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('核验并续办'));
    const call = request.mock.calls.find(c => String(c[0]).endsWith('/delete'));
    expect((call![1] as Record<string, unknown>).confirmation).toBe('甲删除档案');
    expect(useWorkbenchStore.getState().profileId).toBe('P1');
    expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull();
  });

  it('删除成功后解绑当前档案并回到待指定档案本人', async () => {
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
    const call = request.mock.calls.find(c => String(c[0]).endsWith('/delete'));
    expect(call).toBeTruthy();
    expect((call![1] as Record<string, unknown>).preview_id).toBe('signed-preview');
    expect((call![1] as Record<string, unknown>).inventory_digest).toBe('a'.repeat(64));
    expect((call![1] as Record<string, unknown>).expected_version).toBe(3);
  });

  it('确认删除后原命令落盘即隐藏档案，服务端删除在后台完成', async () => {
    let resolveDelete!: (value: unknown) => void;
    const deleteGate = new Promise(resolve => { resolveDelete = resolve; });
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) return PREVIEW;
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P1', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/delete')) await deleteGate;
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/feedback-notes')) return { notes: [] };
      return { result: 'deleted', profile_id: 'P1', command_id: body?.command_id, state: 'deleted' };
    });
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    // 关键合同：不等逐项删除返回；对话框消失、目标从可见档案撤下、入口进入运行态。
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull());
    await waitFor(() => expect(screen.queryByRole('button', { name: '后台删除处理中「甲」' })).toBeTruthy());
    const select = screen.getByTestId('profile-list');
    expect(select.querySelector('[data-profile-id="P1"]')).toBeNull();
    expect(useWorkbenchStore.getState().profileId).toBe('P1');
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).not.toBeNull();
    resolveDelete(undefined);
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('服务端档案已删除'));
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull();
    expect(request.mock.calls.filter(c => String(c[0]).endsWith('/delete'))).toHaveLength(1);
  });

  it('确认历史档案删除后使用列表恢复的初始版本，档案保持撤下', async () => {
    let deleted = false;
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') {
        if (deleted) return [];
        const version = request.mock.calls.filter(call => call[0] === '/profiles').length === 1 ? null : 1;
        return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version }];
      }
      if (path.endsWith('/delete-preview')) return { ...PREVIEW, profile_version: 1 };
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P1', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/delete')) {
        deleted = true;
        return { result: 'deleted', profile_id: 'P1', command_id: body.command_id, state: 'deleted' };
      }
      return [];
    });
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('服务端档案已删除'));
    expect(request).toHaveBeenCalledWith('/profiles/P1/delete-preview', { expected_version: 1 }, 'POST', true);
    expect(request.mock.calls.find(call => call[0] === '/profiles/P1/delete')?.[1]).toMatchObject({
      expected_version: 1, preview_id: PREVIEW.preview_id, inventory_digest: PREVIEW.inventory_digest,
    });
    expect(screen.queryByRole('option', { name: '甲' })).toBeNull();
  });

  it('后台删除失败时档案保持隐藏，原命令成为可续办入口', async () => {
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) return PREVIEW;
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P1', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/delete')) throw Object.assign(new Error('存储暂不可达'), { status: 503 });
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/feedback-notes')) return { notes: [] };
      return { result: 'deleted', profile_id: 'P1', command_id: body?.command_id, state: 'deleted' };
    });
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('后台删除未完成'));
    expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull();
    const select = screen.getByTestId('profile-list');
    expect(select.querySelector('[data-profile-id="P1"]')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: '核验并续办删除「甲」' })).toBeTruthy());
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).not.toBeNull();
    expect(request.mock.calls.filter(c => String(c[0]).endsWith('/delete'))).toHaveLength(1);
  });

  it('预览不可核验不阻止查看信息，后台失败后档案回到列表可再次删除', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) return { ...PREVIEW, irreversible: false };
      if (path.endsWith('/episodes')) return [];
      return { notes: [] };
    });
    mountProfiles();
    fireEvent.click(await screen.findByText('甲', { selector: 'strong' }));
  fireEvent.click(await screen.findByRole('button', { name: '删除整份档案' }));
    // 信息先行：确认卡立即打开且首帧可读，核验不在展示路径上。
    await waitFor(() => expect(screen.getByRole('dialog', { name: '删除档案确认' })).toBeTruthy());
    expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲');
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    // 后台核验失败：不留下完整命令，屏障解除，档案回到列表。
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('档案已回到列表'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull());
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull();
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P1')).toBeNull();
    expect(request.mock.calls.filter(c => String(c[0]).endsWith('/delete'))).toHaveLength(0);
  });

  it('可信原命令零意图拒绝只经显式确认解除，不永久锁死档案', async () => {
    const { readProfileDeletion } = await import('../../lib/profileDeletionLocal');
    mountProfiles();
    fireEvent.click(await screen.findByText('甲', { selector: 'strong' }));
  fireEvent.click(await screen.findByRole('button', { name: '删除整份档案' }));
    await screen.findByRole('dialog', { name: '删除档案确认' });
    request.mockImplementation(async (path: string, body: any) => {
      if (path.endsWith('/delete')) throw Object.assign(new Error('当前业务忙碌，尚未受理'), { status: 409, code: 'workflow_busy', body: { profile_id: 'P1', command_id: body.command_id, no_deletion_intent: true } });
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P1', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/delete-preview')) return PREVIEW;
      return [];
    });
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    // 零意图拒绝仍然不能自动释放；只是从弹窗等待改为通知与待核验入口。
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('此次删除未受理'));
    await waitFor(() => expect(readProfileDeletion('P1')?.state).toBe('pending'));
    expect(useWorkbenchStore.getState().profileId).toBe('P1');
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '核验并续办删除「甲」' }));
    fireEvent.click(await screen.findByRole('button', { name: '重新确认删除' }));
    await waitFor(() => expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull());
    expect(readProfileDeletion('P1')).toBeNull();
    // 确认卡就绪即可删除，不再要求二次输入。
    expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false);
    expect(request.mock.calls.filter(c => String(c[0]).endsWith('/delete'))).toHaveLength(1);
  });

  it('清理回执写失败后刷新仍可凭ID-only标记续办，零再次删除', async () => {
    const { pendingProfileDeletes } = await import('./ProfileDeleteDialog');
    await openPreview();
    const setItem = Storage.prototype.setItem;
    const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith('tcm-next.profile-cleanup-ack.v1.')) throw new Error('合成回执写失败');
      return setItem.call(this, key, value);
    });
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toBe('档案已删除。'));
    expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull();
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull();
    expect(pendingProfileDeletes()).toEqual([]);
    expect(screen.queryByRole('button', { name: /核验并续办删除/ })).toBeNull();
    failure.mockRestore(); cleanup();
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [];
      throw new Error('本标签清理不得重发业务请求');
    });
    mountProfiles();
    const { readProfileDeletion, hasProfileCleanupDone } = await import('../../lib/profileDeletionLocal');
    const marker = readProfileDeletion('P1')!;
    await waitFor(() => expect(hasProfileCleanupDone('P1', marker.command_id)).toBe(true));
    expect(screen.queryByRole('button', { name: /核验并续办删除/ })).toBeNull();
    expect(request.mock.calls.filter(c => String(c[0]).endsWith('/delete'))).toHaveLength(1);
  });

  it('清理完成后刷新不再把同一档案重新列为待办', async () => {
    const { pendingProfileDeletes } = await import('./ProfileDeleteDialog');
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('本标签已清理'));
    const { hasProfileCleanupDone } = await import('../../lib/profileDeletionLocal');
    const marker = JSON.parse(localStorage.getItem('tcm-next.profile-deletion.v1.P1')!);
    expect(marker.state).toBe('deleted');
    expect(hasProfileCleanupDone('P1', marker.command_id)).toBe(true);
    // 新 Document 读不到上一标签的收据；设备级收尾事实必须独立成立，不能再次要求清理。
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('tcm-next.profile-cleanup-ack.v1.')) localStorage.removeItem(key);
    }
    expect(pendingProfileDeletes().find(t => t.profile_id === 'P1')).toBeUndefined();
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P1')).not.toBeNull();
  });

  it('真实发送结果未知后保留当前现场，但屏障拒绝旧回调与自动写回', async () => {
    const { captureAsyncScope, isCurrentScope } = await import('../../store/useWorkbenchStore');
    const { profileIsDeleted } = await import('../../lib/profileDeletionLocal');
    useWorkbenchStore.setState({ chiefComplaint: '当前原文不得丢失' });
    const scope = captureAsyncScope();
    await openPreview();
    request.mockImplementation(async (path: string) => {
      if (path.endsWith('/delete')) throw new Error('真实传输结果未知');
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) return PREVIEW;
      return [];
    });
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    // 结果未知不许自动解释为成功或失败；原命令和现场都必须保留。
    await waitFor(() => expect(useWorkbenchStore.getState().profileDeletionNotice).toContain('后台删除未完成'));
    expect(screen.queryByRole('dialog', { name: '删除档案确认' })).toBeNull();
    expect(profileIsDeleted('P1')).toBe(true);
    expect(isCurrentScope(scope)).toBe(false);
    expect(useWorkbenchStore.getState().profileId).toBe('P1');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('当前原文不得丢失');
    expect(useWorkbenchStore.getState().strictSaveActiveEncounter((await import('../../store/useWorkbenchStore')).snapshotFromState(useWorkbenchStore.getState())).ok).toBe(false);
  });

  it('复制sessionStorage的新Document不能继承旧Document清理回执', async () => {
    const first = await import('../../lib/profileDeletionLocal');
    first.recordProfileCleanup('P1', 'delete-copy', 'complete');
    expect(first.hasProfileCleanupReceipt('P1', 'delete-copy')).toBe(true);
    const copied = Object.fromEntries(Object.keys(sessionStorage).map(key => [key, sessionStorage.getItem(key)!]));
    vi.resetModules();
    const next = await import('../../lib/profileDeletionLocal');
    sessionStorage.clear();
    for (const [key, value] of Object.entries(copied)) sessionStorage.setItem(key, value);
    expect(next.hasProfileCleanupReceipt('P1', 'delete-copy')).toBe(false);
    next.recordProfileCleanup('P1', 'delete-copy', 'failed');
    expect(next.hasProfileCleanupReceipt('P1', 'delete-copy')).toBe(false);
    expect(first.hasProfileCleanupReceipt('P1', 'delete-copy')).toBe(true);
    next.recordProfileCleanup('P1', 'delete-copy', 'complete');
    expect(next.hasProfileCleanupReceipt('P1', 'delete-copy')).toBe(true);
    const rows = Object.keys(localStorage).filter(key => key.startsWith('tcm-next.profile-cleanup-ack.v1.')).map(key => JSON.parse(localStorage.getItem(key)!));
    expect(new Set(rows.map(row => row.tab_id)).size).toBe(2);
  });
  it.each(['P1', 'P2'])('本机完整收尾精确处理装配sessionStorage归属%s', async (pid) => {
    const { ASSEMBLY_COMMAND_KEY } = await import('./assemblyCommand');
    const raw = JSON.stringify({ workflowId: 'WF1', profileId: pid, fingerprint: JSON.stringify({ workflowId: 'WF1', profileId: pid, chiefComplaint: '合成装配原文' }), commandId: 'asm-known' });
    sessionStorage.setItem(ASSEMBLY_COMMAND_KEY, raw);
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull());
    expect(sessionStorage.getItem(ASSEMBLY_COMMAND_KEY)).toBe(pid === 'P1' ? null : raw);
  });

  it('StrictMode 双挂载不重复入队，只发送一次删除', async () => {
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') return [{ profile_id: 'P9', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/P9/delete-preview')) return { ...PREVIEW, profile_id: 'P9' };
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P9', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/P9/delete')) return { result: 'deleted', profile_id: 'P9', command_id: body?.command_id, state: 'deleted' };
      return [];
    });
    render(<StrictMode><ProfileDeleteDialog target={{ profile_id: 'P9', name: '甲', version: 3 }} onClose={() => {}} onDeleted={() => {}} /></StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P9')).toBeNull());
    expect(request.mock.calls.filter(([path]) => String(path).endsWith('/P9/delete')).length).toBe(1);
    expect(request.mock.calls.filter(([path]) => String(path).endsWith('/P9/delete-preview')).length).toBe(1);
  });
});

describe('未完成删除命令的显式出口', () => {
  const blocked = (overrides: Record<string, unknown> = {}) => Object.assign(new Error('删除未完成，请保留原命令并核验后续办'), {
    status: 409,
    code: 'deleting',
    body: { error: { code: 'deleting' }, blocker: {
      command_id: 'stale-command', state: 'partial', completed_count: 0, total_count: 7,
      progress_revision: 0, can_release: true, can_resume: true, ...overrides,
    } },
  });

  /** 先让队列真实失败一次，把服务端阻塞记进本标签存储。 */
  async function primeBlocker(overrides: Record<string, unknown> = {}) {
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) throw blocked(overrides);
      return [];
    });
    const result = await enqueueProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 });
    expect(result.status).toBe('failed');
    cleanup();
  }

  it('零删除的旧命令经核验释放后可重新确认删除', async () => {
    await primeBlocker();
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/delete-recovery')) return { result: 'released', state: 'released', profile_id: 'P1', command_id: 'stale-command' };
      throw new Error('不应访问其他端点');
    });
    render(<ProfileDeleteDialog target={{ profile_id: 'P1', name: '甲', version: 3 }} onClose={() => {}} onDeleted={() => {}} />);
    expect(await screen.findByText('该档案有一条上次未完成的删除。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '放弃未完成命令并重新核验' }));
    await waitFor(() => expect(screen.getByText(/删除后不可恢复/)).toBeTruthy());
    const recovery = request.mock.calls.find(([path]) => String(path).endsWith('/delete-recovery'));
    expect(recovery?.[1]).toEqual({ command_id: 'stale-command', action: 'release', confirm: true });
    expect(screen.queryByRole('button', { name: '放弃未完成命令并重新核验' })).toBeNull();
    // 打开确认卡不再触发全库核验：整个恢复过程只有队列发出的一次删除预览。
    expect(request.mock.calls.filter(([path]) => String(path).endsWith('/delete-preview'))).toHaveLength(1);
  });

  it('已有进度的命令只提供继续完成，不提供放弃', async () => {
    await primeBlocker({ completed_count: 3, can_release: false });
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/episodes')) return [];
      if (path.endsWith('/delete-recovery')) return { result: 'deleted', state: 'deleted', profile_id: 'P1', command_id: 'stale-command' };
      throw new Error('不应访问其他端点');
    });
    const onDeleted = vi.fn();
    render(<ProfileDeleteDialog target={{ profile_id: 'P1', name: '甲', version: 3 }} onClose={() => {}} onDeleted={onDeleted} />);
    expect(await screen.findByText('该档案有一条上次未完成的删除。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '放弃未完成命令并重新核验' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '继续完成上次删除' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    const recovery = request.mock.calls.find(([path]) => String(path).endsWith('/delete-recovery'));
    expect(recovery?.[1]).toEqual({ command_id: 'stale-command', action: 'resume', confirm: true });
  });

  it('无法核验的阻塞说明不提供任何恢复动作', async () => {
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/delete-preview')) throw Object.assign(new Error('删除未完成'), { status: 409, code: 'deleting', body: { error: { code: 'deleting' }, blocker: { command_id: 7 } } });
      return [];
    });
    await enqueueProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 });
    cleanup();
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 }];
      if (path.endsWith('/episodes')) return [];
      throw new Error('不应访问其他端点');
    });
    render(<ProfileDeleteDialog target={{ profile_id: 'P1', name: '甲', version: 3 }} onClose={() => {}} onDeleted={() => {}} />);
    // 非法阻塞既不产生恢复动作，也不阻止确认：只按普通情况处理。
    await waitFor(() => expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲'));
    expect(screen.queryByRole('button', { name: '放弃未完成命令并重新核验' })).toBeNull();
    expect(screen.queryByRole('button', { name: '继续完成上次删除' })).toBeNull();
    expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('删除队列', () => {
  it('核验与摘要都未返回时，确认卡仍立即显示档案身份且可确认', async () => {
    request.mockImplementation(() => new Promise(() => undefined));
    render(<ProfileDeleteDialog
      target={{ profile_id: 'P1', name: '甲', gender: 'female', age: 30, created_at: 1790000000, version: 3 }}
      onClose={() => {}} onDeleted={() => {}} />);
    expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲');
    expect(screen.getByTestId('delete-summary-gender').textContent).toBe('女');
    expect(screen.getByTestId('delete-summary-age').textContent).toBe('30 岁');
    expect(screen.getByTestId('delete-summary-created').textContent).toMatch(/^20\d\d-\d\d-\d\d$/);
    // 病程尚未读取：不渲染未加载的行，也不显示“正在核验”。
    expect(screen.queryByTestId('delete-summary-followup')).toBeNull();
    expect(screen.queryByText('正在核验，请稍候…')).toBeNull();
    expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('连续确认两个档案：都立即写屏障，执行严格串行不重叠', async () => {
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    const events: string[] = [];
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') return [
        { profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 },
        { profile_id: 'P2', name: '乙', gender: 'female', version: 5 },
      ];
      if (path.endsWith('/P1/delete-preview')) { events.push('P1:preview'); return { ...PREVIEW, profile_id: 'P1' }; }
      if (path.endsWith('/P2/delete-preview')) { events.push('P2:preview'); return { ...PREVIEW, profile_id: 'P2', profile_name: '乙', profile_version: 5, preview_id: 'preview-p2' }; }
      if (path.endsWith('/P1/delete')) { events.push('P1:delete'); return { result: 'deleted', profile_id: 'P1', command_id: body.command_id, state: 'deleted' }; }
      if (path.endsWith('/P2/delete')) { events.push('P2:delete'); return { result: 'deleted', profile_id: 'P2', command_id: body.command_id, state: 'deleted' }; }
      if (path.includes('/delete-commands/')) {
        const pid = path.includes('/P1/') ? 'P1' : 'P2';
        events.push(`${pid}:status`);
        return { result: 'status', profile_id: pid, command_id: path.split('/').pop(), state: 'prepared' };
      }
      if (path.endsWith('/episodes')) return [];
      return [];
    });

    const first = enqueueProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 });
    // 入队是同步的：此刻屏障已写、档案已从界面撤下，不等前一个完成。
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P1')).not.toBeNull();
    const second = enqueueProfileDeletion({ profile_id: 'P2', name: '乙', version: 5 });
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P2')).not.toBeNull();

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe('deleted');
    expect(r2.status).toBe('deleted');
    // 严格串行：P2 的核验必须排在 P1 的删除之后，不并发争全局存储锁。
    expect(events).toEqual(['P1:preview', 'P1:delete', 'P2:preview', 'P2:delete']);
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBeNull();
    expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P2')).toBeNull();
  });

  it('前一项失败不阻塞队列，后一项照常完成', async () => {
    const { enqueueProfileDeletion } = await import('./profileDeletionRun');
    const events: string[] = [];
    request.mockImplementation(async (path: string, body: any) => {
      if (path === '/profiles') return [
        { profile_id: 'P1', name: '甲', gender: 'unknown', version: 3 },
        { profile_id: 'P2', name: '乙', gender: 'female', version: 5 },
      ];
      if (path.endsWith('/P1/delete-preview')) throw Object.assign(new Error('上次未完成'), { status: 409, code: 'deleting', body: { blocker: { command_id: 'old', state: 'prepared', completed_count: 0, total_count: 3, progress_revision: 1, can_release: true, can_resume: false } } });
      if (path.endsWith('/P2/delete-preview')) { events.push('P2:preview'); return { ...PREVIEW, profile_id: 'P2', profile_name: '乙', profile_version: 5, preview_id: 'preview-p2' }; }
      if (path.endsWith('/P2/delete')) { events.push('P2:delete'); return { result: 'deleted', profile_id: 'P2', command_id: body.command_id, state: 'deleted' }; }
      if (path.includes('/delete-commands/')) return { result: 'status', profile_id: 'P2', command_id: path.split('/').pop(), state: 'prepared' };
      if (path.endsWith('/episodes')) return [];
      return [];
    });

    const results = await Promise.all([
      enqueueProfileDeletion({ profile_id: 'P1', name: '甲', version: 3 }),
      enqueueProfileDeletion({ profile_id: 'P2', name: '乙', version: 5 }),
    ]);
    expect(results[0].status).toBe('failed');
    expect(results[1].status).toBe('deleted');
    expect(events).toEqual(['P2:preview', 'P2:delete']);
    // 失败项解除屏障回到列表；成功项保留已删除标记。
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P1')).toBeNull();
    expect(localStorage.getItem('tcm-next.profile-deletion.v1.P2')).not.toBeNull();
  });
});

// 组件单元层：损坏的删除记录不能被表现为空列表成功。
it('删除记录损坏时显示待核验提示', async () => {
 localStorage.setItem('tcm-next.profile-delete-intent.v1.P1', '{broken');
 mountProfiles();
 const alert = await screen.findByText('删除记录读取失败，删除结果待核验，请重新读取后核对。');
 expect(alert.getAttribute('role')).toBe('alert');
 expect(localStorage.getItem('tcm-next.profile-delete-intent.v1.P1')).toBe('{broken');
});
