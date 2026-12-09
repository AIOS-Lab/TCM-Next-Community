import { afterEach, expect, it, vi } from 'vitest';
import { createSessionApi, sendCommandApi } from './api';
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
it.each([['创建', 30_000, () => createSessionApi()], ['发送', 90_000, () => sendCommandApi({ command_id: 'c', session_id: 's', message: '问题' })]] as const)('%s请求在明确期限中止并给中文提示', async (_name, timeout, request) => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
    signal = init.signal;
    signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  })));
  const result = expect(request()).rejects.toThrow('请求超时');
  await vi.advanceTimersByTimeAsync(timeout - 1);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
