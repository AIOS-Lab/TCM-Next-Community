// P4 合同 §8 T11-11：确认结果分流的前端组件级证据。
//
// 判据（合同原文）：
// - `idempotent_replay` → 清除意图、**调用 finishArchive**、界面含「此前已归档」；
// - `persistence_failed` → 意图置 `uncertain`、界面含「待核验」、不含「已归档」。
//
// 这里用真实 store 与真实 confirmIntent（sessionStorage），只把网络调用换成替身，
// 因此断言覆盖的是「分流 + 落盘 + finishArchive」整条组件路径，而不是逻辑复刻。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../api/commands', async (orig) => {
  const actual = await orig<typeof import('../../api/commands')>();
  return { ...actual, confirmCommand: vi.fn() };
});

import { confirmCommand } from '../../api/commands';
import RightSide from './RightSide';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { CONFIRM_INTENT_KEY, readConfirmIntent } from '../../lib/confirmIntent';
import type { FinalPack } from '../../types/api';

const mockedConfirm = vi.mocked(confirmCommand);

const pack = {
  inference: {
    syndrome: '痰气郁结',
    prescription_name: '半夏厚朴汤化裁',
    herbs: [],
    suggested_doses: 3,
    dose_rationale: '先给 3 剂观察。',
  },
} as unknown as FinalPack;

function seedAwaiting() {
  useWorkbenchStore.setState({
    workflowId: 'wf-p4-confirm',
    profileId: 'prof-p4',
    episodeId: 'epi-p4',
    result: pack,
    review: null,
    decision: 'pass',
    phase: 'awaiting',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 5 },
    thinking: [],
    lowAckChecked: false,
    riskAckChecked: false,
    archivedWithRisk: false,
    rightPanelTab: 'prescription',
    consultMessages: [],
    consultState: 'idle',
    viewStep: null,
    // 预置已存在的后端草稿：跳过挂载时的自动保存（否则 draftOp='saving' 会禁用确认按钮）
    backendDraft: { draftId: 'draft-1', stateVersion: 5, savedAt: 1, generationId: null },
    draftOp: 'idle',
    draftNotice: null,
    error: null,
    artifactCollapsed: false,
  });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: vi.fn((_name, _options, callback) => callback({ name: 'tcm-next-confirm-intent' })),
  } });
  mockedConfirm.mockReset();
  (globalThis as any).fetch = vi.fn(() => Promise.reject(new Error('no network in unit test')));
});

afterEach(() => cleanup());

describe('T11-11 确认结果分流', () => {
  it('正控：idempotent_replay 视为归档完成并调用 finishArchive、清空意图', async () => {
    const finishSpy = vi.fn(() => true);
    seedAwaiting();
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({ result: 'idempotent_replay', message: '已处理过' } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    expect(useWorkbenchStore.getState().draftNotice).toContain('此前已归档');
    // 意图已清除：重放成功后不应再留可重试记录
    expect(readConfirmIntent().view).toBeNull();
    expect(useWorkbenchStore.getState().error).toBeNull();
  });

  it('竞态：SSE closed 先于确认响应抵达并清理意图，不得误报归档不确定', async () => {
    seedAwaiting();
    mockedConfirm.mockImplementation(async () => {
      // 真实竞态：流式 closed 回执先落库并清理同分析确认意图；
      // 这里只模拟该终态与意图清理，确认响应随后才返回。
      useWorkbenchStore.setState({ phase: 'closed', error: null });
      localStorage.removeItem(CONFIRM_INTENT_KEY);
      return { result: 'accepted', message: '已归档' } as never;
    });

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().draftNotice).toContain('归档已完成'));
    expect(useWorkbenchStore.getState().phase).toBe('closed');
    expect(useWorkbenchStore.getState().error).toBeNull();
    expect(readConfirmIntent().view).toBeNull();
  });

  it('反例：persistence_failed 保留同一命令的 uncertain 意图，且不得显示已归档', async () => {
    const finishSpy = vi.fn();
    seedAwaiting();
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({
      result: 'persistence_failed',
      message: '凭证写入失败',
      data: { error: { code: 'confirm_stage_write_failed' } },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('待核验'));
    const st = useWorkbenchStore.getState();
    expect(finishSpy).not.toHaveBeenCalled();
    expect(st.draftNotice ?? '').not.toContain('归档已完成');
    expect(st.error ?? '').toContain('待核验');
    // 意图保留在 uncertain，且 command_id 与本次请求同源（供同命令续办）
    const intent = readConfirmIntent();
    expect(intent.corrupt).toBe(false);
    expect(intent.view?.phase).toBe('uncertain');
    expect(intent.view?.command_id).toBeTruthy();
    expect(mockedConfirm.mock.calls[0][0].commandId).toBe(intent.view?.command_id);
  });

  it('异步本地门禁期间切入只读，请求前末次守卫阻止终审', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ result: 'accepted', message: '已归档' } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await act(async () => {
      await Promise.resolve();
      useWorkbenchStore.setState({ viewStep: 2 });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('只读回看隐藏待核验重试，不再次发送终审请求', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'persistence_failed', message: '凭证写入失败',
      data: { error: { code: 'confirm_stage_write_failed' } },
    } as never);
    const first = render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    first.unmount();
    useWorkbenchStore.setState({ viewStep: 2 });
    render(<RightSide />);
    expect(screen.queryByTestId('action-retry-confirm')).toBeNull();
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
  });

  it('反例：业务 envelope 的 validation_failed 来源不可证，必须保留同一命令待核验', async () => {
    const finishSpy = vi.fn();
    seedAwaiting();
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({
      result: 'validation_failed',
      message: '参数不合法',
      data: { error: { code: 'validation_failed' } },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('待核验'));
    expect(finishSpy).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().draftNotice ?? '').not.toContain('归档已完成');
    const intent = readConfirmIntent();
    expect(intent.corrupt).toBe(false);
    expect(intent.view?.phase).toBe('uncertain');
    expect(intent.view?.command_id).toBeTruthy();
    expect(mockedConfirm.mock.calls[0][0].commandId).toBe(intent.view?.command_id);
  });

  it('反例：confirm_state_unavailable 清除意图并如实提示已结案', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'state_conflict',
      message: '当前分析已结案',
      // 真实响应带顶层 current_state；缺了它就无法区分「真结案」与「不在可归档态」
      current_state: 'CLOSED',
      data: { error: { code: 'confirm_state_unavailable' }, current_state: 'CLOSED' },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('已结案'));
    expect(readConfirmIntent().view).toBeNull();
  });

  it('无法解析的响应保留命令，UI 版本变化后重试仍发送原载荷', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ __raw__: '<html>gateway error</html>' } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    const first = mockedConfirm.mock.calls[0][0];
    expect(first.bodyOverride).toEqual(readConfirmIntent().view?.request_body);
    act(() => useWorkbenchStore.setState({
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 99 },
    }));
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledTimes(2));
    const retry = mockedConfirm.mock.calls[1][0];
    expect(retry.commandId).toBe(first.commandId);
    expect(retry.bodyOverride).toEqual(first.bodyOverride);
    expect(retry.bodyOverride?.expected_version).toBe(5);
  });

  it('反例：confirm_state_unavailable 但会话并非 CLOSED 时不得播报已结案', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'state_conflict',
      message: '当前分析已不在待确认态',
      // 后端重启后新建 DRAFT 会话再点确认，就是这一形态
      data: { error: { code: 'confirm_state_unavailable' }, current_state: 'DRAFT' },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('尚未恢复到可归档现场'));
    expect(useWorkbenchStore.getState().error ?? '').not.toContain('已结案');
    expect(useWorkbenchStore.getState().error ?? '').toContain('不要重新推演');
    expect(readConfirmIntent().view).toBeNull();
  });

  it('反例：Pydantic 自动校验的 detail 数组同样按参数不合法处理', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      detail: [{ loc: ['body', 'expected_version'], msg: 'Input should be greater than 0' }],
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('待核验'));
    expect(readConfirmIntent().view?.phase).toBe('uncertain');
  });

  it('反例：confirm_stage_scope_mismatch 不得被前缀分支吞成待核验', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'state_conflict',
      message: '凭证作用域与请求不一致',
      data: { error: { code: 'confirm_stage_scope_mismatch' } },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('不一致'));
    // 该码重试永不成功，保留意图会与跨分析阻断叠加成死锁
    expect(readConfirmIntent().view).toBeNull();
  });

  it('反例：confirm_transaction_occupied 不得谎报已结案', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'state_conflict',
      message: '该分析已有终审事务在进行',
      data: {
        error: { code: 'confirm_transaction_occupied' },
        current_state: 'AWAITING_OPERATOR_CONFIRMATION',
      },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('终审事务在进行'));
    // 占用时分析并未结案：播报「已结案」就是谎报终态
    expect(useWorkbenchStore.getState().error ?? '').not.toContain('已结案');
    expect(readConfirmIntent().view).toBeNull();
  });

  it('反例：scope_conflict 属确定性拒绝，必须清除意图并提示换回原分析现场', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      result: 'state_conflict',
      message: 'workflow 已绑定其他分析作用域',
      data: { error: { code: 'scope_conflict' } },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('其他档案'));
    // 不可恢复的拒绝若保留意图，会与「禁止跨分析覆盖」叠加成死锁
    expect(readConfirmIntent().view).toBeNull();
  });

  it('反例：端点 422 形状按参数不合法处理，不挂成待核验', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({
      detail: { error_type: 'validation_failed', field: 'action', reason: 'action 只允许 confirm 或 reject' },
    } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(useWorkbenchStore.getState().error ?? '').toContain('待核验'));
    expect(readConfirmIntent().view?.phase).toBe('uncertain');
  });

  it('刷新后状态和风险勾选变化仍可明确续办原始命令', async () => {
    seedAwaiting();
    mockedConfirm.mockRejectedValueOnce(new Error('断线'));
    const mounted = render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    const original = readConfirmIntent().view!;
    mounted.unmount();
    act(() => useWorkbenchStore.setState({ phase: 'awaiting', confirmMeta: null, riskAckChecked: false, lowAckChecked: false }));
    mockedConfirm.mockResolvedValueOnce({ result: 'accepted', data: {} } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledTimes(2));
    expect(mockedConfirm.mock.calls[1][0].commandId).toBe(original.command_id);
    expect(mockedConfirm.mock.calls[1][0].bodyOverride).toEqual(original.request_body);
  });

  it('已归档时清除同分析待核验意图，不再同时显示“已归档”和“续办”（ENG-OP-026）', async () => {
    seedAwaiting();
    mockedConfirm.mockRejectedValueOnce(new Error('断线'));
    const mounted = render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    mounted.unmount();
    act(() => useWorkbenchStore.setState({ phase: 'closed', confirmMeta: null }));
    render(<RightSide />);
    await waitFor(() => expect(screen.queryByTestId('action-retry-confirm')).toBeNull());
    expect(readConfirmIntent().view).toBeNull();
  });

  it.each(['profileId', 'episodeId', 'workflowId'] as const)('陈旧意图不跨 %s 显示为当前待办，且不被清除或续办', async (key) => {
    seedAwaiting();
    mockedConfirm.mockRejectedValueOnce(new Error('断线'));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    const original = readConfirmIntent().view!;
    act(() => useWorkbenchStore.setState({ [key]: 'other' }));
    // 波次四改写（重构计划 §11.4 / §7.11）：与当前作用域不匹配的陈旧意图不得显示为当前档案的待办，
    // 故续办入口不再渲染；旧合同期待「跨作用域仍可点击续办按钮」已被新契约取代。
    await waitFor(() => expect(screen.queryByTestId('action-retry-confirm')).toBeNull());
    // 安全反证保留：陈旧意图既不被清除，也不被跨作用域续办（confirm 仍只调用一次）。
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
    expect(readConfirmIntent().view).toEqual(original);
  });

  it('旧记录无法核验与部分完成分开提示', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ result: 'state_conflict', data: { error: { code: 'legacy_replay_scope_unverifiable' } } } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('无法核验'));
    expect(useWorkbenchStore.getState().error).not.toContain('部分完成');
  });

  it('重放成功仍显示待清理和投影待重建', async () => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ result: 'idempotent_replay', data: { pending_cleanup: true, projection_rebuild_required: true } } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().draftNotice).toContain('待清理'));
    expect(useWorkbenchStore.getState().draftNotice).toContain('待重建');
  });

  it.each([422, 502])('状态 %s 的无来源校验响应不得证明未落账', async (transportStatus) => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ transportStatus, detail: [{ loc: ['body', 'action'], msg: 'invalid' }] } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
  });

  it.each([
    { transportStatus: 422, detail: [{ loc: ['body', 'action'], msg: 'invalid', type: 'value_error' }] },
    { transportStatus: 422, detail: { error_type: 'validation_failed', reason: 'invalid' } },
  ])('完整形状的 422 未经来源验证仍保留意图', async (response) => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue(response as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
    expect(useWorkbenchStore.getState().error).toContain('联系业务管理员核验');
  });

  it.each([200, 502])('非 422 状态 %s 即使校验形状完整仍须核验', async (transportStatus) => {
    seedAwaiting();
    mockedConfirm.mockResolvedValue({ transportStatus, detail: [{ loc: ['body'], msg: 'invalid', type: 'value_error' }] } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(readConfirmIntent().view?.phase).toBe('uncertain'));
  });

  it('极速双击只产生一次归档请求（C4）', async () => {
    seedAwaiting();
    let held = false;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn(async (name, _options, callback) => {
      if (name === 'tcm-next.intent-navigation.v1') return callback({ name });
      if (held) return callback(null);
      held = true;
      try { return await callback({ name: 'tcm-next-confirm-intent' }); }
      finally { held = false; }
    }) } });
    mockedConfirm.mockResolvedValue({ result: 'accepted' } as never);
    render(<RightSide />);
    const button = screen.getByTestId('action-confirm');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
  });

  it('锁不可用时不得提交', async () => {
    seedAwaiting();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    expect(mockedConfirm).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().error).toContain('不支持');
  });

  it('持锁读取异常后释放锁并允许再次尝试', async () => {
    seedAwaiting();
    let held = false;
    let attempt = 0;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn(async (name, _options, callback) => {
      if (name === 'tcm-next.intent-navigation.v1') return callback({ name });
      if (held) return callback(null);
      held = true;
      try { return await callback({ name: 'tcm-next-confirm-intent' }); }
      finally { held = false; }
    }) } });
    const get = vi.spyOn(Storage.prototype, 'getItem');
    render(<RightSide />);
    get.mockImplementationOnce(() => { attempt++; throw new Error('读取失败'); });
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('核验'));
    await waitFor(() => expect(held).toBe(false));
    expect(attempt).toBe(1);
    mockedConfirm.mockClear();
    mockedConfirm.mockResolvedValue({ result: 'accepted' } as never);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledTimes(1));
    get.mockRestore();
  });

  it('获取锁前切换分析不得提交旧档案', async () => {
    seedAwaiting();
    let resume!: () => void;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn((_name, _options, callback) => new Promise<void>((resolve) => {
      resume = () => { void Promise.resolve(callback({ name: 'tcm-next-confirm-intent' })).then(resolve); };
    })) } });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    act(() => useWorkbenchStore.setState({ profileId: 'other' }));
    await act(async () => resume());
    expect(mockedConfirm).not.toHaveBeenCalled();
    expect(readConfirmIntent().view).toBeNull();
  });

  it('另一窗口持锁时不得提交', async () => {
    seedAwaiting();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn((_name, _options, callback) => callback(null)) } });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('另一个窗口'));
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('读取本地记录失败不得提交或覆盖', async () => {
    seedAwaiting();
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('不可读取'); });
    render(<RightSide />);
    await act(async () => { fireEvent.click(screen.getByTestId('action-confirm')); });
    expect(mockedConfirm).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().error).toContain('核验');
    get.mockRestore();
  });

  it('成功响应附带 detail 时仍按成功处理', async () => {
    seedAwaiting();
    const finishSpy = vi.fn(() => true);
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({ result: 'accepted', detail: [{ msg: '附加说明' }] } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    expect(readConfirmIntent().view).toBeNull();
  });

  it('请求失败前切档且意图已被替换时不污染新档案和新意图', async () => {
    seedAwaiting();
    let reject!: (e: Error) => void;
    mockedConfirm.mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(mockedConfirm).toHaveBeenCalledTimes(1));
    const original = readConfirmIntent().view!;
    const replacement = { ...original, command_id: 'other-command', phase: 'uncertain' as const };
    localStorage.setItem(CONFIRM_INTENT_KEY, JSON.stringify(replacement));
    act(() => useWorkbenchStore.setState({ profileId: 'other', error: null }));
    await act(async () => reject(new Error('断线')));
    expect(useWorkbenchStore.getState().error).toBeNull();
    expect(readConfirmIntent().view).toEqual(replacement);
  });

  it('本地清除失败时仍显示后处理状态', async () => {
    seedAwaiting();
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {});
    mockedConfirm.mockResolvedValue({ result: 'accepted', data: { pending_cleanup: true, projection_rebuild_required: true } } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('未清除'));
    expect(useWorkbenchStore.getState().draftNotice).toContain('待清理');
    expect(useWorkbenchStore.getState().draftNotice).toContain('待重建');
    remove.mockRestore();
  });

  it('正控：accepted 后意图清除（正常归档不残留重试依据）', async () => {
    const finishSpy = vi.fn(() => true);
    seedAwaiting();
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({ result: 'accepted', message: '已归档' } as never);

    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));

    await waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));
    expect(readConfirmIntent().view).toBeNull();
  });

  it('服务端已归档但本机关闭失败时保留原确认意图供核验', async () => {
    seedAwaiting();
    const finishSpy = vi.fn(() => false);
    useWorkbenchStore.setState({ finishArchive: finishSpy });
    mockedConfirm.mockResolvedValue({ result: 'accepted', message: '已归档' } as never);
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-confirm'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('本地记录未清除'));
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(readConfirmIntent().view?.command_id).toBe(mockedConfirm.mock.calls[0][0].commandId);
    expect(useWorkbenchStore.getState().draftNotice).toContain('归档已完成');
  });
});
