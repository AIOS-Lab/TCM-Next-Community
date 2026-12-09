import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import FixedFourDiagnosis from './FixedFourDiagnosis';

const store = useWorkbenchStore;
afterEach(cleanup);
beforeEach(() => store.setState({ viewStep: null, viewRoundIndex: null, phase: 'idle', episodeRounds: [], result: null,
  captureCurrent: [], confirmedFacts: {}, profileInput: { ...store.getState().profileInput, gender: 'female' } }));

it('舌象四卡常驻，色点矩阵分别有五、六、四、六个选项', () => {
  render(<FixedFourDiagnosis />);
  expect(['舌质颜色', '舌质形态', '舌苔颜色', '舌苔质地'].map(label =>
    within(screen.getByRole('group', { name: label })).getAllByRole('button').length)).toEqual([5, 6, 4, 6]);
});

it('切换卡片只保留一个托盘；取消定时易醒清空子项；Esc 收起', async () => {
  render(<FixedFourDiagnosis />);
  fireEvent.click(screen.getByRole('button', { name: '睡眠' }));
  fireEvent.click(screen.getByRole('button', { name: '定时易醒' }));
  fireEvent.click(await screen.findByRole('button', { name: '其他固定时间' }));
  await waitFor(() => expect(store.getState().captureCurrent).toHaveLength(2));
  fireEvent.click(screen.getByRole('button', { name: '睡眠正常' }));
  await waitFor(() => expect(store.getState().captureCurrent.map(f => f.state)).toEqual(['denied']));
  expect(screen.queryByRole('button', { name: '其他固定时间' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '脉象' }));
  expect(screen.queryByRole('button', { name: '睡眠正常' })).toBeNull();
  expect(screen.getByRole('button', { name: /进阶分部/ }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: '无法判断' })).toBeNull();
});

it('第十问只显示档案性别对应的一项', () => {
  render(<FixedFourDiagnosis />);
  expect(screen.getByRole('button', { name: '月经带下' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '精力生殖' })).toBeNull();
});
