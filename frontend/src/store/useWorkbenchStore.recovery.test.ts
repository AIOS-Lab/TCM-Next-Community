// L1/jsdom 合成存储证据，不代表真实浏览器跨标签或服务代际隔离验收。
import { webcrypto } from 'node:crypto';
import * as feedbackApi from '../api/feedback';
import * as feedbackLocal from '../lib/feedbackLocal';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { clearLocalEncounterDraftsSafely, flushPendingEncounterWrite, recallPendingDraftSafely, prefetchEncounterRecoveryAdmission, closeEncounterSafely, recoverEncounterTransaction, inspectRecoverableEncounter, listRecoverableEncounters, pureStatePatch, scopedEncounterKey, useWorkbenchStore } from './useWorkbenchStore';

const store = () => useWorkbenchStore.getState();
const INDEX = 'tcm-next.recoverable-encounters.v1';
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: vi.fn(async (_name, _options, callback) => callback({ name: '合成锁' })),
  } });
  useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'wf-a', profileId: 'p-a', navigationEpoch: 7,
    encounterContext: { kind: 'follow_up', profileId: 'p-a', sourceEpisodeId: 'src-a', feedbackSessionId: null, stage: 'collect', workflowId: null },
    chiefComplaint: '合成主诉' });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function prepareRecovery() {
  await store().preserveRecoverableEncounter();
  useWorkbenchStore.setState({ workflowId: 'wf-b', navigationEpoch: 9, chiefComplaint: '当前未保存主诉' });
}
const admitted = { verify: () => true };

describe('草稿架晚到元数据', () => {
  it('同代次SSE重放不使对账失效、不覆盖已保存元数据', () => {
    const pack = { generation_id: 'gen-a', review: { decision: 'pass' } } as never;
    useWorkbenchStore.setState({ phase: 'running', result: null, generationId: null });
    store().applyFinal(pack);
    store().setConfirmMeta('AWAITING_OPERATOR_CONFIRMATION', 9);
    const epoch = store().encounterEpoch;
    store().applyFinal(pack);
    expect(store().encounterEpoch).toBe(epoch);
    expect(store().confirmMeta?.version).toBe(9);
  });
  it('最终事件后到达的回执进入草稿架，召回保留原身份与归档版本', async () => {
    useWorkbenchStore.setState({ episodeId: 'ep-a', phase: 'awaiting', confirmMeta: null, backendDraft: null });
    store().upsertPendingDraft();
    store().setConfirmMeta('AWAITING_OPERATOR_CONFIRMATION', 9);
    store().setBackendDraft({ draftId: 'draft-a', stateVersion: 9, generationId: 'gen-a', savedAt: 1 });
    await store().saveActiveEncounter();
    useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'blank', navigationEpoch: 8 });
    expect(await recallPendingDraftSafely('wf-a')).toBe(true);
    expect(store().workflowId).toBe('wf-a');
    expect(store().encounterNavBusy).toBe(false);
    expect(store().episodeId).toBe('ep-a');
    expect(store().confirmMeta?.version).toBe(9);
    expect(store().backendDraft?.draftId).toBe('draft-a');
  });
  it('索引陈旧时使用同身份精确快照，损坏精确记录则保持当前现场', async () => {
    useWorkbenchStore.setState({ episodeId: 'ep-a', phase: 'awaiting', confirmMeta: null });
    store().upsertPendingDraft();
    store().setConfirmMeta('AWAITING_OPERATOR_CONFIRMATION', 11);
    store().strictSaveActiveEncounter({ ...JSON.parse(localStorage.getItem('tcm-next.pendingDrafts.v1')!)[0].snapshot, confirmMeta: store().confirmMeta });
    useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'blank', navigationEpoch: 8 });
    expect(await recallPendingDraftSafely('wf-a')).toBe(true);
    expect(store().confirmMeta?.version).toBe(11);
    store().upsertPendingDraft();
    localStorage.setItem(scopedEncounterKey('wf-a'), '{bad');
    useWorkbenchStore.setState({ ...pureStatePatch(), workflowId: 'current', chiefComplaint: '保留当前输入' });
    expect(await recallPendingDraftSafely('wf-a')).toBe(false);
    expect(store().chiefComplaint).toBe('保留当前输入');
  });
});

describe('真实能力读取准入编排（合成transport层）', () => {
  function transport(enforced = true, status: 'clear' | 'pending' | 'unknown' = 'clear') {
    return {
      principal: vi.fn(async () => ({ principal_id: 'operator_default', token: '合成令牌' })),
      instance: vi.fn(async () => 'instance-a'),
      capability: vi.fn(async () => ({ feedback_write_capability: { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced, principal_id: 'operator_default', server_instance_id: 'instance-a' } })),
      inspect: vi.fn(async () => ({ status })),
    };
  }
  it('生产store入口实际获取认证能力并调用production只读未决接口后恢复', async () => {
    await prepareRecovery();
    vi.spyOn(feedbackApi, 'getPrincipal').mockResolvedValue({ principal_id: 'operator_default', token: '合成令牌' });
    vi.spyOn(feedbackApi, 'instanceId').mockResolvedValue('instance-a');
    vi.spyOn(feedbackApi, 'sampleRequest').mockResolvedValue({ feedback_write_capability: {
      schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true,
      principal_id: 'operator_default', server_instance_id: 'instance-a',
    } });
    const inspect = vi.spyOn(feedbackLocal, 'inspectEncounterRecoveryIntents').mockResolvedValue({ status: 'clear' });
    expect(await store().recoverEncounter('wf-a')).toEqual({ status: 'opened', reason: 'none', workflowId: 'wf-a' });
    expect(feedbackApi.sampleRequest).toHaveBeenCalledWith('/system/feedback-write-capability', undefined, 'GET', true);
    expect(inspect).toHaveBeenCalledWith('operator_default', 'instance-a');
  });
  it('认证能力匹配后仅锁内只读查未决，正控恢复真实workflow', async () => {
    await prepareRecovery();
    const api = transport();
    const admission = await prefetchEncounterRecoveryAdmission(api);
    expect(api.inspect).not.toHaveBeenCalled();
    expect(admission).not.toBeNull();
    expect((await recoverEncounterTransaction('wf-a', admission!)).status).toBe('opened');
    expect(api.inspect).toHaveBeenCalledWith('operator_default', 'instance-a');
    expect(store().workflowId).toBe('wf-a');
  });
  it('能力关闭、实例不匹配默认拒绝', async () => {
    expect(await prefetchEncounterRecoveryAdmission(transport(false))).toBeNull();
    const api = transport();
    api.instance.mockResolvedValue('changed');
    expect(await prefetchEncounterRecoveryAdmission(api)).toBeNull();
  });
  it('持久未决或无法读取阻止恢复且保持未保存现场', async () => {
    await prepareRecovery();
    for (const state of ['pending', 'unknown'] as const) {
      const admission = await prefetchEncounterRecoveryAdmission(transport(true, state));
      expect((await recoverEncounterTransaction('wf-a', admission!)).status).toBe('blocked');
      expect(store().chiefComplaint).toBe('当前未保存主诉');
    }
  });
});

describe('准入注入的真实恢复事务（合成层）', () => {
  it('正控：保存当前现场后恢复精确workflow并增加epoch', async () => {
    await prepareRecovery();
    expect(await recoverEncounterTransaction('wf-a', admitted)).toEqual({ status: 'opened', reason: 'none', workflowId: 'wf-a' });
    expect(store()).toMatchObject({ workflowId: 'wf-a', chiefComplaint: '合成主诉', encounterNavBusy: false });
    expect(store().navigationEpoch).toBeGreaterThan(9);
    expect(JSON.parse(localStorage.getItem(scopedEncounterKey('wf-b'))!).chiefComplaint).toBe('当前未保存主诉');
    expect(await inspectRecoverableEncounter('wf-b')).toMatchObject({ status: 'ok', snapshot: { workflowId: 'wf-b' } });
  });
  it('保存失败零切换，目标保持原样', async () => {
    await prepareRecovery();
    const original = localStorage.getItem(scopedEncounterKey('wf-a'));
    vi.spyOn(store(), 'strictSaveActiveEncounter').mockReturnValue({ ok: false, reason: 'write_failed' });
    expect(await recoverEncounterTransaction('wf-a', admitted)).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect(store()).toMatchObject({ workflowId: 'wf-b', chiefComplaint: '当前未保存主诉', navigationEpoch: 9 });
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).toBe(original);
  });
  it('准入等待时目标变化即阻断且保存不丢', async () => {
    await prepareRecovery();
    let calls = 0;
    const admission = { verify: () => {
      if (++calls === 2) localStorage.setItem(scopedEncounterKey('wf-a'), '{}');
      return true;
    } };
    expect((await recoverEncounterTransaction('wf-a', admission)).status).toBe('blocked');
    expect(store().workflowId).toBe('wf-b');
    expect(localStorage.getItem(scopedEncounterKey('wf-b'))).not.toBeNull();
  });
  it('关闭与跨来源均拒绝恢复', async () => {
    await prepareRecovery();
    localStorage.setItem('tcm-next.recoverable-closed.v1.wf-a', JSON.stringify({ version: 1, workflowId: 'wf-a', closed: true }));
    expect((await recoverEncounterTransaction('wf-a', admitted)).status).toBe('blocked');
    localStorage.removeItem('tcm-next.recoverable-closed.v1.wf-a');
    useWorkbenchStore.setState({ encounterContext: { kind: 'follow_up', profileId: 'p-a', sourceEpisodeId: 'other', feedbackSessionId: null, stage: 'collect', workflowId: null } });
    expect((await recoverEncounterTransaction('wf-a', admitted)).status).toBe('blocked');
    expect(store().workflowId).toBe('wf-b');
  });
});

describe('普通现场保全与只读发现', () => {
  it('归档墓碑失败不改变现场或删除原快照', async () => {
    await flushPendingEncounterWrite();
    await store().preserveRecoverableEncounter();
    const raw = localStorage.getItem(scopedEncounterKey('wf-a'));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (key.startsWith('tcm-next.recoverable-closed.v1.')) throw new Error('合成墓碑失败');
      original.call(this, key, value);
    });
    expect(await closeEncounterSafely('archive')).toBe(false);
    expect(store().phase).toBe('idle');
    expect(store().chiefComplaint).toBe('合成主诉');
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).toBe(raw);
  });
  it('设置页本机草稿清理受协调保护，关闭已登记现场且不改服务器数据', async () => {
    await flushPendingEncounterWrite();
    await store().preserveRecoverableEncounter();
    localStorage.setItem('unrelated-local-setting', 'preserve');
    useWorkbenchStore.setState({ encounterNavBusy: true });
    expect(await clearLocalEncounterDraftsSafely()).toBe(false);
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).not.toBeNull();
    useWorkbenchStore.setState({ encounterNavBusy: false });
    expect(await clearLocalEncounterDraftsSafely()).toBe(true);
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).toBeNull();
    expect(await inspectRecoverableEncounter('wf-a')).toEqual({ status: 'closed' });
    expect(localStorage.getItem('unrelated-local-setting')).toBe('preserve');
    expect(store().chiefComplaint).toBe('');
  });
  it('已登记原文损坏时普通保存和导航保留原字节，不用当前内存重新签摘要', async () => {
    await flushPendingEncounterWrite();
    await store().preserveRecoverableEncounter();
    const key = scopedEncounterKey('wf-a');
    const damaged = JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), chiefComplaint: '登记外修改' });
    localStorage.setItem(key, damaged);
    store().setChiefComplaint('当前内存另有内容');
    expect(await store().saveActiveEncounter()).toBe(false);
    expect((await store().requestEncounter({ kind: 'new_encounter', profileId: 'p-a' })).status).toBe('blocked');
    expect(localStorage.getItem(key)).toBe(damaged);
    expect(store().chiefComplaint).toBe('当前内存另有内容');
    expect(store().workflowId).toBe('wf-a');
    expect(await inspectRecoverableEncounter('wf-a')).toEqual({ status: 'corrupt' });
  });
  it('公开保存与刷新前落盘均更新已登记摘要，锁不可用时零写入', async () => {
    await flushPendingEncounterWrite();
    await store().preserveRecoverableEncounter();
    store().setChiefComplaint('公开保存后的输入');
    expect(await store().saveActiveEncounter()).toBe(true);
    expect(await inspectRecoverableEncounter('wf-a')).toMatchObject({ status: 'ok', snapshot: { chiefComplaint: '公开保存后的输入' } });
    store().setChiefComplaint('刷新前最新输入');
    expect(await flushPendingEncounterWrite()).toBe(true);
    expect(await inspectRecoverableEncounter('wf-a')).toMatchObject({ status: 'ok', snapshot: { chiefComplaint: '刷新前最新输入' } });
    const raw = localStorage.getItem(scopedEncounterKey('wf-a'));
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    store().setChiefComplaint('锁不可用时保留内存');
    expect(await store().saveActiveEncounter()).toBe(false);
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).toBe(raw);
    expect(store().chiefComplaint).toBe('锁不可用时保留内存');
  });
  it('保全后自动保存新输入保持索引有效，再次导航保存后仍可精确恢复', async () => {
    await flushPendingEncounterWrite();
    await store().preserveRecoverableEncounter();
    store().setChiefComplaint('保全后继续编辑');
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(async () => {
      expect(await inspectRecoverableEncounter('wf-a')).toMatchObject({ status: 'ok', snapshot: { chiefComplaint: '保全后继续编辑' } });
    });
    const out = await store().requestEncounter({ kind: 'new_encounter', profileId: 'p-a' });
    expect(out.status).toBe('opened');
    expect(await inspectRecoverableEncounter('wf-a')).toMatchObject({ status: 'ok', snapshot: { chiefComplaint: '保全后继续编辑' } });
    expect((await listRecoverableEncounters('p-a', 'src-a')).entries).toHaveLength(1);
  });
  it('已登记索引更新失败阻断导航且不丢内存输入', async () => {
    await store().preserveRecoverableEncounter();
    store().setChiefComplaint('必须保留的新输入');
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(this: Storage, key, value) {
      if (key === INDEX) throw new Error('合成索引保存失败');
      original.call(this, key, value);
    });
    expect((await store().requestEncounter({ kind: 'new_encounter', profileId: 'p-a' })).status).toBe('blocked');
    expect(store()).toMatchObject({ workflowId: 'wf-a', chiefComplaint: '必须保留的新输入', encounterNavBusy: false });
  });
  it('严格双键保存后登记摘要，并按档案和来源精确过滤', async () => {
    expect(await store().preserveRecoverableEncounter()).toEqual({ status: 'unchanged', reason: 'none' });
    expect(await inspectRecoverableEncounter('wf-a')).toMatchObject({ status: 'ok', snapshot: { workflowId: 'wf-a' } });
    expect((await listRecoverableEncounters('p-a', 'src-a')).entries).toHaveLength(1);
    expect((await listRecoverableEncounters('p-b', 'src-a')).entries).toEqual([]);
    expect((await listRecoverableEncounters('p-a', 'src-b')).entries).toEqual([]);
    expect(navigator.locks.request).toHaveBeenCalledWith('tcm-next.intent-navigation.v1', { mode: 'exclusive', ifAvailable: true }, expect.any(Function));
  });
  it('双键部分失败不登记索引，也不切换现场', async () => {
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, raw) {
      if (key === scopedEncounterKey('wf-a')) throw new DOMException('满', 'QuotaExceededError');
      set.call(this, key, raw);
    });
    expect(await store().preserveRecoverableEncounter()).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect(localStorage.getItem(INDEX)).toBeNull();
    expect(store()).toMatchObject({ workflowId: 'wf-a', chiefComplaint: '合成主诉', encounterNavBusy: false });
  });
  it('索引写失败保留已保存记录且不假报保全成功', async () => {
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, raw) {
      if (key === INDEX) throw new Error('合成失败');
      set.call(this, key, raw);
    });
    expect((await store().preserveRecoverableEncounter()).status).toBe('blocked');
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).not.toBeNull();
  });
  it('受保护关闭在锁不可用时不删除，取得锁后先墓碑再清理', async () => {
    await store().preserveRecoverableEncounter();
    const locks = navigator.locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    expect(await closeEncounterSafely('discard')).toBe(false);
    expect(store().chiefComplaint).toBe('合成主诉');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    expect(await closeEncounterSafely('discard')).toBe(true);
    expect(await inspectRecoverableEncounter('wf-a')).toEqual({ status: 'closed' });
  });
  it('关闭墓碑撤销登记，残留旧索引也不可恢复', async () => {
    await store().preserveRecoverableEncounter();
    const oldIndex = localStorage.getItem(INDEX)!;
    store().finishArchive(false);
    localStorage.setItem(INDEX, oldIndex);
    expect(await inspectRecoverableEncounter('wf-a')).toEqual({ status: 'closed' });
    expect((await listRecoverableEncounters('p-a', 'src-a')).entries).toEqual([]);
  });
  it('scoped 篡改不回退全局，列表明确提示无法核验', async () => {
    await store().preserveRecoverableEncounter();
    localStorage.setItem(scopedEncounterKey('wf-a'), '{}');
    expect(await inspectRecoverableEncounter('wf-a')).toEqual({ status: 'corrupt' });
    expect(await listRecoverableEncounters('p-a', 'src-a')).toMatchObject({ entries: [], warning: expect.any(String) });
  });
  it('锁不可用或竞争时零写入且释放busy', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    expect(await store().preserveRecoverableEncounter()).toEqual({ status: 'blocked', reason: 'busy' });
    expect(localStorage.length).toBe(0);
    expect(store().encounterNavBusy).toBe(false);
  });
  it('未闭合旧页与intent门禁时明确拒绝编辑恢复，不覆盖未保存现场', async () => {
    await store().preserveRecoverableEncounter();
    store().setChiefComplaint('未保存新内容');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('合成未认证能力')));
    expect(await store().recoverEncounter('wf-a')).toEqual({ status: 'blocked', reason: 'scope_unavailable' });
    expect(store().chiefComplaint).toBe('未保存新内容');
    expect(store().navigationEpoch).toBe(7);
  });
});
