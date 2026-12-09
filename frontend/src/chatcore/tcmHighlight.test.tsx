import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { highlightTextSegment, highlightReactChildren, TCM_FORMULAS, TCM_HERBS } from './tcmHighlight';

describe('tcmHighlight 中医语义实体着色解析器', () => {
  it('词库基线：已收录权威经方名方与中药材', () => {
    expect(TCM_FORMULAS.length).toBeGreaterThan(100);
    expect(TCM_HERBS.length).toBeGreaterThan(100);
    expect(TCM_FORMULAS).toContain('枳实薤白桂枝汤');
    expect(TCM_FORMULAS).toContain('桂枝汤');
    expect(TCM_HERBS).toContain('甘草');
    expect(TCM_HERBS).toContain('附子');
  });

  it('长词优先：枳实薤白桂枝汤匹配为单一方剂，不被截断为枳实药味', () => {
    const text = '治以枳实薤白桂枝汤平冲降逆';
    const result = highlightTextSegment(text);
    render(<div>{result}</div>);

    const formulaEl = screen.getByText('枳实薤白桂枝汤');
    expect(formulaEl).toBeTruthy();
    expect(formulaEl.className).toBe('tcm-entity-formula');
    expect(formulaEl.getAttribute('data-entity-type')).toBe('formula');

    // 确保前后普通文本完整
    expect(screen.getByText(/治以/)).toBeTruthy();
    expect(screen.getByText(/平冲降逆/)).toBeTruthy();
  });

  it('药味识别：精准识别括号内的多味中药材', () => {
    const text = '（枳实、厚朴、薤白、桂枝、栝楼实）';
    const result = highlightTextSegment(text);
    render(<div>{result}</div>);

    expect(screen.getByText('枳实').className).toBe('tcm-entity-herb');
    expect(screen.getByText('厚朴').className).toBe('tcm-entity-herb');
    expect(screen.getByText('薤白').className).toBe('tcm-entity-herb');
    expect(screen.getByText('桂枝').className).toBe('tcm-entity-herb');
    expect(screen.getByText('栝楼实').className).toBe('tcm-entity-herb');
  });

  it('典籍书名识别：书名号内的典籍匹配为 classic 实体', () => {
    const text = '见《金匮要略·胸痹心痛短气病脉证治第九》与《伤寒论》所述';
    const result = highlightTextSegment(text);
    render(<div>{result}</div>);

    const classic1 = screen.getByText('《金匮要略·胸痹心痛短气病脉证治第九》');
    const classic2 = screen.getByText('《伤寒论》');
    expect(classic1.className).toBe('tcm-entity-classic');
    expect(classic2.className).toBe('tcm-entity-classic');
  });

  it('复合 React Children 递归高亮：在 p 和 strong 结构中正常着色', () => {
    const element = (
      <p>
        治以<strong>枳实薤白桂枝汤</strong>，重在<strong>通阳散结</strong>。
      </p>
    );
    const highlighted = highlightReactChildren(element);
    render(<div>{highlighted}</div>);

    const formulaEl = screen.getByText('枳实薤白桂枝汤');
    expect(formulaEl.className).toBe('tcm-entity-formula');
    expect(screen.getByText('通阳散结')).toBeTruthy();
  });
});
