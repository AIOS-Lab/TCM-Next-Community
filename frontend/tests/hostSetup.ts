// jsdom 不实现 Web Locks；此替身只验证调用方行为，不能代替浏览器跨标签证据。
import { beforeEach } from 'vitest';
beforeEach(() => {
  // A fresh jsdom origin has no IDB implementation: this is an explicit empty
  // directory fixture, not a fake production DB or recovery success. IDB tests
  // override it with their own factory; browser tests use real transactions.
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { databases: async () => [] } });
  let held = false;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, _options: unknown, work: (lock: object | null) => unknown) => {
      if (held) return work(null);
      held = true;
      try { return await work({}); } finally { held = false; }
    },
  } });
});
