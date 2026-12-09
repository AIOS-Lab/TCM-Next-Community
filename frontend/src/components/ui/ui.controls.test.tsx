import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { UiSelect, UiCapsule, UiAccordion, TongueSelector } from './FormControls';
describe('统一基础控件', () => {
  it('下拉保留原生键盘语义、标签与变更事件', () => {
    const changed = vi.fn(); render(<UiSelect aria-label="变化趋势" onChange={changed}><option value="unknown">未知</option><option value="better">改善</option></UiSelect>);
    fireEvent.change(screen.getByRole('combobox', { name: '变化趋势' }), { target: { value: 'better' } });
    expect(changed).toHaveBeenCalledOnce(); expect(screen.getByRole('combobox').classList.contains('ui-select')).toBe(true);
  });
  it('胶囊公开选中状态并可禁用', () => { const click = vi.fn(); render(<UiCapsule selected disabled onClick={click}>红</UiCapsule>); fireEvent.click(screen.getByRole('button')); expect(click).not.toHaveBeenCalled(); expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true'); });
  it('折叠标题关联内容并保留计数', () => { render(<UiAccordion title="望诊" count="2/8"><p>神色</p></UiAccordion>); const toggle = screen.getByRole('button', { name: /望诊/ }); expect(toggle.getAttribute('aria-expanded')).toBe('false'); fireEvent.click(toggle); expect(toggle.getAttribute('aria-expanded')).toBe('true'); expect(screen.getByText('神色').closest('[hidden]')).toBeNull(); });
  it('舌象颜色与形态多选使用中文，取消不影响其他选择', () => {
    function Example() { const [values, setValues] = useState<string[]>([]); return <TongueSelector label="舌质形态" options={['齿痕', '裂纹']} multiple selected={values} onChange={setValues} />; }
    render(<Example />); fireEvent.click(screen.getByRole('button', { name: '齿痕' })); fireEvent.click(screen.getByRole('button', { name: '裂纹' })); fireEvent.click(screen.getByRole('button', { name: '齿痕' })); expect(screen.getByRole('button', { name: '裂纹' }).getAttribute('aria-pressed')).toBe('true'); expect(screen.getByRole('button', { name: '齿痕' }).getAttribute('aria-pressed')).toBe('false');
  });
});

