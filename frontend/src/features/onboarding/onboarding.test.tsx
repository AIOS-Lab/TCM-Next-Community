import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Workbench from '../workbench/Workbench';
import SampleEntry from '../workbench/SampleEntry';
import catalog from '../../../../config/ui/provider-catalog.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { startDemo, exitDemo, useDemoOnboarding, ONBOARDING_KEY } from './demoCase';
import SpotlightTour from './SpotlightTour';
import CloudNoticeBanner, { READ_NOTICES_KEY } from './CloudNoticeBanner';
import CommunityDisclaimerModal, { DISCLAIMER_KEY } from '../../components/CommunityDisclaimerModal';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

function TourHarness() {
  const demo = useDemoOnboarding();
  return <>{demo.tour && <SpotlightTour key={demo.revision} />}</>;
}

const initialWorkbench = useWorkbenchStore.getState();
beforeEach(() => {
  exitDemo();
  useWorkbenchStore.setState({ ...initialWorkbench, profileId: null, episodeId: null, phase: 'idle', step: 1, viewStep: null }, true);
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  exitDemo();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('真实工作台 7 步聚光灯引导', () => {
  it('免责确认后直接启动真实工作台聚光灯（左栏展开、右栏收起），不写库', () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetcher);
    render(<><CommunityDisclaimerModal /><TourHarness /></>);
    const button = screen.getByRole('button', { name: '我已知情，用内置案例体验完整流程（30 秒）' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    expect(localStorage.getItem(DISCLAIMER_KEY)).toBe('accepted');
    expect(screen.getByRole('dialog', { name: '新手体验向导' })).toBeTruthy();
    expect(screen.getByText('1. 建立健康档案与选择专科辨证目录')).toBeTruthy();
    const state = useWorkbenchStore.getState();
    expect(state.railCollapsed).toBe(false);
    expect(state.artifactCollapsed).toBe(true);
    expect(state.step).toBe(1);
  });

  it('推进 1~6 步正确驱动左右栏自动收展，并到达终步 LLM 配置提醒；关闭后彻底恢复干净工作台', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    startDemo();
    render(<TourHarness />);

    // Step 1: 建档与专科目录 -> 左栏展开，右栏收起
    expect(useWorkbenchStore.getState().railCollapsed).toBe(false);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(true);

    // Step 2: 输入诉求与特征
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('2. 输入本次诉求与特征')).toBeTruthy();
    expect(useWorkbenchStore.getState().chiefComplaint).toContain('恶风怕冷');

    // Step 3: 四诊采集 -> 左栏自动收起，右栏保持收起，中栏填充四诊
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('3. 四诊采集与注意事项')).toBeTruthy();
    expect(useWorkbenchStore.getState().step).toBe(2);
    expect(useWorkbenchStore.getState().railCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().captureCurrent.length).toBeGreaterThanOrEqual(4);

    // Step 4: 信息核对与发起 AI 推演
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('4. 信息核对与发起 AI 推演')).toBeTruthy();
    expect(useWorkbenchStore.getState().step).toBe(3);

    // Step 5: AI 推演与典籍引用 -> 左栏收起、右栏自动展开，包含可点击典籍引用
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('5. 查看 AI 推演、典籍引用与独立复核')).toBeTruthy();
    expect(useWorkbenchStore.getState().phase).toBe('awaiting');
    expect(useWorkbenchStore.getState().railCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(false);
    expect(useWorkbenchStore.getState().result?.evidence?.items?.length).toBeGreaterThanOrEqual(2);

    // Step 6: 与 AI 探讨与人工确认
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    expect(screen.getByText('6. 与 AI 探讨化裁，并由人工最终确认')).toBeTruthy();

    // Step 7: 终步 LLM 配置提醒面板
    fireEvent.click(screen.getByRole('button', { name: '完成并配置 AI' }));
    expect(screen.getByTestId('tour-final-onboarding')).toBeTruthy();
    expect(screen.getByTestId('tour-copy-agent-prompt')).toBeTruthy();

    // 点击「稍后自己配置，先逛逛」彻底退出并恢复干净工作台
    fireEvent.click(screen.getByRole('button', { name: '稍后自己配置，先逛逛' }));
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('done');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
    expect(useWorkbenchStore.getState().result).toBeNull();
    expect(useWorkbenchStore.getState().phase).toBe('idle');
    expect(useWorkbenchStore.getState().step).toBe(1);
  });

  it('任意步骤点击「结束引导」或按 Escape 必先跳转终步 LLM 配置提醒，再按 Escape 才彻底关闭', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    startDemo();
    render(<TourHarness />);

    // 中途点击「结束引导」 -> 必须先展示终步 LLM 配置提醒
    fireEvent.click(screen.getByRole('button', { name: '结束引导' }));
    expect(screen.getByTestId('tour-final-onboarding')).toBeTruthy();

    // 终步按 Escape 才真正关闭并恢复干净状态
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('skipped');
    expect(useWorkbenchStore.getState().result).toBeNull();

    // 重新启动后直接按 Escape -> 同样先跳转终步 LLM 提醒
    act(() => startDemo());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('tour-final-onboarding')).toBeTruthy();
  });

  it('终步点击「去连接 AI 服务」退出引导、恢复干净工作台并打开设置弹窗', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const open = vi.spyOn(useWorkbenchStore.getState(), 'openSettings').mockImplementation(() => {});
    startDemo();
    render(<TourHarness />);
    fireEvent.click(screen.getByRole('button', { name: '结束引导' }));
    fireEvent.click(screen.getByRole('button', { name: '去连接 AI 服务' }));
    expect(open).toHaveBeenCalledOnce();
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('done');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useWorkbenchStore.getState().result).toBeNull();
  });
});

describe('云端公告静默容错', () => {
  it.each(['network', '404', 'json', 'null', 'shape'])('%s 失败静默隐藏', async (kind) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetcher = vi.fn(async () => {
      if (kind === 'network') throw new Error('offline');
      if (kind === '404') return new Response('', { status: 404 });
      return new Response(kind === 'json' ? '{' : kind === 'null' ? 'null' : '{"notices":[null,{}]}');
    });
    vi.stubGlobal('fetch', fetcher);
    const { container } = render(<CloudNoticeBanner />);
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('');
    expect(error).not.toHaveBeenCalled();
  });

  it('显示未读公告和更新，关闭记录 id，重挂不重复显示公告', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        new Response(JSON.stringify(url.endsWith('notices') ? { notices: [{ id: 'welcome', title: '欢迎研习', body: '社区公告' }] } : {})),
      ),
    );
    const first = render(<CloudNoticeBanner />);
    await screen.findByText('欢迎研习');
    fireEvent.click(screen.getByRole('button', { name: '关闭社区公告' }));
    expect(JSON.parse(localStorage.getItem(READ_NOTICES_KEY)!)).toEqual(['welcome']);
    first.unmount();
    render(<CloudNoticeBanner />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByLabelText('社区公告')).toBeNull();
  });

  it('公告失败仍显示更新，存储损坏或不可写仍可关闭', async () => {
    localStorage.setItem(READ_NOTICES_KEY, '{');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('notices')) throw new Error('offline');
        return new Response('{"has_update":true}');
      }),
    );
    render(<CloudNoticeBanner />);
    await screen.findByText('社区版有可用更新。');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    fireEvent.click(screen.getByRole('button', { name: '关闭社区公告' }));
    expect(screen.queryByLabelText('社区公告')).toBeNull();
  });
});

function renderRealWorkbench() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}><Workbench /></QueryClientProvider>);
}

describe('LiveWorkbench integration', () => {
  it('renders real intake, four diagnosis, review and clickable references with exact panel states', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetcher);
    startDemo();
    await act(async () => { renderRealWorkbench(); });
    expect(screen.getByTestId('workbench-grid')).toBeTruthy();
    expect(document.querySelector('.tcm-demo-grid')).toBeNull();
    expect(screen.getByTestId('handle-left')).toBeTruthy();
    expect(screen.queryByTestId('handle-right')).toBeNull();
    for (let index = 0; index < 6; index++) {
      expect(document.querySelector('[data-tour-step]')?.getAttribute('data-tour-step')).toBe(String(index + 1));
      const state = useWorkbenchStore.getState();
      expect(state.railCollapsed).toBe(index !== 0);
      expect(state.artifactCollapsed).toBe(index < 4);
      expect(state.phase).toBe(index < 4 ? 'idle' : 'awaiting');
      if (index < 4) expect(state.viewStep).toBeNull();
      if (index === 1) expect((document.querySelector('textarea') as HTMLTextAreaElement)?.value).toContain('恶风');
      if (index === 2) expect(screen.getByTestId('step2-question-page')).toBeTruthy();
      if (index === 3) expect(document.querySelector('.review-complaint-band')).toBeTruthy();
      if (index === 4) {
        expect(document.querySelector('[data-card-side="left"]')).toBeTruthy();
        expect(screen.getByTestId('handle-right')).toBeTruthy();
        const reference = document.querySelector('.rs-classic-chip') as HTMLButtonElement;
        expect(reference).toBeTruthy();
        fireEvent.click(reference);
        expect(screen.getByTestId('p2-evidence-reading').textContent).toContain('太阳中风，阳浮而阴弱');
        fireEvent.click(screen.getByRole('button', { name: '返回参考列表' }));
      }
      fireEvent.click(within(screen.getByRole('dialog', { name: '新手体验向导' })).getByRole('button', { name: index === 5 ? '完成并配置 AI' : '下一步' }));
    }
    expect(screen.getAllByRole('link', { name: '去注册' })).toHaveLength(5);
    expect(screen.getByText(catalog.disclosure)).toBeTruthy();
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    await act(async () => fireEvent.click(screen.getByTestId('tour-copy-agent-prompt')));
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.calls[0][0]).toContain('WorkBuddy');
    expect(fetcher.mock.calls.every(([url]) => String(url).includes('/system/cloud/'))).toBe(true);
  });

  it.each([0, 1, 2, 3, 4, 5])('early exit from step %i reaches reminder before restoring the complete snapshot', index => {
    const before = useWorkbenchStore.getState();
    startDemo(); render(<TourHarness />);
    for (let i = 0; i < index; i++) fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    if (index % 2) fireEvent.click(screen.getByRole('button', { name: '结束引导' }));
    else fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('tour-final-onboarding')).toBeTruthy();
    expect(useWorkbenchStore.getState()).not.toBe(before);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useWorkbenchStore.getState()).toBe(before);
  });

  it('keeps the notice and live grid in one middle row, and disables legacy startup setup', async () => {
    vi.stubGlobal('EventSource', class { addEventListener() {} close() {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ notices: [{ id: 'layout', title: '布局公告', body: '公告内容' }], next_step: 'orientation' }))));
    renderRealWorkbench();
    render(<SampleEntry />);
    await screen.findByText('布局公告');
    const middle = document.querySelector('.workbench-middle')!;
    expect(screen.getByTestId('workbench-grid').parentElement).toBe(middle);
    expect(screen.getByLabelText('社区公告').parentElement).toBe(middle);
    expect(middle.parentElement?.children.length).toBe(3);
    expect(screen.queryByText('首次使用与修复引导')).toBeNull();
  });
});
