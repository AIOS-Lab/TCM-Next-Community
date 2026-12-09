import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { demoCase, startDemo, exitDemo, useDemoOnboarding, ONBOARDING_KEY } from './demoCase';
import DemoResultPanel from './DemoResultPanel';
import SpotlightTour from './SpotlightTour';
import CloudNoticeBanner, { READ_NOTICES_KEY } from './CloudNoticeBanner';
import CommunityDisclaimerModal, { DISCLAIMER_KEY } from '../../components/CommunityDisclaimerModal';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

function DemoHarness() {
  const demo = useDemoOnboarding();
  return <>{demo.active && <DemoResultPanel />}{demo.tour && <SpotlightTour key={demo.revision} />}</>;
}
beforeEach(() => { exitDemo(); localStorage.clear(); });
afterEach(() => { cleanup(); exitDemo(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('离线体验与聚光灯', () => {
  it('确认后只进入内存演示，不请求网络或改写真实工作台', () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    const before = useWorkbenchStore.getState();
    render(<><CommunityDisclaimerModal /><DemoHarness /></>);
    const button = screen.getByRole('button', { name: '我已知情，用内置案例体验完整流程（30 秒）' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(button);
    expect(localStorage.getItem(DISCLAIMER_KEY)).toBe('accepted');
    expect(screen.getByLabelText('离线演示研析结果')).toBeTruthy();
    expect(screen.getByText(demoCase.sections[4][0])).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '新手体验向导' })).toBeTruthy();
    expect(useWorkbenchStore.getState()).toBe(before);
    expect(fetcher).not.toHaveBeenCalled();
    expect(localStorage.getItem(ONBOARDING_KEY)).toBeNull();
  });
  it('推进四步，仅完成时保存终态，目标缺失时居中降级', () => {
    startDemo(); render(<DemoHarness />);
    expect(document.querySelector('.tcm-guide-card.is-centered')).toBeTruthy();
    for (let step = 1; step <= 3; step++) {
      expect(screen.getByText(`${step} / 4 · 按 Escape 随时退出`)).toBeTruthy();
      expect(localStorage.getItem(ONBOARDING_KEY)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    }
    expect(screen.getByText('4 / 4 · 按 Escape 随时退出')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '稍后自己逛' }));
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('done');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('离线演示研析结果')).toBeTruthy();
  });
  it('Escape 随时退出并可重放', () => {
    startDemo(); render(<DemoHarness />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('skipped');
    act(() => startDemo());
    expect(screen.getByText('1 / 4 · 按 Escape 随时退出')).toBeTruthy();
  });
  it('末步连接服务退出演示并打开设置', () => {
    const open = vi.spyOn(useWorkbenchStore.getState(), 'openSettings').mockImplementation(() => {});
    startDemo(); render(<DemoHarness />);
    for (let index = 0; index < 3; index++) fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '去连接 AI 服务' }));
    expect(open).toHaveBeenCalledOnce();
    expect(localStorage.getItem(ONBOARDING_KEY)).toBe('done');
    expect(screen.queryByLabelText('离线演示研析结果')).toBeNull();
  });
  it('挂载、滚动、尺寸与 DOM 变化校准聚光区域', async () => {
    const target = document.createElement('div'); target.dataset.tourTarget = 'left-rail'; document.body.append(target);
    const bounds = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ left: 20, top: 30, width: 100, height: 200, bottom: 230, right: 120 } as DOMRect);
    startDemo(); render(<DemoHarness />);
    expect((document.querySelector('.tcm-guide-spot-hole') as HTMLElement).style.left).toBe('14px');
    fireEvent.scroll(window); fireEvent.resize(window);
    target.setAttribute('title', 'changed');
    await waitFor(() => expect(bounds.mock.calls.length).toBeGreaterThanOrEqual(4));
    target.remove();
    await waitFor(() => expect(document.querySelector('.tcm-guide-card.is-centered')).toBeTruthy());
  });
});

describe('云端公告静默容错', () => {
  it.each(['network', '404', 'json', 'null', 'shape'])('%s 失败静默隐藏', async kind => {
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
    expect(container.textContent).toBe(''); expect(error).not.toHaveBeenCalled();
  });
  it('显示未读公告和更新，关闭记录 id，重挂不重复显示公告', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('notices') ? { notices: [{ id: 'welcome', title: '欢迎研习', body: '社区公告' }] } : {}))));
    const first = render(<CloudNoticeBanner />);
    await screen.findByText('欢迎研习');
    fireEvent.click(screen.getByRole('button', { name: '关闭社区公告' }));
    expect(JSON.parse(localStorage.getItem(READ_NOTICES_KEY)!)).toEqual(['welcome']);
    first.unmount(); render(<CloudNoticeBanner />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByLabelText('社区公告')).toBeNull();
  });
  it('公告失败仍显示更新，存储损坏或不可写仍可关闭', async () => {
    localStorage.setItem(READ_NOTICES_KEY, '{');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('notices')) throw new Error('offline');
      return new Response('{"has_update":true}');
    }));
    render(<CloudNoticeBanner />);
    await screen.findByText('社区版有可用更新。');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    fireEvent.click(screen.getByRole('button', { name: '关闭社区公告' }));
    expect(screen.queryByLabelText('社区公告')).toBeNull();
  });
});
