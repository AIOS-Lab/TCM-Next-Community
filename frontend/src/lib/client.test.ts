// 传输层超时兜底回归（本次修复的防线锁定）：
// 浏览器原生 fetch 无超时，连接半开/服务端僵死时 Promise 可能永不 settle，
// 调用方只有 running/failed 两个终态时界面会永久卡在"进行中"且重试不可达。
// 本测试证明：请求超时会被主动 abort 并抛出可识别错误，绝不无限挂起。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiGet,
  apiGetChecked,
  apiPost,
  apiPostWithStatus,
  apiPatch,
  CONSULT_TIMEOUT_MS,
  COMMAND_TIMEOUT_MS,
} from './client';

vi.mock('../api/feedback', () => ({ getPrincipal: vi.fn(async () => ({ token: 'synthetic-test-token', principal_id: 'operator' })) }));

/** 造一个"永不 settle、但响应 abort 信号"的 fetch 替身，模拟服务端僵死。 */
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) {
          if (signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }
      }),
  );
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('lib/client 超时兜底', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('服务端僵死时，apiGet 在超时后抛出可识别的超时错误（不永久挂起）', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    const p = apiGet('/system/health', 1000);
    const expectation = expect(p).rejects.toThrow(/请求超时/);
    await vi.advanceTimersByTimeAsync(1000);
    await expectation;
  });

  it('研析命令使用分级超时 CONSULT_TIMEOUT_MS（120s），到时主动 abort', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const p = apiPost('/workbench/consult', {}, CONSULT_TIMEOUT_MS);
    const expectation = expect(p).rejects.toThrow(/请求超时/);

    // 未到超时点：仍挂起
    await vi.advanceTimersByTimeAsync(CONSULT_TIMEOUT_MS - 1000);
    let settled = false;
    p.catch(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // 越过超时点：抛错
    await vi.advanceTimersByTimeAsync(1000);
    await expectation;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([404, 500])('严格 GET 拒绝状态 %s，即使响应体合法', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ episode_id: 'valid' }]), { status })));
    await expect(apiGetChecked('/profiles/p/episodes')).rejects.toThrow(`HTTP ${status}`);
  });

  it('连续分析来源核验通过真实传输包装携带当前主体令牌', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ schema_version: 'episode_selection_reference.v1', profile_id: 'p', episode_id: 'e' }));
    vi.stubGlobal('fetch', fetchMock);
    const { verifyFollowupSource } = await import('../features/workbench/followupSource');
    await expect(verifyFollowupSource('p', 'e')).resolves.toMatchObject({ profile_id: 'p', episode_id: 'e' });
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/profiles/p/episodes/e/selection-reference', expect.objectContaining({
      headers: expect.objectContaining({ 'X-TCM-Principal-Token': 'synthetic-test-token' }),
    }));
  });

  it('正常响应按 JSON 解析返回，且不误报超时（对照）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ status: 'healthy' })));
    const out = await apiGet<{ status: string }>('/system/health', 1000);
    expect(out.status).toBe('healthy');
  });

  it('apiPost 透传自定义超时值到 fetch 的 signal 机制（240s 命令链）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ result: 'accepted' }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await apiPost<{ result: string }>(
      '/workbench/command',
      { x: 1 },
      COMMAND_TIMEOUT_MS,
    );
    expect(out.result).toBe('accepted');
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const init = calls[0]![1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method).toBe('POST');
  });

  it('确认请求传输结果保留真实 HTTP 状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: [{ msg: 'invalid' }] }), { status: 422 })));
    const out = await apiPostWithStatus('/workbench/confirm', {}, 1000);
    expect(out.status).toBe(422);
    expect(out.body).toEqual({ detail: [{ msg: 'invalid' }] });
  });

  it('apiPatch 走同一超时通道（PATCH 不再裸 fetch 绕过超时纪律）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await apiPatch<{ ok: boolean }>('/workbench/draft/wf-1', { title: 't' }, 1000);
    expect(out.ok).toBe(true);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    const init = calls[0]![1];
    expect(init.method).toBe('PATCH');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
