import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Step1Intake from './Step1Intake';
import { pureStatePatch, useWorkbenchStore } from '../../store/useWorkbenchStore';
beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'identity-test', profileId: 'real', episodeRounds: [], viewStep: null, viewRoundIndex: null });
  useWorkbenchStore.getState().setProfileInput({ name: '张三', age: 42, gender: 'male' });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('locks identity by default, explicitly unlocks, and relocks on workflow changes', () => {
  render(<Step1Intake />);
  const name = screen.getByPlaceholderText('档案本人姓名') as HTMLInputElement;
  expect(name.disabled).toBe(true);
  expect((screen.getByLabelText('年龄') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '男' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '编辑档案资料' }));
  expect(name.disabled).toBe(false);
  expect(screen.getByText('修改将用于当前健康档案')).toBeTruthy();
  act(() => useWorkbenchStore.setState({ workflowId: 'another' }));
  expect(name.disabled).toBe(true);
});
it('switches to an independent blank workflow with the real store action', async () => {
  render(<Step1Intake />);
  fireEvent.click(screen.getByRole('button', { name: '改为新建健康档案' }));
  await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBeNull());
  expect(useWorkbenchStore.getState().workflowId).not.toBe('identity-test');
  expect(useWorkbenchStore.getState().profileInput.name).toBe('');
  expect(useWorkbenchStore.getState().profileInput.age).toBe('');
});
it('requests a clean new profile rather than renaming the current owner', () => {
  const request = vi.spyOn(useWorkbenchStore.getState(), 'requestEncounter').mockResolvedValue({ status: 'unchanged', reason: 'none' });
  render(<Step1Intake />);
  fireEvent.click(screen.getByRole('button', { name: '改为新建健康档案' }));
  expect(request).toHaveBeenCalledWith({ kind: 'first_visit', profileId: null });
});
