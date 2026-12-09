// P1 SSE 注册层作用域守卫物理测试（合同 C1.2 §3.6 / §7 T08）。
// 用真实 WorkbenchStream + 假 EventSource 驱动 connect() 的注册路径，
// 不复制实现逻辑到测试里；验证「scope 失配时全部回调不 set」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchStream } from '../../lib/sse';
import { captureAsyncScope, useWorkbenchStore } from '../../store/useWorkbenchStore';
import { acceptsLegacyRunEvent, guardStreamScope } from './sseScope';

it('does not let an unscoped legacy result overwrite an active analysis run', () => {
  expect(acceptsLegacyRunEvent('intermediate_result', {}, true)).toBe(false);
  expect(acceptsLegacyRunEvent('final_prescription', {}, true)).toBe(false);
  expect(acceptsLegacyRunEvent('final_prescription', { operation_kind: 'adjustment' }, true)).toBe(true);
  expect(acceptsLegacyRunEvent('final_prescription', { status: 'archived_and_closed' }, true)).toBe(true);
  expect(acceptsLegacyRunEvent('final_prescription', {}, false)).toBe(true);
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly listeners: Record<string, Array<(ev: MessageEvent) => void>> = {};
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: MessageEvent) => void): void {
    (this.listeners[type] ||= []).push(fn);
  }

  close(): void {
    this.closed = true;
  }
}

function latestSource(): FakeEventSource {
  const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
  if (!es) throw new Error('未建立 EventSource');
  return es;
}

function emit(es: FakeEventSource, type: string, data: object): void {
  (es.listeners[type] || []).forEach((fn) =>
    fn({ data: JSON.stringify(data), lastEventId: 'evt-1' } as unknown as MessageEvent),
  );
}

function emitAll(es: FakeEventSource): void {
  Object.keys(es.listeners).forEach((type) => emit(es, type, { message: 'late', status: 'ok' }));
}

function resetStore(generationId: string | null = null): void {
  useWorkbenchStore.setState({
    profileId: 'A',
    episodeId: 'ep-A',
    workflowId: 'wf-1',
    navigationEpoch: 0,
    encounterEpoch: 0,
    generationId,
    chiefComplaint: '原主诉',
  });
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  FakeEventSource.instances.length = 0;
  localStorage.clear();
  resetStore();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SSE 注册层作用域守卫（T08）', () => {
  it('正控：同一作用域下事件与 onStatus 均可到达', () => {
    const onStatus = vi.fn();
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), onStatus);
    stream.on('thinking_token', handler);
    stream.on('cpm_alternatives_ready', handler);
    stream.connect();
    expect(onStatus).toHaveBeenCalledWith('connecting');
    const es = latestSource();
    emit(es, 'thinking_token', { message: 'ok' });
    emit(es, 'cpm_alternatives_ready', { cpm_alternatives: [] });
    expect(handler).toHaveBeenCalledTimes(2);
    stream.close();
    expect(es.closed).toBe(true);
  });

  it('回归 B1：同一分析内 encounterEpoch / generationId / episodeId 正常换代不得误杀回调', () => {
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('thinking_token', handler);
    stream.on('security_gate', handler);
    stream.on('error', handler);
    stream.connect();

    // 模拟同一条 SSE 连接上推演完成 / 候选换代 / 草稿恢复带来的正常状态变化
    useWorkbenchStore.setState({ encounterEpoch: 3, generationId: 'gen-9', episodeId: 'ep-restored',
      inputRevision: useWorkbenchStore.getState().inputRevision + 1, invocationId: 'inv-9' });
    emit(latestSource(), 'thinking_token', { message: 'ok' });
    emit(latestSource(), 'security_gate', { decision: 'clarify' });
    emit(latestSource(), 'error', { message: 'boom' });
    expect(handler).toHaveBeenCalledTimes(3);

    // 只有导航代次变化才代表分析已切换，此时才丢弃
    useWorkbenchStore.setState({ navigationEpoch: 99 });
    emit(latestSource(), 'thinking_token', { message: 'late' });
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('反例：切人后所有已注册事件与 onStatus 一律不触发，且不写 store', async () => {
    const onStatus = vi.fn();
    const handler = vi.fn();
    const polluting = vi.fn(() => useWorkbenchStore.setState({ chiefComplaint: '被迟到事件污染' }));
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), onStatus);
    for (const type of [
      'thinking_token', 'intermediate_result', 'review_verdict',
      'review_challenge_requested', 'review_challenge_replied',
      'final_prescription', 'security_gate', 'cpm_alternatives_ready', 'error',
    ]) {
      stream.on(type, handler);
    }
    stream.on('final_prescription', polluting);
    stream.connect();
    onStatus.mockClear();

    // 模拟统一导航到 B：代次严格递增，旧 scope 失效
    const nav = await useWorkbenchStore.getState().requestEncounter({
      kind: 'select_profile', profileId: 'B',
    });
    expect(nav.status).toBe('opened');

    const es = latestSource();
    emitAll(es);
    es.onopen?.();
    es.onerror?.();

    expect(handler).not.toHaveBeenCalled();
    expect(polluting).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().chiefComplaint).not.toBe('被迟到事件污染');
  });

  it('A→B→A：第一个 A 建立的流在其后两次导航后仍被丢弃', async () => {
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('thinking_token', handler);
    stream.connect();

    await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'A' });
    emit(latestSource(), 'thinking_token', { message: 'late-A1' });

    expect(handler).not.toHaveBeenCalled();
  });

  // 2026-11-13 施工事故：新建档导航把 profileId 置 null 后建连，提交推理时
  // ensureEncounterScope 才回填 prof-<workflowId>，严格相等会把整条推理链丢弃。
  it('正控：建连时 profileId 为 null，分析内首次绑定后事件仍必须送达', () => {
    useWorkbenchStore.setState({ profileId: null, episodeId: null, workflowId: 'wf-1' });
    const handler = vi.fn();
    const onStatus = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), onStatus);
    stream.on('final_prescription', handler);
    stream.on('thinking_token', handler);
    stream.connect();
    expect(latestSource().url).toContain('wf-1');

    // 与 ensureEncounterScope 同款回填：只写身份，不换 workflowId、不递增导航代次
    const scope = useWorkbenchStore.getState().ensureEncounterScope();
    expect(scope.profileId).toBe('prof-wf-1');
    expect(useWorkbenchStore.getState().navigationEpoch).toBe(0);

    emit(latestSource(), 'thinking_token', { message: '推理中' });
    emit(latestSource(), 'final_prescription', { status: 'awaiting' });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('反例：首次绑定之后若换成另一档案（未走导航）仍必须丢弃', () => {
    useWorkbenchStore.setState({ profileId: null, episodeId: null, workflowId: 'wf-1' });
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('final_prescription', handler);
    stream.connect();

    useWorkbenchStore.setState({ profileId: 'prof-A' });
    emit(latestSource(), 'final_prescription', { status: 'awaiting' });
    expect(handler).toHaveBeenCalledTimes(1);

    // 捕获时已有值后，串档一律拒绝
    useWorkbenchStore.setState({ profileId: 'prof-B' });
    emit(latestSource(), 'final_prescription', { status: 'awaiting' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('已知边界：钉住取首次观测值，此后任何改档仍被拒绝', () => {
    // 语义锚定：守卫在**首个事件到达时**钉住当时身份，而不是在建连时。
    // 因此若首个事件前身份已被改成非预期值，守卫无法区分「合法首绑定」与
    // 「先改档再来事件」。当前无可达路径：profileId 的写入口只有
    // requestEncounter（必递增 navigationEpoch，旧 scope 随即失效）与
    // ensureEncounterScope（只按当前 workflowId 派生），setProfile 无调用者。
    useWorkbenchStore.setState({ profileId: null, episodeId: null, workflowId: 'wf-1' });
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('thinking_token', handler);
    stream.connect();

    useWorkbenchStore.setState({ profileId: 'prof-B' });
    emit(latestSource(), 'thinking_token', { message: '首个事件' });
    expect(handler).toHaveBeenCalledTimes(1); // 钉住 prof-B

    useWorkbenchStore.setState({ profileId: 'prof-C' });
    emit(latestSource(), 'thinking_token', { message: '改档后事件' });
    expect(handler).toHaveBeenCalledTimes(1); // 与钉住值不符，拒绝
  });

  it('cpm_alternatives_ready 额外要求 generationId 一致；其它事件不受该条件影响', () => {
    resetStore('gen-1');
    const cpm = vi.fn();
    const thinking = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('cpm_alternatives_ready', cpm);
    stream.on('thinking_token', thinking);
    stream.connect();

    useWorkbenchStore.setState({ generationId: 'gen-2' });
    emit(latestSource(), 'cpm_alternatives_ready', { cpm_alternatives: [] });
    emit(latestSource(), 'thinking_token', { message: 'same-scope' });

    expect(cpm).not.toHaveBeenCalled();
    expect(thinking).toHaveBeenCalledTimes(1);
  });

  it('反例：SSE 事件载荷携带不同 workflow_id / round_index / invocation_id 时直接丢弃', () => {
    useWorkbenchStore.setState({
      profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-1',
      roundIndex: 1, invocationId: 'inv-current',
    });
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('final_prescription', handler);
    stream.connect();

    const es = latestSource();
    emit(es, 'final_prescription', { workflow_id: 'wf-other', round_index: 1, invocation_id: 'inv-current' });
    emit(es, 'final_prescription', { workflow_id: 'wf-1', round_index: 0, invocation_id: 'inv-current' });
    emit(es, 'final_prescription', { workflow_id: 'wf-1', round_index: 1, invocation_id: 'inv-stale' });
    expect(handler).not.toHaveBeenCalled();

    emit(es, 'final_prescription', { workflow_id: 'wf-1', round_index: 1, invocation_id: 'inv-current' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('反例：同一 workflow_id 改填后，旧 fact_revision 事件直接丢弃', () => {
    useWorkbenchStore.setState({
      profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-1',
      roundIndex: 0, inputRevision: 5, invocationId: 'inv-new',
    });
    const handler = vi.fn();
    const stream = new WorkbenchStream('wf-1');
    guardStreamScope(stream, captureAsyncScope(), vi.fn());
    stream.on('final_prescription', handler);
    stream.connect();

    const es = latestSource();
    emit(es, 'final_prescription', { workflow_id: 'wf-1', fact_revision: 4 });
    expect(handler).not.toHaveBeenCalled();

    emit(es, 'final_prescription', { workflow_id: 'wf-1', fact_revision: 5 });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
