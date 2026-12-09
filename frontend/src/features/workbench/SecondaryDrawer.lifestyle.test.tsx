import { describe, expect, it, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import SecondaryDrawer from './SecondaryDrawer';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

describe('T03, T04 & T05: SecondaryDrawer 现代条目、组内搜索与阶段锁定 (WP2)', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({
      step: 1,
      anchor: null,
      chiefComplaint: '',
      confirmedFacts: {},
      profileId: null,
    });
  });

  it('打开现代组抽屉：展示现代声明条幅，统计总数正确 (life_sleep: 7 项)', () => {
    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="life_sleep" onClose={onClose} />);

    // 专属声明提示
    const notice = screen.getByTestId('lifestyle-drawer-notice');
    expect(notice).toBeDefined();
    expect(notice.textContent).toContain('这里选择的是关注问题');

    // 统计总数 7 项
    expect(screen.getByText('本类共 7 项')).toBeDefined();
    const items = screen.getAllByTestId('drawer-secondary-item');
    expect(items).toHaveLength(7);
  });

  it('组内拼音首字母与汉字检索 (T03)：支持 rskn 命中入睡困难', () => {
    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="life_sleep" onClose={onClose} />);

    const searchInput = screen.getByPlaceholderText(/拼音首字母/);

    // 1. 拼音首字母检索
    fireEvent.change(searchInput, { target: { value: 'rskn' } });
    let matched = screen.getAllByTestId('drawer-secondary-item');
    expect(matched).toHaveLength(1);
    expect(matched[0].getAttribute('data-disease-id')).toBe('ls_insomnia_diff');

    // 2. 别名检索（失眠）
    fireEvent.change(searchInput, { target: { value: '失眠' } });
    matched = screen.getAllByTestId('drawer-secondary-item');
    expect(matched.map((el) => el.getAttribute('data-disease-id'))).toEqual([
      'ls_insomnia_diff',
    ]);

    // 3. 别名检索（多梦）
    fireEvent.change(searchInput, { target: { value: '多梦' } });
    matched = screen.getAllByTestId('drawer-secondary-item');
    expect(matched.map((el) => el.getAttribute('data-disease-id'))).toEqual([
      'ls_dream_wake',
    ]);
  });

  it('久坐盯屏熬夜组 (life_coder) 条目正确渲染 geekLabel 徽标', () => {
    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="life_coder" onClose={onClose} />);

    expect(screen.getByText('本类共 5 项')).toBeDefined();
    const geekBadges = screen.getAllByTestId('geek-label-badge');
    expect(geekBadges).toHaveLength(5);
    expect(geekBadges[0].textContent).toBe('CPU 过载与过热');
    expect(geekBadges[1].textContent).toBe('显存过载与画面模糊');
  });

  it('Step 1 点选现代条目：setAnchor 仅保存四字段，不污染 geekLabel、aliases 或事实 (T04)', () => {
    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="life_coder" onClose={onClose} />);

    const firstItem = screen.getAllByTestId('drawer-secondary-item')[0];
    fireEvent.click(firstItem);

    expect(onClose).toHaveBeenCalled();
    const anchor = useWorkbenchStore.getState().anchor;
    expect(anchor).toEqual({
      diseaseId: 'lc_cpu_overload',
      groupId: 'life_coder',
      plainLabel: '熬夜后睡不着 / 大脑停不下来',
      tcmLabel: '不寐',
    });
    // 不得携带 geekLabel 或 aliases 到锚点
    expect((anchor as any).geekLabel).toBeUndefined();
    expect((anchor as any).aliases).toBeUndefined();
    // 不得产生任何已确认事实
    expect(Object.keys(useWorkbenchStore.getState().confirmedFacts)).toHaveLength(0);
  });

  it('Step > 1 阶段锁定 (T05)：只读徽章展示，点击条目不改变锚点且弹出锁定提示', () => {
    useWorkbenchStore.setState({
      step: 2,
      anchor: {
        diseaseId: 'resp_common_cold',
        groupId: 'resp',
        plainLabel: '普通感冒 / 伤风受凉',
        tcmLabel: '伤风',
      },
    });

    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="life_sleep" onClose={onClose} />);

    // 呈现只读浏览徽标
    expect(screen.getByTestId('drawer-readonly-badge')).toBeDefined();

    // 点击某项
    const firstItem = screen.getAllByTestId('drawer-secondary-item')[0];
    fireEvent.click(firstItem);

    // 锚点不得被改变
    expect(useWorkbenchStore.getState().anchor?.diseaseId).toBe('resp_common_cold');
    // 呈现锁定提示框
    expect(screen.getByTestId('anchor-lock-notice')).toBeDefined();
    expect(onClose).not.toHaveBeenCalled();
  });
});
