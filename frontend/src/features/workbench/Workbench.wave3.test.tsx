// 波次三（重构计划 §11.6 / §12 / §13）：窄屏左栏覆盖抽屉的布局降级、焦点管理与无障碍播报。
// 遮罩/Esc/关闭按钮一律「只关闭」，绝不提交、删除或清空；主工作区内容因抽屉独立于栅格而保留。
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import Workbench from './Workbench';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return { ...actual, inspectDraft: vi.fn(), restoreDraftExplicit: vi.fn() };
});
vi.mock('../../api/queries', () => ({
  useClinicalRuntime: () => ({ data: null }),
  toLayoutConfig: (x: unknown) => x,
}));
vi.mock('../../lib/sse', () => ({ WorkbenchStream: class { on() {} connect() {} close() {} } }));
vi.mock('./sseScope', () => ({ guardStreamScope: vi.fn() }));
vi.mock('./Topbar', () => ({ default: () => <div data-testid="topbar-mock">Topbar</div> }));
vi.mock('./Statusbar', () => ({ default: () => <div data-testid="statusbar-mock">Statusbar</div> }));
vi.mock('./RailLeft', () => ({ default: () => <div data-testid="rail-left-mock">RailLeft</div> }));
vi.mock('./CenterMain', () => ({ default: () => <div data-testid="center-main-mock">CenterMain</div> }));
vi.mock('./RightSide', () => ({ default: () => <div data-testid="right-side-mock">RightSide</div> }));
vi.mock('./ProfileRecordView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ProfileRecordView')>();
  return { ...actual, useProfileRecordView: () => null };
});

function setViewport(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
  useWorkbenchStore.setState({ viewportWidth: px });
}

beforeEach(() => {
  cleanup();
  localStorage.clear();
  useWorkbenchStore.setState({
    panelPreferences: { capture: { leftOpen: false, rightOpen: false }, intake: { leftOpen: true, rightOpen: false }, conclusion: { leftOpen: false, rightOpen: true } },
    viewRoundIndex: null,
    railWidth: 260, artifactWidth: 420,
    railCollapsed: false,
    artifactCollapsed: false,
    step: 1,
    profileId: null,
    recordSelection: null,
    phase: 'idle',
    workflowId: undefined,
    pendingDrafts: [],
    result: null,
    review: null,
    error: null,
    encounterContext: { kind: 'first_visit', workflowId: 'wf' },
  });
});

describe('U1 文档流布局与阶段偏好（组件层）', () => {
  it.each([1440, 1920])('采集期默认左中展开 + 右栏收起为图标坞轨道 %s', width => {
    setViewport(width); render(<Workbench />);
    expect(screen.getByTestId('rail-left-mock')).toBeTruthy();
    expect(screen.getByTestId('right-side-mock')).toBeTruthy();
    expect(screen.queryByTestId('handle-right')).toBeNull();
    expect(screen.getByTestId('workbench-grid').style.gridTemplateColumns).toMatch(/minmax\(min\(640px, max\(0px, 100% - \d+px\)\), 1fr\) 50px$/);
    expect(screen.queryByTestId('artifact-overlay')).toBeNull();
  });
  it('手动双开、拖宽和业务阶段往返尊重各组偏好', () => {
    setViewport(1920); render(<Workbench />);
    act(() => useWorkbenchStore.getState().setRightPanelOpen(true));
    expect(screen.getByTestId('right-side-mock')).toBeTruthy();
    expect(screen.getByTestId('workbench-grid').style.gridTemplateColumns).toMatch(/minmax\(min\(640px, max\(0px, 100% - \d+px\)\), 1fr\)/);
    fireEvent.mouseDown(screen.getByTestId('handle-right'));
    fireEvent.mouseMove(window, { clientX: 1440 }); fireEvent.mouseUp(window);
    expect(localStorage.getItem('tcm-next.artifactWidth')).toBe('480');
    act(() => useWorkbenchStore.setState({ phase: 'running' }));
    expect(useWorkbenchStore.getState().railCollapsed).toBe(true);
    expect(screen.queryByTestId('handle-left')).toBeNull();
    act(() => useWorkbenchStore.getState().setLeftRailOpen(true));
    act(() => useWorkbenchStore.setState({ phase: 'idle' }));
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(false);
    act(() => useWorkbenchStore.setState({ phase: 'awaiting' }));
    expect(useWorkbenchStore.getState().railCollapsed).toBe(true);
  });
  it('步骤往返重新收起采集左栏，已填四诊仍保留', () => {
    setViewport(1920); render(<Workbench />);
    act(() => useWorkbenchStore.getState().setStep(2));
    expect(useWorkbenchStore.getState()).toMatchObject({ railCollapsed: true, artifactCollapsed: true });
    act(() => {
      useWorkbenchStore.getState().setMultiFact('四诊.问诊.睡眠', ['睡眠正常']);
      useWorkbenchStore.getState().setLeftRailOpen(true);
    });
    expect(screen.getByTestId('handle-left')).toBeTruthy();
    act(() => useWorkbenchStore.getState().setStep(3));
    expect(screen.getByTestId('handle-right')).toBeTruthy();
    act(() => useWorkbenchStore.getState().setStep(2));
    expect(screen.queryByTestId('handle-left')).toBeNull();
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key.endsWith('睡眠'))?.value).toEqual(['睡眠正常']);
  });
});

it.each([[1920, 880], [1440, 660]])('RS-2 结果轨道 %i → %i，聚焦退出后保留手调', (width, expected) => {
  setViewport(width);
  render(<Workbench />);
  const grid = screen.getByTestId('workbench-grid');
  act(() => useWorkbenchStore.setState({ phase: 'running' }));
  expect(grid.style.gridTemplateColumns).toMatch(new RegExp(`^50px minmax\\(min\\(480px, max\\(0px, 100% - \\d+px\\)\\), 1fr\\) \\d+px ${expected}px$`));
  fireEvent.mouseDown(screen.getByTestId('handle-right'));
  fireEvent.mouseMove(window, { clientX: width - 760 }); fireEvent.mouseUp(window);
  act(() => useWorkbenchStore.getState().toggleRightFocus());
  expect(grid.style.gridTemplateColumns).toBe('50px minmax(0, 1fr)');
  expect(screen.queryByTestId('center-main-mock')?.closest('[hidden]')).toBeTruthy();
  expect(screen.queryByTestId('handle-right')).toBeNull();
  act(() => useWorkbenchStore.setState({ phase: 'idle', step: 2 }));
  expect(useWorkbenchStore.getState().rightFocused).toBe(false);
  expect(grid.style.gridTemplateColumns).toBe('50px minmax(min(640px, max(0px, 100% - 100px)), 1fr) 50px');
  act(() => useWorkbenchStore.setState({ phase: 'awaiting' }));
  const available = width - 50 - useWorkbenchStore.getState().layoutConfig.handlePx;
  expect(expected).toBeLessThanOrEqual(available - expected);
  expect(grid.style.gridTemplateColumns).toMatch(new RegExp(`${Math.min(760, Math.floor(available / 2))}px$`));
  fireEvent.doubleClick(screen.getByTestId('handle-right'));
  expect(grid.style.gridTemplateColumns).toMatch(new RegExp(`${Math.min(760, Math.floor(available / 2))}px$`));
  act(() => useWorkbenchStore.getState().resetPanelPreferences());
  expect(grid.style.gridTemplateColumns).toMatch(new RegExp(`${expected}px$`));
});
