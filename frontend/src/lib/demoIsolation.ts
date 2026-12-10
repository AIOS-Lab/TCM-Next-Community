// Shared by transport and persistence without importing the workbench store.
let isolated = false;
export const isDemoIsolated = () => isolated;
export function setDemoIsolation(value: boolean) { isolated = value; }
export function assertLiveTransport() {
  if (isolated) throw new Error('内置案例仅在内存中展示，不发送请求。');
}
