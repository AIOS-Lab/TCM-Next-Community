import { describe, expect, it, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import RailLeft, {
  readInitialEntryTab,
  TRACK_STORAGE_KEY,
} from './RailLeft';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

function renderWithClient(ui: React.ReactElement) {
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  );
}

describe('T02 & T05: RailLeft 双轨与键盘导航测试 (WP2)', () => {
  beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: true } });
    localStorage.clear();
    useWorkbenchStore.setState({
      railCollapsed: false,
      step: 1,
      anchor: null,
      chiefComplaint: '',
      confirmedFacts: {},
      profileId: null,
    });
  });

  it('本地轨道偏好读取容错：默认 classic，非法值回退 classic，合法值保留', () => {
    expect(readInitialEntryTab()).toBe('classic');

    localStorage.setItem(TRACK_STORAGE_KEY, 'invalid_tab');
    expect(readInitialEntryTab()).toBe('classic');

    localStorage.setItem(TRACK_STORAGE_KEY, 'lifestyle');
    expect(readInitialEntryTab()).toBe('lifestyle');
  });

  it('展开态渲染 role=tablist 与双 Tab，点击切换轨道并持久化到 localStorage', () => {
    useWorkbenchStore.setState({ railCollapsed: false });
    renderWithClient(<RailLeft />);

    const classicTab = screen.getByTestId('tab-entry-classic');
    const lifestyleTab = screen.getByTestId('tab-entry-lifestyle');

    expect(classicTab).toBeDefined();
    expect(lifestyleTab).toBeDefined();
    expect(classicTab.getAttribute('aria-selected')).toBe('true');
    expect(lifestyleTab.getAttribute('aria-selected')).toBe('false');

    // 默认展示传统 10 个业务组
    let groupElements = screen.getAllByTestId('entry-group');
    expect(groupElements).toHaveLength(10);

    // 点击切换为现代调理
    fireEvent.click(lifestyleTab);
    expect(lifestyleTab.getAttribute('aria-selected')).toBe('true');
    expect(classicTab.getAttribute('aria-selected')).toBe('false');
    expect(localStorage.getItem(TRACK_STORAGE_KEY)).toBe('lifestyle');

    // 现代组切换为 6 组
    groupElements = screen.getAllByTestId('entry-group');
    expect(groupElements).toHaveLength(6);
    expect(groupElements.map((el) => el.getAttribute('data-group-id'))).toEqual([
      'life_sleep',
      'life_looks',
      'life_digest',
      'life_shape',
      'life_female',
      'life_coder',
    ]);
  });

  it('支持键盘无障碍左右箭头与 Home/End 切换轨道', () => {
    useWorkbenchStore.setState({ railCollapsed: false });
    renderWithClient(<RailLeft />);

    const tablist = screen.getByRole('tablist');
    const classicTab = screen.getByTestId('tab-entry-classic');
    const lifestyleTab = screen.getByTestId('tab-entry-lifestyle');

    // ArrowRight 切换为现代调理
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(lifestyleTab.getAttribute('aria-selected')).toBe('true');

    // ArrowLeft 切换回传统全科
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' });
    expect(classicTab.getAttribute('aria-selected')).toBe('true');

    // End 切换到末尾 (lifestyle)
    fireEvent.keyDown(tablist, { key: 'End' });
    expect(lifestyleTab.getAttribute('aria-selected')).toBe('true');

    // Home 切换到开头 (classic)
    fireEvent.keyDown(tablist, { key: 'Home' });
    expect(classicTab.getAttribute('aria-selected')).toBe('true');
  });

  it('切轨绝不丢失已有主诉、锚点、事实或推进步骤 (T04)', () => {
    useWorkbenchStore.setState({
      railCollapsed: false,
      chiefComplaint: '头痛恶心三天',
      anchor: {
        diseaseId: 'resp_common_cold',
        groupId: 'resp',
        plainLabel: '普通感冒 / 伤风受凉',
        tcmLabel: '伤风',
      },
      confirmedFacts: {
        '四诊.问诊.寒热': {
          factKey: '四诊.问诊.寒热',
          factVal: '恶寒发热',
          status: 'observed',
          source: 'operator_confirmed',
          declared: true,
        },
      },
      step: 1,
    });

    renderWithClient(<RailLeft />);
    const lifestyleTab = screen.getByTestId('tab-entry-lifestyle');
    fireEvent.click(lifestyleTab);

    const st = useWorkbenchStore.getState();
    expect(st.chiefComplaint).toBe('头痛恶心三天');
    expect(st.anchor?.diseaseId).toBe('resp_common_cold');
    expect(Object.keys(st.confirmedFacts)).toHaveLength(1);
    expect(st.step).toBe(1);
  });

  it('危急重症 (emer) 在两轨展开态均始终在底部可达 (T05)', () => {
    useWorkbenchStore.setState({ railCollapsed: false });
    renderWithClient(<RailLeft />);

    // 传统全科下有危急重症
    expect(screen.getByText('危急重症')).toBeDefined();

    // 切换现代调理后依然有危急重症
    const lifestyleTab = screen.getByTestId('tab-entry-lifestyle');
    fireEvent.click(lifestyleTab);
    expect(screen.getByText('危急重症')).toBeDefined();
  });

  it('折叠态不提供双轨切换按钮和建档微标识，仅保留图标坞槽位', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderWithClient(<RailLeft />);

    expect(screen.queryByTestId('entry-track-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-context-micro')).toBeNull();
    expect(screen.getByTestId('rail-icon-bar')).toBeTruthy();
  });
});
