import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
const { ProcessManager } = createRequire(import.meta.url)('../../../electron/process_manager.cjs');
it('健康检查未就绪时不返回端口，成功后才就绪', async () => {
  const manager = new ProcessManager();
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('not ready')).mockResolvedValueOnce({ ok: true });
  await manager.waitUntilReady(18022, { fetcher, timeoutMs: 100, intervalMs: 1 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0][0]).toBe('http://127.0.0.1:18022/api/v1/system/health');
});
it('启动期限耗尽后给出中文错误', async () => {
  const manager = new ProcessManager();
  await expect(manager.waitUntilReady(18022, { fetcher: async () => ({ ok: false }), timeoutMs: 5, intervalMs: 1 })).rejects.toThrow('分析服务启动超时');
});
