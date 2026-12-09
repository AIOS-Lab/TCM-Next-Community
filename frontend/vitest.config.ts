import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 单元测试与组件级交互测试（第二轮修复 SPEC §6.1 / §6.4）。
// 真机浏览器视觉回归由 scripts/e2e_workbench_browser.py（Playwright + 真实 Chromium）承担，
// jsdom 只验证 DOM 行为与状态逻辑，不冒充布局计算。
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/hostSetup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
  },
});
