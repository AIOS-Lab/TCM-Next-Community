// 第三轮优化 R3-5（SPEC §6.3、§8.5 F-3/F-4）组件级验证（jsdom 真实渲染，非逻辑替身）：
// - 迟到响应按 workflow 代次守卫**整体丢弃**，不部分合并；
// - 同一代次内的响应正常追加（对照，证明守卫并非"一律丢弃"）；
// - 模型席位失败如实呈现且可重试，绝不伪造成回复。
// 真机浏览器证据见 E 层（E-13）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ConsultPanel from './ConsultPanel';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { ConsultResponse } from '../../types/api';

const consultCommandMock = vi.fn();
vi.mock('../../api/consult', () => ({
  consultCommand: (...args: unknown[]) => consultCommandMock(...args),
}));

function resetTo(state: Record<string, unknown>) {
  useWorkbenchStore.setState({
    workflowId: 'wf-consult',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    result: null,
    review: null,
    decision: null,
    phase: 'awaiting',
    confirmMeta: null,
    thinking: [],
    lowAckChecked: false,
    archivedWithRisk: false,
    rightPanelTab: 'consult',
    consultMessages: [],
    consultState: 'idle',
    ...state,
  });
}

/** 受控 Promise：让测试精确控制响应回来的时机（模拟"迟到"） */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  consultCommandMock.mockReset();
});

afterEach(() => cleanup());

const input = () => screen.getByTestId('consult-input') as HTMLTextAreaElement;
const submit = () => screen.getByTestId('consult-submit') as HTMLButtonElement;

async function ask(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  await act(async () => {
    fireEvent.click(submit());
  });
}

describe('F-4 迟到响应按代次整体丢弃', () => {
  it('响应回来前已切换分析 → 整个响应作废，不追加任何研析消息', async () => {
    resetTo({});
    const d = deferred<ConsultResponse>();
    consultCommandMock.mockReturnValue(d.promise);

    render(<ConsultPanel />);
    await ask('可否从和营卫角度再作权衡？');

    // 提问已入列（操作者消息），席位仍在研析
    expect(screen.getByText('可否从和营卫角度再作权衡？')).toBeTruthy();
    expect(screen.getByText(/研析中，请稍候/)).toBeTruthy();

    // 分析切换：另一份健康档案成为活跃分析
    await act(async () => {
      useWorkbenchStore.setState({ workflowId: 'wf-other' });
    });

    await act(async () => {
      d.resolve({
        result: 'discussed',
        consult_id: 'cst-late',
        reply: '迟到回复：不应出现在任何分析里',
        references: [],
        open_questions: [],
        caveats: [],
      } as ConsultResponse);
      await d.promise;
    });

    // 迟到回复整体丢弃：正文与引用都不得残留
    expect(screen.queryByText('迟到回复：不应出现在任何分析里')).toBeNull();
    expect(useWorkbenchStore.getState().consultMessages).toHaveLength(1);
    expect(useWorkbenchStore.getState().consultMessages[0].role).toBe('operator');
  });

  it('对照：同一代次内响应正常追加，证明守卫不是一律丢弃', async () => {
    resetTo({});
    const d = deferred<ConsultResponse>();
    consultCommandMock.mockReturnValue(d.promise);

    render(<ConsultPanel />);
    await ask('此案可否从和营卫角度再作权衡？');

    await act(async () => {
      d.resolve({
        result: 'discussed',
        consult_id: 'cst-ok',
        reply: '可。营卫不谐者，重在调和，不必更张主方。',
        references: ['《伤寒论》第53条'],
        open_questions: [],
        caveats: [],
      } as ConsultResponse);
      await d.promise;
    });

    expect(screen.getByText(/营卫不谐者，重在调和/)).toBeTruthy();
    expect(screen.getByText(/《伤寒论》第53条/)).toBeTruthy();
    const msgs = useWorkbenchStore.getState().consultMessages;
    expect(msgs).toHaveLength(2);
    expect(msgs[1].role).toBe('agent');
    expect(useWorkbenchStore.getState().consultState).toBe('idle');
  });
});

describe('F-3 模型席位失败如实呈现且可重试', () => {
  it('model_failed → 显式说明未产生回复，不伪造内容，并提供重试入口', async () => {
    resetTo({});
    consultCommandMock.mockResolvedValue({
      result: 'model_failed',
      reason: 'timeout',
      category: 'timeout',
      message: '模型席位 [reasoning_agent] 调用失败（timeout）',
    } as ConsultResponse);

    render(<ConsultPanel />);
    await ask('可否换用柴胡法？');

    expect(screen.getByText(/推理席位不可用/)).toBeTruthy();
    expect(screen.getByText(/可重试/)).toBeTruthy();
    // 失败不得留下任何 agent 回复
    expect(useWorkbenchStore.getState().consultMessages).toHaveLength(1);
    expect(useWorkbenchStore.getState().consultState).toBe('failed');
    expect(screen.getByTestId('consult-retry')).toBeTruthy();

    // 重试复用同一 command_id（命中服务端幂等重放，不产生第二次计费调用）
    const firstCid = consultCommandMock.mock.calls[0][0].commandId;
    consultCommandMock.mockResolvedValue({
      result: 'discussed',
      consult_id: 'cst-retry',
      reply: '柴胡法可议，但须先辨有无少阳提纲证。',
      references: [],
      open_questions: [],
      caveats: [],
    } as ConsultResponse);
    await act(async () => {
      fireEvent.click(screen.getByTestId('consult-retry'));
    });
    expect(consultCommandMock.mock.calls[1][0].commandId).toBe(firstCid);
    expect(screen.getByText(/柴胡法可议/)).toBeTruthy();
  });

  it('急症阻断 → 如实告知不出方不讨论方药，且不产生任何方药内容', async () => {
    resetTo({});
    consultCommandMock.mockResolvedValue({
      result: 'emergency_stop',
      message: '现实急症红旗',
    } as ConsultResponse);

    render(<ConsultPanel />);
    await ask('胸痛剧烈怎么办？');

    expect(screen.getByText(/请按警示线下处置/)).toBeTruthy();
    expect(useWorkbenchStore.getState().consultMessages).toHaveLength(1);
  });
});
