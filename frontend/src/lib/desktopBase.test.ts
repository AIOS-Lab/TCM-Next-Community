import { afterEach, expect, it, vi } from 'vitest';
import { apiGet } from './client';
import { getBootstrapApi } from '../chatcore/api';
afterEach(() => { delete (window as any).desktop; delete (window as any).__customApiBase; vi.unstubAllGlobals(); });
it.each([false, true])('桌面基址等待同步或异步桥接返回，并用于工作台和自由对话：%s', async asyncBridge => {
  (window as any).desktop = { getApiBase: vi.fn(() => asyncBridge ? Promise.resolve('http://127.0.0.1:18022/api/v1') : 'http://127.0.0.1:18022/api/v1') };
  const fetcher = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetcher);
  await apiGet('/system/health');
  await getBootstrapApi();
  expect(fetcher.mock.calls.map(call => (call as unknown[])[0])).toEqual(['http://127.0.0.1:18022/api/v1/system/health', 'http://127.0.0.1:18022/api/v1/chatcore/bootstrap?session_status=active&limit=50&offset=0']);
});
it('桌面桥失败使用默认地址', async () => {
  (window as any).desktop = { getApiBase: () => Promise.reject(new Error('bridge failed')) };
  const fetcher = vi.fn(async () => new Response('{}')); vi.stubGlobal('fetch', fetcher);
  await apiGet('/system/health');
  expect(fetcher).toHaveBeenCalledWith('/api/v1/system/health', expect.anything());
});
