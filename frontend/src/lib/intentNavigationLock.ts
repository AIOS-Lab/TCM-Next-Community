export const INTENT_NAVIGATION_LOCK_NAME = 'tcm-next.intent-navigation.v1';

export class IntentNavigationLockError extends Error {
  constructor(public readonly code: 'unsupported' | 'busy') {
    super(code === 'unsupported' ? '当前环境不支持跨窗口协调，操作已阻止' : '另一窗口正在操作，请稍后重试');
    this.name = 'IntentNavigationLockError';
  }
}

/** 回调只能执行本地核验、落盘与导航切换；不得等待网络。所有参与方必须使用同一锁。 */
export async function withIntentNavigationLock<T>(work: () => T | Promise<T>, options: { wait?: boolean } = {}): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    throw new IntentNavigationLockError('unsupported');
  }
  return navigator.locks.request(INTENT_NAVIGATION_LOCK_NAME, { mode: 'exclusive', ifAvailable: options.wait !== true }, lock => {
    if (!lock) throw new IntentNavigationLockError('busy');
    return work();
  });
}
