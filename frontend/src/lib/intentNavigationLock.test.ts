import { afterEach, describe, expect, it, vi } from 'vitest';
import { INTENT_NAVIGATION_LOCK_NAME, IntentNavigationLockError, withIntentNavigationLock } from './intentNavigationLock';

afterEach(() => vi.unstubAllGlobals());

describe('意图与导航共享锁', () => {
  it('不支持时阻止回调', async () => {
    vi.stubGlobal('navigator', {});
    const work = vi.fn();
    await expect(withIntentNavigationLock(work)).rejects.toMatchObject({ code: 'unsupported' });
    expect(work).not.toHaveBeenCalled();
  });

  it('占用时阻止回调', async () => {
    const request = vi.fn((_name, _options, callback) => callback(null));
    vi.stubGlobal('navigator', { locks: { request } });
    const work = vi.fn();
    await expect(withIntentNavigationLock(work)).rejects.toBeInstanceOf(IntentNavigationLockError);
    await expect(withIntentNavigationLock(work)).rejects.toMatchObject({ code: 'busy' });
    expect(request).toHaveBeenCalledWith(INTENT_NAVIGATION_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, expect.any(Function));
    expect(work).not.toHaveBeenCalled();
  });

  it('持锁至异步本地事务完成，异常向上传递', async () => {
    let held = false;
    const request = vi.fn(async (_name, _options, callback) => {
      if (held) return callback(null);
      held = true;
      try { return await callback({}); } finally { held = false; }
    });
    vi.stubGlobal('navigator', { locks: { request } });
    let finish!: () => void;
    const first = withIntentNavigationLock(() => new Promise<string>(resolve => { finish = () => resolve('committed'); }));
    await expect(withIntentNavigationLock(vi.fn())).rejects.toMatchObject({ code: 'busy' });
    finish();
    await expect(first).resolves.toBe('committed');
    await expect(withIntentNavigationLock(() => { throw new Error('事务失败'); })).rejects.toThrow('事务失败');
    await expect(withIntentNavigationLock(() => 42)).resolves.toBe(42);
  });
});
