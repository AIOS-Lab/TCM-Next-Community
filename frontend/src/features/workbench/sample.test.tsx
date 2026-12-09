import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SetupGuide from './SetupGuide';
import { sampleRequest } from '../../api/feedback';
vi.mock('../../api/feedback', () => ({ sampleRequest: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const setup = { schema_version: 'sample_setup.v1', version: 1, steps: [
  { id: 'orientation', status: 'pending' }, { id: 'dependencies', status: 'pending' },
  { id: 'models', status: 'pending' }, { id: 'authorization', status: 'pending' }, { id: 'capabilities', status: 'pending' },
], next_step: 'orientation', ready_features: [], repair_reasons: [] };
describe('S4 引导与档案公开契约', () => {
  it('未确认操作提示不能完成介绍；跳过使用真实版本且不授予权益', async () => {
    vi.mocked(sampleRequest).mockResolvedValueOnce(setup).mockResolvedValueOnce({ ...setup, version: 2, next_step: 'dependencies' });
    render(<SetupGuide onClose={vi.fn()} />);
    await screen.findByText('使用与安全提示 · 待处理');
    expect((screen.getByText('确认此步完成') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('跳过此步'));
    await waitFor(() => expect(sampleRequest).toHaveBeenCalledWith('/system/setup', expect.objectContaining({ expected_version: 1, action: 'skip', step_id: 'orientation' }), 'PATCH'));
    expect(screen.getByText(/暂无已证明可用能力/)).toBeDefined();
  });
  it('完成失败原样显示原因，不宣称成功或清除向导', async () => {
    vi.mocked(sampleRequest).mockResolvedValueOnce(setup).mockRejectedValueOnce(new Error('依赖未满足'));
    const close = vi.fn(); render(<SetupGuide onClose={close} />);
    await screen.findByText('使用与安全提示 · 待处理');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('确认此步完成'));
    await screen.findByRole('alert'); expect(screen.getByRole('alert').textContent).toContain('依赖未满足'); expect(close).not.toHaveBeenCalled();
  });
});
