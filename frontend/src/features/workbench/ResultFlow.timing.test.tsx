import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ResultFlow from './ResultFlow';
import AgentProgress from './AgentProgress';
import { emptyAnalysisRun, projectAnalysisRun } from '../../store/analysisRun';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack, RunSnapshot } from '../../types/api';
afterEach(cleanup);
const run = { workflow_id: 'wf', run_id: 'r', generation: 1, command_id: 'c', seq: 1, state: 'reviewing', stage: 'review', started_at_ms: 0, stage_started_at_ms: 1000, updated_at_ms: 4200, server_now_ms: 4200, reasoning_duration_ms: 12400 } as RunSnapshot;
it('derives live review timing and prefers finalized zero durations', () => {
  const state = { ...emptyAnalysisRun(1), activeRun: run, observedAt: 100 };
  expect(projectAnalysisRun(state, 100)).toMatchObject({ reasoningElapsedMs: 12400, reviewElapsedMs: 3200 });
  expect(projectAnalysisRun({ ...state, activeRun: { ...run, review_duration_ms: 0 } }, 100).reviewElapsedMs).toBe(0);
});
it('renders split running timing alongside total', () => {
  useWorkbenchStore.setState({ analysisRun: { ...emptyAnalysisRun(1), activeRun: run, observedAt: performance.now() } });
  render(<AgentProgress />);
  expect(screen.getByLabelText('分项耗时').textContent).toContain('推理推演：12.4s');
  expect(screen.getByLabelText('分项耗时').textContent).toContain('安全复核：进行中 3.2s');
  expect(screen.getByText(/已用/)).toBeTruthy();
});
it('renders archived timing and complete processing/decoction details, omits legacy timing', () => {
  const pack = { timing: { reasoning_duration_ms: 12400, review_duration_ms: 4800 }, inference: { prescription_name: '参考方', herbs: [{ name: '薄荷', processing: '生用', decoction_method: '后下', dose_gram: 3 }], decoction_instructions: '浸泡30分钟，加水600ml，煎取300ml，每日分2次温服，薄荷后下。' } } as FinalPack;
  const { container, rerender } = render(<ResultFlow pack={pack} historical blocked={false} reviewStatus="已完成" />);
  expect(screen.getByLabelText('分项耗时').textContent).toBe('推理 12.4s · 复核 4.8s');
  expect(container.querySelector('.rx-processing')?.textContent).toBe('生用');
  expect(container.querySelector('.rs-decoction')?.textContent).toContain('后下：薄荷');
  expect(container.querySelector('.rs-decoction')?.textContent).toContain(pack.inference!.decoction_instructions);
  rerender(<ResultFlow pack={{ ...pack, timing: undefined }} historical blocked={false} reviewStatus="已完成" />);
  expect(screen.queryByLabelText('分项耗时')).toBeNull();
});
