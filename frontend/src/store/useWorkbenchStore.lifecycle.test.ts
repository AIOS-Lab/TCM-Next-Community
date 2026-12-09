import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pureStatePatch, scopedEncounterKey, snapshotFromState, snapshotHasContent, listProfileEncounterRecords, useWorkbenchStore } from './useWorkbenchStore';
const store = () => useWorkbenchStore.getState();
const activeKey = 'tcm-next.activeEncounter.v1';
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear();
  useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'lock-test', profileId: 'real', pendingRun: null, encounterNavBusy: false });
  store().setProfileInput({ name: '张三', age: 42, gender: 'male', chronicDiseases: ['既往记录'] });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
it('rejects inherited metadata, accepts substantive input and new profile metadata', () => {
  const shell = snapshotFromState(store());
  expect(snapshotHasContent(shell)).toBe(false);
  expect(snapshotHasContent({ ...shell, chiefComplaint: '  ' })).toBe(false);
  expect(snapshotHasContent({ ...shell, chiefComplaint: '睡眠困扰' })).toBe(true);
  expect(snapshotHasContent({ ...shell, review: {} })).toBe(true);
  expect(snapshotHasContent({ ...shell, step: 2, followupAnswers: { sleep: '多梦' } })).toBe(true);
  expect(snapshotHasContent({ ...shell, profileId: null })).toBe(true);
  expect(snapshotHasContent({ ...shell, profileId: 'prof-lock-test' })).toBe(true);
});
it('filters stale existing-profile shells from the saved list', async () => {
  localStorage.setItem(scopedEncounterKey('lock-test'), JSON.stringify(snapshotFromState(store())));
  expect((await listProfileEncounterRecords('real')).records).toEqual([]);
});
it('deletes scoped and active keys without autosave resurrection', async () => {
  store().setChiefComplaint('睡眠困扰');
  expect(store().strictSaveActiveEncounter(snapshotFromState(store())).ok).toBe(true);
  expect(localStorage.getItem(activeKey)).not.toBeNull();
  expect(await store().deleteLocalDraft('lock-test')).toEqual({ ok: true });
  await vi.advanceTimersByTimeAsync(1000);
  expect(localStorage.getItem(activeKey)).toBeNull();
  expect(localStorage.getItem(scopedEncounterKey('lock-test'))).toBeNull();
  expect(store().pendingDrafts).toEqual([]);
  expect((await listProfileEncounterRecords('real')).records).toEqual([]);
});
it('rejects deletion of the running active workflow', async () => {
  useWorkbenchStore.setState({ phase: 'running' });
  expect(await store().deleteLocalDraft('lock-test')).toEqual({ ok: false, error: '当前分析正在运行，暂不可删除' });
});
