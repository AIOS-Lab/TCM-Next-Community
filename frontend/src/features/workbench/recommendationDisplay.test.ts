import { describe, expect, it } from 'vitest';
import { formatReviewText, suggestedDoseCount, suggestedDoseLabel } from './recommendationDisplay';

describe('suggestion and review display', () => {
  const formula = { prescription_name: '参考方剂', herbs: [{ name: '合成药味' }], suggested_doses: 1 };

  it('preserves a real one-dose recommendation but never confirms a placeholder', () => {
    expect(suggestedDoseLabel(formula)).toBe('1 剂');
    const placeholder = { ...formula, dose_rationale: '数字 1 仅作占位，暂不实施' };
    expect(suggestedDoseLabel(placeholder)).toBe('未明确');
    expect(suggestedDoseCount(placeholder)).toBeUndefined();
    expect(suggestedDoseLabel({ ...formula, herbs: [] })).toBe('未明确');
  });

  it('renders review pointers and field names in Chinese', () => {
    expect(formatReviewText('[internal_conflict] /dose_rationale 与 suggested_doses 冲突'))
      .toBe('【内容不一致】 剂数依据 与 建议剂数 冲突');
    expect(formatReviewText('/herbs/0/processing 未明确')).toBe('药味 · 第 1 项 · 炮制规格 未明确');
  });
});

it('审核展示映射空值、处理状态和证据编号，不泄露内部值', () => {
  expect(formatReviewText('processing: null，参考 ev-classic-002')).not.toMatch(/processing|null|ev-classic-002/);
  expect(formatReviewText('processing')).toContain('炮制规格');
});
