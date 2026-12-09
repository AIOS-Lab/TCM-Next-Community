import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import SecondaryDrawer from './SecondaryDrawer';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

// 查看历史记录模式下的目录合同：可浏览、不可改写、可显式返回。
beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({
    step: 1,
    anchor: null,
    chiefComplaint: '',
    recordSelection: null,
    recordSelectionNotice: null,
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('查看历史记录时的专科目录', () => {
  it('目录可打开浏览，选择病症不写锚点并给出返回入口', () => {
    useWorkbenchStore.getState().openProfileRecord('p-record', { name: '甲' });
    const onClose = vi.fn();
    render(<SecondaryDrawer groupId="resp" onClose={onClose} />);

    const items = screen.getAllByTestId('drawer-secondary-item');
    expect(items.length).toBeGreaterThan(0);
    fireEvent.click(items[0]);

    expect(useWorkbenchStore.getState().anchor).toBeNull();
    const notice = screen.getByTestId('record-anchor-lock-notice');
    expect(notice.textContent).toContain('正在查看历史记录');
    expect(notice.textContent).toContain('只读参考');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('record-anchor-lock-exit'));
    expect(useWorkbenchStore.getState().recordSelection).toBeNull();
    expect(screen.queryByTestId('record-anchor-lock-notice')).toBeNull();
  });

  it('退出查看后目录恢复可选，锚点写入正常', () => {
    useWorkbenchStore.getState().openProfileRecord('p-record', { name: '甲' });
    render(<SecondaryDrawer groupId="resp" onClose={vi.fn()} />);
    fireEvent.click(screen.getAllByTestId('drawer-secondary-item')[0]);
    fireEvent.click(screen.getByTestId('record-anchor-lock-exit'));

    fireEvent.click(screen.getAllByTestId('drawer-secondary-item')[0]);
    const anchor = useWorkbenchStore.getState().anchor;
    expect(anchor).not.toBeNull();
    expect(anchor?.groupId).toBe('resp');
    expect(screen.queryByTestId('record-anchor-lock-notice')).toBeNull();
  });
});
