import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ChatChartBlock, { parseChartPayload } from './ChatChartBlock';
import ChatMarkdownRenderer from './ChatMarkdownRenderer';

describe('ChatChartBlock 受控图表数据块', () => {
  it('仅接受有来源的受控柱状图并提供可访问数据表', () => {
    const raw = JSON.stringify({
      type: 'bar',
      title: '药味占比',
      source: '合成测试夹具',
      unit: '%',
      labels: ['君', '臣'],
      values: [60, 40],
    });
    expect(parseChartPayload(raw)?.source).toBe('合成测试夹具');
    render(<ChatChartBlock raw={raw} />);
    expect(screen.getByTestId('chatcore-chart')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByTestId('chatcore-chart').textContent).toContain('合成测试夹具');
  });

  it('从 Markdown fenced tcm-chart 数据块进入受控图表渲染', () => {
    const markdown = ['```tcm-chart', JSON.stringify({ type: 'bar', title: '对比', source: '合成夹具', labels: ['甲'], values: [3] }), '```'].join('\n');
    render(<ChatMarkdownRenderer content={markdown} />);
    expect(screen.getByTestId('chatcore-chart')).toBeTruthy();
  });

  it('无来源、非法类型或过多数据时降级，不绘制肯定性图表', () => {
    const invalid = JSON.stringify({ type: 'line', title: '未知', labels: ['甲'], values: [1] });
    expect(parseChartPayload(invalid)).toBeNull();
    render(<ChatChartBlock raw={invalid} />);
    expect(screen.getByTestId('chatcore-chart-fallback')).toBeTruthy();
  });
});
