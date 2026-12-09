// 2026-09-21 SPEC §5.4 行为回归：交流响应在途时发生「弃用本方」，
// 迟到的旧方案辨析**不得**落入已清空的对话（真实渲染 + 受控 fetch，非逻辑替身）。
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

/** 受控 fetch：返回一个可手动兑现的 Promise，模拟“响应迟到” */
function deferredConsultFetch() {
  let release: (payload: unknown) => void = () => {};
  const pending = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const fetchMock = vi.fn(() =>
    pending.then((body) => ({
      status: 200,
      text: () => Promise.resolve(JSON.stringify(body)),
    })),
  );
  return { fetchMock, release };
}

beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({
    workflowId: 'wf-late',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    step: 3,
    result: pack,
    review: { decision: 'pass', objections: [] },
    decision: 'pass',
    phase: 'awaiting',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    // 关键前提：尚未保存草稿，generationId 为 null（旧守卫在此窗口形同虚设）
    generationId: null,
    consultMessages: [],
    consultState: 'idle',
    backendDraft: null,
    encounterEpoch: 0,
    rightPanelTab: 'consult',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('§5.4 迟到交流响应在弃用后被整体丢弃', () => {
  it('弃用后返回的旧方案辨析不进入对话', async () => {
    const { fetchMock, release } = deferredConsultFetch();
    (globalThis as any).fetch = fetchMock;

    render(<ConsultPanel />);
    fireEvent.change(screen.getByTestId('consult-input'), {
      target: { value: '为什么用麻黄？' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('consult-submit'));
    });
    // 提问已入列，模型调用在途
    expect(useWorkbenchStore.getState().consultState).toBe('running');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 在途期间操作者弃用本方：清空交流并推进纪元
    await act(async () => {
      useWorkbenchStore.getState().applyDiscardSuccess();
    });
    expect(useWorkbenchStore.getState().consultMessages).toEqual([]);

    // 迟到的旧方案辨析返回
    await act(async () => {
      release({ result: 'discussed', reply: '旧方案：麻黄汤发汗解表', consult_id: 'c-late', references: [] });
      await Promise.resolve();
      await Promise.resolve();
    });

    const st = useWorkbenchStore.getState();
    // 旧方案辨析被整体丢弃：对话保持为空
    expect(st.consultMessages).toEqual([]);
    // 且“进行中”态被解除，操作者在新一轮仍可正常提问（不得永久禁用输入区）
    expect(st.consultState).toBe('idle');
  });
});
