import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Topbar from './Topbar';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('./SampleEntry', () => ({ default: () => null }));


function install(overrides: Record<string, unknown> = {}) {
  const initial = useWorkbenchStore.getState().profileInput;
  useWorkbenchStore.setState({
    profileId: 'prof-A',
    profileInput: { ...initial, name: '澜澜', gender: 'female', age: 10 },
    anchor: null,
    chiefComplaint: '夜间咳嗽，痰白',
    workflowId: '',
    episodeId: '',
    phase: 'idle',
    fontScale: 'md',
    viewportWidth: 1280,
    ...overrides,
  } as never);
}

beforeEach(() => install());
afterEach(cleanup);

describe('Topbar 三段与工具优先级合同', () => {
  it.each([1440, 1920])('%i 下保留三档字号，左侧常驻双模式导航', (viewportWidth) => {
    install({ viewportWidth });
    render(<Topbar />);
    for (const name of ['小', '中', '大']) {
      expect(screen.getByRole('button', { name: '字号：' + name })).toBeTruthy();
    }
    const mode = screen.getByRole('navigation', { name: '工作模式' });
    expect(mode.querySelector('[aria-current="page"]')?.textContent).toBe('辨证工作台');
    expect(screen.getByRole('link', { name: '自由对话' }).getAttribute('href')).toBe('/chatcore');
    fireEvent.click(screen.getByRole('button', { name: '字号：大' }));
    expect(screen.getByRole('button', { name: '字号：大' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('顶栏没有左右栏开关、授权徽标和重复诉求', () => {
    render(<Topbar />);
    expect(screen.queryByTestId('topbar-toggle-left')).toBeNull();
    expect(screen.queryByTestId('topbar-toggle-right')).toBeNull();
    expect(screen.queryByText(/未授权|权益未确认|夜间咳嗽，痰白/)).toBeNull();
  });

  it('档案胶囊在 1280 宽度下打开左栏档案中心', () => {
    useWorkbenchStore.setState({ railCollapsed: true, leftSections: { profileOpen: false, catalogOpen: true } });
    render(<Topbar />);
    fireEvent.click(screen.getByTestId('profile-capsule'));
    expect(useWorkbenchStore.getState()).toMatchObject({ railCollapsed: false, leftSections: { profileOpen: true } });
    expect(screen.queryByRole('dialog', { name: '健康档案' })).toBeNull();
    expect(screen.getByText('传统中医 · AI 辨证研习工作台')).toBeTruthy();
  });

});

it('时令取服务端真源，覆盖并恢复时保持自动倒计时', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    temporal_context: { solar_term: '小雪', next_solar_term: '大雪', days_to_next_solar_term: 8, season_phase: '初', season: '冬' },
  })));
  try {
    render(<Topbar />);
    fireEvent.click(await screen.findByRole('button', { name: '当前时令 · 小雪（初冬）· 距大雪 8 天' }));
    fireEvent.change(screen.getByRole('combobox', { name: '研习时令' }), { target: { value: 'unrestricted' } });
    expect(useWorkbenchStore.getState().temporalOverride).toEqual({ mode: 'unrestricted' });
    expect(screen.getByRole('button', { name: '研习时令 · 不限时令' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复当前节气' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /距大雪 8 天/ })).toBeTruthy());
  } finally { fetch.mockRestore(); }
});
