// 2026-09-21 SPEC §6.3 前端行为回归：候选事实一键三态确认 → 一步重推（真实渲染 + 受控 fetch）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ConsultPanel from './ConsultPanel';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack } from '../../types/api';

const pack = {
  inference: { syndrome: '太阳伤寒表实证', prescription_name: '麻黄汤', herbs: [], suggested_doses: 3 },
  review: { decision: 'pass', objections: [] },
  awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
  fact_source: 'ledger',
} as unknown as FinalPack;

/** 按 URL 分流的受控 fetch：记录每次请求体，便于断言提交内容 */
function routedFetch(handlers: Record<string, (body: unknown) => unknown>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const mock = vi.fn((url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: String(url), body });
    const key = Object.keys(handlers).find((k) => String(url).endsWith(k));
    const payload = String(url).endsWith('/system/session') ? { token: 'synthetic-token', principal_id: 'operator' } : key ? handlers[key](body) : { result: 'validation_failed', message: 'unrouted' };
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
  });
  return { mock, calls };
}

beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({
    workflowId: 'wf-facts',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    step: 3,
    result: pack,
    review: { decision: 'pass', objections: [] },
    decision: 'pass',
    phase: 'awaiting',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    generationId: 'gen-1',
    backendDraft: { draftId: 'd1', stateVersion: 12, savedAt: 1, generationId: 'gen-1' },
    consultMessages: [{ messageId: 'm1', role: 'agent', text: '辨析文本', references: [], createdAt: 1 }],
    consultState: 'idle',
    adjustState: 'idle',
    adjustDiff: null,
    factCandidates: [
      { fact_key: '四诊.问诊.头身', fact_val: '项背强痛', basis: '档案本人说颈背发紧', status: 'candidate' },
    ],
    encounterEpoch: 0,
    rightPanelTab: 'consult',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('§6.3 候选事实一键确认', () => {
  it('确认阳性：一次点击落账、候选移除、出现一步重推', async () => {
    const { mock, calls } = routedFetch({
      '/workbench/facts/confirm': () => ({
        result: 'confirmed',
        confirmed_count: 1,
        facts: { observed: { '四诊.问诊.头身': '项背强痛' }, denied: {}, unknown: {}, unobserved: [] },
        adjust_summary_suggestion: '补充四诊事实（经操作者逐条确认）：四诊.问诊.头身=项背强痛（阳性）。请据此重新辨证并给出新的候选方案。',
        draft_id: 'd1',
        version: 13,
        generation_id: 'gen-1',
        draft_persisted: true,
        state: 'AWAITING_OPERATOR_CONFIRMATION',
      }),
    });
    (globalThis as any).fetch = mock;

    render(<ConsultPanel />);
    expect(screen.getByTestId('fact-candidates')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('fact-decide-observed'));
    });

    // 提交内容：单条裁定 + 作用域 + 代次
    const confirmCall = calls.find((c) => c.url.endsWith('/workbench/facts/confirm'));
    expect(confirmCall).toBeTruthy();
    expect(confirmCall!.body).toMatchObject({
      profile_id: 'prof-1',
      episode_id: 'epi-1',
      expected_version: 12,
      generation_id: 'gen-1',
      decisions: [{ fact_key: '四诊.问诊.头身', fact_val: '项背强痛', decision: 'observed' }],
    });

    // 候选已移除，反馈如实
    expect(useWorkbenchStore.getState().factCandidates).toEqual([]);
    expect(screen.getByTestId('fact-confirm-notice').textContent).toContain('已确认');
    // 确认推进草稿版本后，本地归档口径必须同步，否则下一步会 409
    expect(useWorkbenchStore.getState().confirmMeta).toEqual({
      state: 'AWAITING_OPERATOR_CONFIRMATION', version: 13,
    });
    expect(useWorkbenchStore.getState().backendDraft?.stateVersion).toBe(13);
    // 出现一步重推入口（无需操作者再写摘要）
    expect(screen.getByTestId('rerun-with-confirmed-facts')).toBeTruthy();
  });

  it('忽略候选：不入推理信封，也不出现重推入口', async () => {
    const { mock } = routedFetch({
      '/workbench/facts/confirm': () => ({
        result: 'confirmed',
        confirmed_count: 0,
        discarded_count: 1,
        adjust_summary_suggestion: '',
        draft_persisted: true,
      }),
    });
    (globalThis as any).fetch = mock;

    render(<ConsultPanel />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('fact-decide-discard'));
    });

    expect(useWorkbenchStore.getState().factCandidates).toEqual([]);
    expect(screen.queryByTestId('rerun-with-confirmed-facts')).toBeNull();
    expect(screen.getByTestId('fact-confirm-notice').textContent).toContain('已忽略');
  });

  it('确认失败：候选保留，反馈失败原因（不假成功）', async () => {
    const { mock } = routedFetch({
      '/workbench/facts/confirm': () => ({
        result: 'state_conflict',
        message: '推演代次已变更，事实确认请求被拒绝',
      }),
    });
    (globalThis as any).fetch = mock;

    render(<ConsultPanel />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('fact-decide-observed'));
    });

    expect(useWorkbenchStore.getState().factCandidates).toHaveLength(1);
    expect(screen.getByTestId('fact-confirm-notice').textContent).toContain('未完成');
    expect(screen.queryByTestId('rerun-with-confirmed-facts')).toBeNull();
  });
});
