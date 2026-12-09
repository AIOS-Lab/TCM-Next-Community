import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ChatMarkdownRenderer from './ChatMarkdownRenderer';

describe('ChatMarkdownRenderer', () => {
  it('renders semantic Markdown and GFM table structure', () => {
    render(
      <ChatMarkdownRenderer
        content={'## 病机\n\n正文 **核心病机**\n\n- 要点一\n- 要点二\n\n| 项目 | 内容 |\n| --- | --- |\n| 证候 | 表虚 |'}
      />,
    );
    expect(screen.getByRole('heading', { name: '病机' })).toBeTruthy();
    expect(screen.getByText('核心病机').tagName.toLowerCase()).toBe('strong');
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByText('要点一')).toBeTruthy();
  });

  it('renders TCM entities with specific semantic classes (formula, herb, classic)', () => {
    render(
      <ChatMarkdownRenderer
        content={'见《金匮要略》记载：治以枳实薤白桂枝汤，方中枳实、厚朴行气散结，佐以**胸阳不振**之病机辨治。'}
      />,
    );
    // 典籍着色
    const classicEl = screen.getByText('《金匮要略》');
    expect(classicEl.className).toBe('tcm-entity-classic');

    // 方剂着色
    const formulaEl = screen.getByText('枳实薤白桂枝汤');
    expect(formulaEl.className).toBe('tcm-entity-formula');

    // 药味着色
    const herb1 = screen.getByText('枳实');
    const herb2 = screen.getByText('厚朴');
    expect(herb1.className).toBe('tcm-entity-herb');
    expect(herb2.className).toBe('tcm-entity-herb');

    // 病机着色
    const pathologyEl = screen.getByText('胸阳不振');
    expect(pathologyEl.tagName.toLowerCase()).toBe('strong');
  });

  it('does not render script or unsafe links and hides remote images', () => {
    const { container } = render(
      <ChatMarkdownRenderer
        content={'<script>window.__xss = true</script>\n\n[危链](javascript:alert(1))\n\n![外图](https://example.invalid/a.png)'}
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('外图');
  });
});
