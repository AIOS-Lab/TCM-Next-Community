// §11 单元/本机存储层：真实 store、真实意图读取与锁包装；hostSetup 提供 Web Locks 和空 IDB 目录替身。
// 不模拟业务成功、不访问服务/模型/真实档案本人，不把 jsdom 证据称为真实跨窗口或 IDB 事务证据。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyRecordSelectionSnapshot, backendDraftToSnapshot, captureAsyncScope, continueLocalEncounter, listProfileEncounterRecords,
  readExactScopedEncounter, readLastRecordSelection, RECORD_VIEW_KEY, scopedEncounterKey,
  snapshotFromState, snapshotToStatePatch, summaryOf, useWorkbenchStore,
} from './useWorkbenchStore';
import type { ActiveEncounterSnapshot } from '../features/workbench/types';
import type { PendingDraft } from '../api/drafts';
import { CONFIRM_INTENT_KEY, readConfirmIntent, writeConfirmIntent } from '../lib/confirmIntent';
import { INTENT_NAVIGATION_LOCK_NAME } from '../lib/intentNavigationLock';

const state = () => useWorkbenchStore.getState();
const GLOBAL_KEY = 'tcm-next.activeEncounter.v1';
const PENDING_KEY = 'tcm-next.pendingDrafts.v1';
const CLOSED_PREFIX = 'tcm-next.recoverable-closed.v1.';
const body = { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-A', expected_version: 7,
  generation_id: 'gen-A', facts: { observed: { sweat: '无汗' }, denied: {}, unknown: {}, unobserved: [] } };
function pendingConfirm() {
  expect(writeConfirmIntent({ schema_version: 'confirm_intent.v1', command_id: 'original-confirm',
    request_body: body, scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-A' },
    phase: 'uncertain', created_at: 1, updated_at: 1 }).ok).toBe(true);
}
function snapshot(profileId: string, workflowId = `wf-${profileId}`): ActiveEncounterSnapshot {
  return { ...snapshotFromState(state()), profileId, workflowId, episodeId: `ep-${profileId}`, savedAt: 10,
    step: 2, chiefComplaint: `${profileId}的旧主诉`, profileInput: { ...state().profileInput, name: `${profileId}的画像` },
    encounterKind: 'follow_up', encounterContext: { kind: 'follow_up', profileId, workflowId,
      sourceEpisodeId: `source-${profileId}`, feedbackSessionId: `feedback-${profileId}`, stage: 'analyze' },
    confirmedFacts: {
      sweat: { factKey: 'sweat', factVal: '无汗', status: 'observed', source: 'operator_input', declared: true },
      fever: { factKey: 'fever', factVal: '无发热', status: 'denied', source: 'operator_input', declared: true },
      pulse: { factKey: 'pulse', factVal: '不确定', status: 'unknown', source: 'unknown_declared', declared: true },
      tongue: { factKey: 'tongue', factVal: '', status: 'unobserved', source: 'operator_input', declared: false },
    }, candidateFacts: [{ candidateId: 'saved-q', factKey: 'cold', factVal: '畏寒', status: 'candidate', source: 'rule_candidate' }],
    result: { inference: { prescription_name: `${profileId}旧候选` }, review: { decision: 'soft_risk', caution: '旧风险' } },
    review: { decision: 'soft_risk', caution: '旧风险' }, decision: 'soft_risk', generationId: `gen-${profileId}`,
    phase: 'idle', assemblyState: 'ready', assemblyPath: 'A_STATIC_RULE', pendingOperation: null, temporaryDrafts: [] };
}
function save(snapshot: ActiveEncounterSnapshot) {
  expect(state().strictSaveActiveEncounter(snapshot).ok).toBe(true);
}
function draft(overrides: Partial<PendingDraft> = {}): PendingDraft {
  return { schema_version: 'pending_draft.v1', draft_id: 'draft-B', profile_id: 'B', episode_id: 'ep-B',
    workflow_id: 'wf-B', status: 'awaiting_operator_confirmation', state_version: 8, saved_at: 20,
    generation_id: 'gen-B', awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    profile_snapshot: { name: 'B的后端画像', gender: 'female', age: 35 }, chief_complaint: 'B后端主诉',
    facts: { observed: { inquiry: { sweat: '无汗' } }, denied: { fever: '无发热' }, unknown: { pulse: '不确定' },
      unobserved: ['tongue'], candidate: [{ fact_key: 'cold', fact_val: '畏寒' }] },
    inference: { prescription_name: '已保存候选' }, review: {}, ...overrides };
}
const content = (s = state()) => {
  const snap = snapshotFromState(s);
  const { savedAt: _savedAt, navigationEpoch: _epoch, ...fields } = snap;
  return fields;
};
beforeEach(() => {
  vi.restoreAllMocks(); localStorage.clear();
  useWorkbenchStore.setState({ ...useWorkbenchStore.getInitialState(), recordSelection: null, recordSelectionNotice: null,
    profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-A', navigationEpoch: 0, encounterEpoch: 0,
    encounterContext: { kind: 'first_visit', workflowId: 'wf-A' }, chiefComplaint: 'A未保存现场' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('§11 档案引用与纯查看', () => {
  it('有效未决确认仍允许A/B/A查看，原scope、事实、结果、命令body和raw完全不变', async () => {
    useWorkbenchStore.setState(snapshotToStatePatch(snapshot('A'))); pendingConfirm();
    const raw = localStorage.getItem(CONFIRM_INTENT_KEY); const before = content(); const scope = captureAsyncScope();
    const request = vi.spyOn(state(), 'requestEncounter'); const restore = vi.spyOn(state(), 'restoreDraft');
    const strictSave = vi.spyOn(state(), 'strictSaveActiveEncounter'); const pendingSave = vi.spyOn(state(), 'strictSavePendingDrafts');
    const network = vi.fn(); const sse = vi.fn(); vi.stubGlobal('fetch', network); vi.stubGlobal('EventSource', sse);
    const ids: number[] = [];
    for (const profileId of ['A', 'B', 'A']) {
      state().openProfileRecord(profileId, { name: `${profileId}画像` });
      ids.push(state().recordSelection!.selectionId); await listProfileEncounterRecords(profileId);
      expect(state().recordSelection?.profileId).toBe(profileId); expect(content()).toEqual(before);
      expect(captureAsyncScope()).toEqual(scope); expect(localStorage.getItem(CONFIRM_INTENT_KEY)).toBe(raw);
      expect(readConfirmIntent().view?.request_body).toEqual(body);
    }
    expect(ids[1]).toBeGreaterThan(ids[0]); expect(ids[2]).toBeGreaterThan(ids[1]);
    for (const spy of [request, restore, strictSave, pendingSave, network, sse]) expect(spy).not.toHaveBeenCalled();
  });
  it('旧快照完整读回主诉、步骤、四诊五态、補问和结果，B查看不跨到A', async () => {
    const b = snapshot('B'); save(b); save(snapshot('A'));
    const writes = vi.spyOn(Storage.prototype, 'setItem'); const before = content();
    const result = await listProfileEncounterRecords('B');
    expect(result.records).toHaveLength(1); expect(result.records[0].snapshot).toEqual(b);
    expect(result.records[0].snapshot.confirmedFacts.sweat.status).toBe('observed');
    expect(result.records[0].snapshot.candidateFacts[0].status).toBe('candidate');
    expect(content()).toEqual(before); expect(writes).not.toHaveBeenCalled();
  });
  it.each(['corrupt', 'unavailable'])('精确scoped为%s时不退全局/草稿架且保持原始记录', async mode => {
    const b = snapshot('B'); save(b);
    localStorage.setItem(PENDING_KEY, JSON.stringify([{ ...summaryOf(b), snapshot: b }]));
    if (mode === 'corrupt') localStorage.setItem(scopedEncounterKey('wf-B'), '{');
    else {
      const get = Storage.prototype.getItem;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
        if (key === scopedEncounterKey('wf-B')) throw new Error('read denied'); return get.call(this, key);
      });
    }
    const writes = vi.spyOn(Storage.prototype, 'setItem'); const before = content();
    const result = await listProfileEncounterRecords('B');
    expect(result.records).toEqual([]); expect(result.warning).toMatch(/不可核验|无法读取/);
    expect(content()).toEqual(before); expect(writes).not.toHaveBeenCalled();
  });
  it('刷新读取只重建引用、不序列化画像正文，关闭查看不改变活动现场', () => {
    const before = content(); state().openProfileRecord('B', { name: '不得落入引用的正文', allergies: ['正文过敏'] },
      { workflowId: 'wf-B', episodeId: 'ep-B', tab: 'history' });
    expect(JSON.parse(localStorage.getItem(RECORD_VIEW_KEY)!)).toEqual({ version: 1, profileId: 'B', workflowId: 'wf-B', episodeId: 'ep-B', tab: 'history' });
    const writes = vi.spyOn(Storage.prototype, 'setItem'); const restored = readLastRecordSelection();
    expect(restored).toMatchObject({ profileId: 'B', profileInput: {}, workflowId: 'wf-B', episodeId: 'ep-B', tab: 'history' });
    expect(writes).not.toHaveBeenCalled(); expect(content()).toEqual(before);
    state().closeProfileRecord(); expect(state().recordSelection).toBeNull(); expect(content()).toEqual(before);
    expect(localStorage.getItem(RECORD_VIEW_KEY)).toBeNull();
  });
  it('引用写失败仍可查看并明确提示、不写业务现场', () => {
    const before = content(); vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    state().openProfileRecord('B', { name: 'B画像' });
    expect(state().recordSelection?.profileId).toBe('B'); expect(state().recordSelectionNotice).toMatch(/未能记住/);
    expect(content()).toEqual(before); expect(localStorage.getItem(GLOBAL_KEY)).toBeNull();
  });
});

describe('§11 明确继续原本机现场', () => {
  it('A/B/A继续保全当前，再恢复原wf、步骤、事实、结果和连续分析context', async () => {
    const b = snapshot('B'); save(b); useWorkbenchStore.setState(snapshotToStatePatch(snapshot('A')));
    const originalA = content(); const locks = vi.spyOn(navigator.locks, 'request');
    state().openProfileRecord('B');
    expect(await continueLocalEncounter('wf-B', 'B')).toEqual({ status: 'opened', reason: 'none', workflowId: 'wf-B' });
    expect(state().workflowId).toBe('wf-B'); expect(state().step).toBe(2);
    expect(state().confirmedFacts).toEqual(b.confirmedFacts);
    expect(state().result).toEqual(b.result); expect(state().encounterContext).toEqual(b.encounterContext);
    expect(readExactScopedEncounter('wf-A')).toMatchObject({ status: 'ok', snapshot: { chiefComplaint: 'A的旧主诉' } });
    const epoch = state().navigationEpoch; state().openProfileRecord('A');
    expect(await continueLocalEncounter('wf-A', 'A')).toEqual({ status: 'opened', reason: 'none', workflowId: 'wf-A' });
    expect(content()).toEqual(originalA); expect(state().navigationEpoch).toBeGreaterThan(epoch);
    expect(locks).toHaveBeenCalledWith(INTENT_NAVIGATION_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, expect.any(Function));
  });
  it('严格保存配额失败阻断目标提交、继续显示B并保留A输入', async () => {
    save(snapshot('B')); state().openProfileRecord('B'); const before = content();
    const targetRaw = localStorage.getItem(scopedEncounterKey('wf-B'));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    expect(await continueLocalEncounter('wf-B', 'B')).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect(content()).toEqual(before); expect(state().recordSelection?.profileId).toBe('B');
    expect(state().recordSelectionNotice).toMatch(/可靠保存/); expect(localStorage.getItem(scopedEncounterKey('wf-B'))).toBe(targetRaw);
  });
  it.each(['changed', 'closed', 'selection_changed'])('目标在保全过程中%s拒绝，不丢当前现场', async mode => {
    const b = snapshot('B'); save(b); state().openProfileRecord('B'); const before = content();
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, raw: string) {
      set.call(this, key, raw);
      if (key === scopedEncounterKey('wf-A')) {
        if (mode === 'changed') set.call(this, scopedEncounterKey('wf-B'), JSON.stringify({ ...b, chiefComplaint: '外部漂移' }));
        if (mode === 'closed') set.call(this, CLOSED_PREFIX + 'wf-B', JSON.stringify({ version: 1, workflowId: 'wf-B', closed: true }));
        if (mode === 'selection_changed') state().openProfileRecord('A');
      }
    });
    expect((await continueLocalEncounter('wf-B', 'B')).status).toBe('blocked'); expect(content()).toEqual(before);
  });
  it('有效未决确认阻断继续但不阻断查看、原确认body/raw不变且提示待核验', async () => {
    save(snapshot('B')); pendingConfirm(); state().openProfileRecord('B'); const raw = localStorage.getItem(CONFIRM_INTENT_KEY);
    const before = content(); const writes = vi.spyOn(Storage.prototype, 'setItem');
    expect(await continueLocalEncounter('wf-B', 'B')).toEqual({ status: 'blocked', reason: 'scope_unavailable' });
    expect(state().recordSelection?.profileId).toBe('B'); expect(state().recordSelectionNotice).toMatch(/待核验/);
    expect(content()).toEqual(before); expect(localStorage.getItem(CONFIRM_INTENT_KEY)).toBe(raw); expect(writes).not.toHaveBeenCalled();
  });
  it('关闭墓碑记录仍可只读查看但不可继续', async () => {
    save(snapshot('B')); localStorage.setItem(CLOSED_PREFIX + 'wf-B', JSON.stringify({ version: 1, workflowId: 'wf-B', closed: true }));
    expect((await listProfileEncounterRecords('B')).records[0]).toMatchObject({ workflowId: 'wf-B', closed: true });
    state().openProfileRecord('B'); const before = content();
    expect((await continueLocalEncounter('wf-B', 'B')).status).toBe('blocked'); expect(content()).toEqual(before);
    expect(state().recordSelectionNotice).toMatch(/关闭/);
  });
});

describe('§11 记录选择直接载入工作台', () => {
  it('正控：选择引用匹配时直接安装原工作面，不走分析导航或恢复水合', () => {
    const b = snapshot('B');
    state().openProfileRecord('B', { name: 'B列表画像' }, { workflowId: 'wf-B', episodeId: 'ep-B' });
    const selection = state().recordSelection!;
    const beforeEpoch = state().navigationEpoch;
    expect(applyRecordSelectionSnapshot(b, selection)).toBe(true);
    const loaded = state();
    expect(loaded.profileId).toBe('B');
    expect(loaded.workflowId).toBe('wf-B');
    expect(loaded.episodeId).toBe('ep-B');
    expect(loaded.step).toBe(2);
    expect(loaded.chiefComplaint).toBe('B的旧主诉');
    expect(loaded.profileInput.name).toBe('B的画像');
    expect(loaded.confirmedFacts.sweat.status).toBe('observed');
    expect(loaded.candidateFacts[0].status).toBe('candidate');
    expect(loaded.result).toEqual(b.result);
    expect(loaded.review).toEqual(b.review);
    expect(loaded.decision).toBe('soft_risk');
    expect(loaded.confirmMeta).toEqual(b.confirmMeta);
    expect(loaded.recordSelection).toBe(selection);
    expect(loaded.draftRestoreRequested).toBe(false);
    expect(loaded.navigationEpoch).toBe(beforeEpoch + 1);
  });

  it('反例：A→B→A 迟到快照与外部 scope 均不得覆盖当前对象', () => {
    const b = snapshot('B');
    state().openProfileRecord('B', { name: 'B列表画像' }, { workflowId: 'wf-B', episodeId: 'ep-B' });
    const bSelection = state().recordSelection!;
    state().openProfileRecord('A', { name: 'A列表画像' }, { workflowId: 'wf-A', episodeId: 'ep-A' });
    const aSelection = state().recordSelection!;
    const before = content();
    expect(applyRecordSelectionSnapshot(b, bSelection)).toBe(false);
    expect(content()).toEqual(before);
    expect(state().recordSelection).toBe(aSelection);
    expect(applyRecordSelectionSnapshot({ ...b, profileId: 'A' }, aSelection)).toBe(false);
    expect(content()).toEqual(before);
  });
});

describe('§11 后端五态投影与原scope对账', () => {
  it('observed/denied/unknown/unobserved/candidate显式映射，observed无汗不被文字否定', () => {
    const before = content(); const out = backendDraftToSnapshot(draft());
    expect(out.step).toBe(3); expect(out.workflowId).toBe('wf-B'); expect(out.decision).toBeNull();
    expect(out.confirmedFacts).toMatchObject({
      'inquiry.sweat': { factVal: '无汗', status: 'observed', declared: true }, fever: { status: 'denied', declared: true },
      pulse: { status: 'unknown', declared: true }, tongue: { status: 'unobserved', declared: false },
    });
    expect(out.candidateFacts).toMatchObject([{ factKey: 'cold', status: 'candidate' }]);
    expect(out.confirmedFacts).not.toHaveProperty('cold'); expect(content()).toEqual(before);
  });
  it.each(['workflow_id', 'profile_id', 'episode_id'] as const)('%s外scope不允许applyBackendDraft覆盖活动内容', key => {
    const good = draft({ workflow_id: 'wf-A', profile_id: 'A', episode_id: 'ep-A' });
    const before = content(); state().applyBackendDraft({ ...good, [key]: 'foreign' });
    expect(content()).toEqual(before); expect(state().draftVerification?.code).toBe('draft_scope_mismatch');
  });
  it('同gen完整本地step/装配/事实/三色review不被后端缺字段清空', () => {
    const b = snapshot('B'); const fullReview = { decision: 'soft_risk', caution: '完整风险', adversarial_opinion: '完整反证', conclusion: '原结论' };
    useWorkbenchStore.setState({ ...snapshotToStatePatch(b), review: fullReview as never });
    const before = state(); state().applyBackendDraft(draft({ chief_complaint: undefined, profile_snapshot: undefined,
      facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] }, review: { caution: null, conclusion: '' }, inference: {} }));
    expect(state().step).toBe(2); expect(state().assemblyState).toBe(before.assemblyState);
    expect(state().assemblyPath).toBe(before.assemblyPath);
    expect(state().confirmedFacts).toEqual(before.confirmedFacts); expect(state().candidateFacts).toEqual(before.candidateFacts);
    expect(state().review).toEqual(fullReview); expect(state().result?.review).toEqual(fullReview);
    expect(state().chiefComplaint).toBe(b.chiefComplaint); expect(state().decision).toBe('soft_risk');
    expect(state().backendDraft).toMatchObject({ draftId: 'draft-B', stateVersion: 8 });
  });
  it('backend-only进入step3并保留未知decision，禁止默认pass', () => {
    useWorkbenchStore.setState({ profileId: 'B', episodeId: 'ep-B', workflowId: 'wf-B', result: null, generationId: null });
    state().applyBackendDraft(draft()); expect(state().step).toBe(3); expect(state().decision).toBeNull();
    expect(state().result?.inference).toMatchObject({ prescription_name: '已保存候选' });
    expect(state().confirmedFacts.pulse.status).toBe('unknown'); expect(state().candidateFacts[0].status).toBe('candidate');
  });
});
