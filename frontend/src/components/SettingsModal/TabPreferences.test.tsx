import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import TabPreferences from './TabPreferences';

afterEach(cleanup);

it('显示右栏直展规则，不提供按需展开药味的设置', () => {
  render(<TabPreferences />);
  expect(screen.queryByText(/完整药味和煎服说明按需展开/)).toBeNull();
  expect(screen.getByText(/右栏直接展示本次建议的药味与煎服说明/)).toBeTruthy();
});
