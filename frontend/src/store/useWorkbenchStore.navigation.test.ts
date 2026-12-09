// P1 分层测试（合同 C1.2 §7，T04/T05/T08）：统一导航事务、严格保存、异步所有权、快照 v4 迁移。
// 纯逻辑 / jsdom localStorage 层；不冒充真实浏览器或真实服务证据。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_ENCOUNTER_SCHEMA_VERSION,
  applyAsyncResult,
  captureAsyncScope,
  isCurrentScope,
  isCurrentNavScope,
  migrateSnapshot,
  readActiveEncounter,
  readExactScopedEncounter,
  readPendingDraftRecords,
  scopedEncounterKey,
  snapshotFromState,
  snapshotToStatePatch,
  snapshotHasContent,
  useWorkbenchStore,
} from './useWorkbenchStore';
import type { ActiveEncounterSnapshot } from '../features/workbench/types';
import { CONFIRM_INTENT_KEY, writeConfirmIntent } from '../lib/confirmIntent';
import { closeEncounterSafely, clearLocalEncounterDraftsSafely } from './useWorkbenchStore';

// P5 R5: local persistence is the admission source, not the component's old busy ref.
describe('持久未决确认阻断破坏性导航', () => {
  it.each(['navigate', 'discard', 'drop', 'clear', 'abandon'])('%s在持久未决时零切换零清理', async action => {
    useWorkbenchStore.setState({ episodeId: 'ep-A', chiefComplaint: '原现场受保护' });
    const snapshot = snapshotFromState(store());
    expect(store().strictSaveActiveEncounter(snapshot).ok).toBe(true);
    expect(writeConfirmIntent({ schema_version: 'confirm_intent.v1', command_id: 'confirm-original',
      request_body: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-a' },
      scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-a' }, phase: 'uncertain', created_at: 1, updated_at: 1 }).ok).toBe(true);
    const raw = localStorage.getItem(CONFIRM_INTENT_KEY);
    const saved = localStorage.getItem(scopedEncounterKey('wf-a'));
    if (action === 'navigate') expect((await store().requestEncounter({ kind: 'new_encounter', profileId: 'A' })).status).toBe('blocked');
    else if (action === 'clear') expect(await clearLocalEncounterDraftsSafely()).toBe(false);
    else if (action === 'abandon') {
      useWorkbenchStore.setState({ encounterNavError: { reason: 'save_failed', since: 1, targetKind: 'new_encounter' } });
      expect((await store().abandonAndSwitch({ kind: 'new_encounter', profileId: 'A' }, { confirmed: true })).status).toBe('blocked');
    } else expect(await closeEncounterSafely(action === 'drop' ? 'drop' : 'discard')).toBe(false);
    expect(store().workflowId).toBe('wf-a');
    expect(store().chiefComplaint).toBe('原现场受保护');
    expect(localStorage.getItem(CONFIRM_INTENT_KEY)).toBe(raw);
    expect(localStorage.getItem(scopedEncounterKey('wf-a'))).toBe(saved);
  });
});

const store = () => useWorkbenchStore.getState();
const GLOBAL_KEY = 'tcm-next.activeEncounter.v1';
const PENDING_KEY = 'tcm-next.pendingDrafts.v1';

function pureState() {
  useWorkbenchStore.setState({
    workflowId: 'wf-a',
    profileId: 'A',
    episodeId: null,
    navigationEpoch: 0,
    encounterEpoch: 0,
    encounterNavBusy: false,
    encounterNavError: null,
    lastNavTarget: null,
    pendingOperation: null,
    temporaryDrafts: [],
    draftVerification: null,
    step: 1,
    phase: 'idle',
    result: null,
    chiefComplaint: '',
    anchor: null,
    confirmedFacts: {},
    candidateFacts: [],
    encounterContext: { kind: 'first_visit', workflowId: 'wf-a' },
    profileInput: {
      name: '', gender: 'unknown', age: '', phone: '',
      chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected',
    },
  });
}

beforeEach(() => {
  localStorage.clear();
  pureState();
  vi.restoreAllMocks();
});

describe('精确 scoped 读取', () => {
  it('只接受 workflow 匹配的 scoped 快照，不回退全局', () => {
    const snap = snapshotFromState(store());
    expect(store().strictSaveActiveEncounter(snap).ok).toBe(true);
    expect(readExactScopedEncounter(snap.workflowId)).toMatchObject({ status: 'ok', snapshot: { workflowId: snap.workflowId } });
    expect(readExactScopedEncounter('missing')).toEqual({ status: 'missing' });
    localStorage.setItem(scopedEncounterKey('wrong'), JSON.stringify(snap));
    expect(readExactScopedEncounter('wrong')).toEqual({ status: 'corrupt' });
    localStorage.setItem(scopedEncounterKey('bad'), '{');
    expect(readExactScopedEncounter('bad')).toEqual({ status: 'corrupt' });
  });
  it('读取被拒绝不得冒充不存在', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(readExactScopedEncounter('a')).toEqual({ status: 'unavailable' });
  });
});

describe('P1 严格保存与导航事务（T04/T05）', () => {
  it('正控：现场为空时切换不写盘，单次提交目标身份并递增导航代次', async () => {
    const r = await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    expect(r.status).toBe('opened');
    expect(store().profileId).toBe('B');
    expect(store().navigationEpoch).toBe(1);
    expect(store().encounterNavBusy).toBe(false);
    expect(store().encounterNavError).toBeNull();
    expect(localStorage.getItem(GLOBAL_KEY)).toBeNull();
  });

  it('反例：QuotaExceededError 不得切换、不得丢失现场、必须设置失败原因与重试目标', async () => {
    useWorkbenchStore.setState({ chiefComplaint: '未保存主诉' });
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const r = await store().requestEncounter({ kind: 'follow_up', profileId: 'B', sourceEpisodeId: 'ep-B' });
    expect(spy).toHaveBeenCalled();
    expect(r.status).toBe('blocked');
    expect(r.reason).toBe('save_failed');
    expect(store().profileId).toBe('A');
    expect(store().chiefComplaint).toBe('未保存主诉');
    expect(store().navigationEpoch).toBe(0);
    expect(store().encounterNavBusy).toBe(false);
    expect(store().encounterNavError?.reason).toBe('save_failed');
    expect(store().lastNavTarget?.kind).toBe('follow_up');
  });

  it('反例：回读不符（readback_mismatch）同样阻断，不吞成成功', async () => {
    useWorkbenchStore.setState({ chiefComplaint: '未保存主诉' });
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => {
      if (typeof key === 'string' && key.startsWith(GLOBAL_KEY)) return '{"tampered":true}';
      return null;
    });
    const r = await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    expect(getItem).toHaveBeenCalled();
    expect(r.status).toBe('blocked');
    expect(store().encounterNavError?.reason).toBe('save_readback_mismatch');
    expect(store().profileId).toBe('A');
  });

  it('正控：严格保存成功写入两键同一份完整 JSON 且可回读', async () => {
    const snap = snapshotFromState(store());
    snap.chiefComplaint = '咳嗽三日';
    const out = store().strictSaveActiveEncounter(snap);
    expect(out.ok).toBe(true);
    expect(localStorage.getItem(GLOBAL_KEY)).toBe(localStorage.getItem(scopedEncounterKey(snap.workflowId)));
    expect(readActiveEncounter(snap.workflowId)?.chiefComplaint).toBe('咳嗽三日');
  });

  it('T04：同档案 new_encounter 不得返回 unchanged，且必生成新 workflowId', async () => {
    const before = store().workflowId;
    const r = await store().requestEncounter({ kind: 'new_encounter', profileId: 'A' });
    expect(r.status).toBe('opened');
    expect(store().workflowId).not.toBe(before);
  });

  it('T04：同档案 first_visit 与 select_profile 命中 unchanged', async () => {
    expect((await store().requestEncounter({ kind: 'first_visit', profileId: 'A' })).status).toBe('unchanged');
    expect((await store().requestEncounter({ kind: 'select_profile', profileId: 'A' })).status).toBe('unchanged');
  });

  it.each(['follow_up', 'start_follow_up'] as const)('P5：%s 同来源每次安全保存并创建新事务', async (kind) => {
    const target = { kind, profileId: 'A', sourceEpisodeId: 'ep-1' } as const;
    expect((await store().requestEncounter(target)).status).toBe('opened');
    useWorkbenchStore.setState({ chiefComplaint: '原现场主诉' });
    const workflow = store().workflowId;
    const epoch = store().navigationEpoch;
    expect((await store().requestEncounter(target)).status).toBe('opened');
    expect(store().workflowId).not.toBe(workflow);
    expect(store().navigationEpoch).toBeGreaterThan(epoch);
    expect(store().profileId).toBe('A');
    expect(store().encounterContext).toMatchObject({ kind: 'follow_up', profileId: 'A', sourceEpisodeId: 'ep-1' });
    expect(readActiveEncounter(workflow)?.chiefComplaint).toBe('原现场主诉');
  });

  it.each(['follow_up', 'start_follow_up'] as const)('P5：%s busy 时不切换同来源现场', async (kind) => {
    useWorkbenchStore.setState({ encounterNavBusy: true });
    const workflow = store().workflowId;
    const epoch = store().navigationEpoch;
    expect(await store().requestEncounter({ kind, profileId: 'A', sourceEpisodeId: 'ep-1' })).toEqual({ status: 'blocked', reason: 'busy' });
    expect(store().workflowId).toBe(workflow);
    expect(store().navigationEpoch).toBe(epoch);
    expect(store().profileId).toBe('A');
  });

  it('前置门禁：busy / running 均不写现场身份；start_follow_up 已按 P5 归一到同一严格保存事务', async () => {
    useWorkbenchStore.setState({ phase: 'running' });
    expect(await store().requestEncounter({ kind: 'select_profile', profileId: 'B' })).toEqual({ status: 'blocked', reason: 'busy' });
    useWorkbenchStore.setState({ phase: 'idle', encounterNavBusy: true });
    expect(await store().requestEncounter({ kind: 'select_profile', profileId: 'B' })).toEqual({ status: 'blocked', reason: 'busy' });
    useWorkbenchStore.setState({ encounterNavBusy: false });
    // P5：`start_follow_up` 与旧 `follow_up` 归一，不再前置阻断；仍须走严格保存、
    // 递增 navigationEpoch 并单次提交同一连续分析上下文（原占位断言随功能准入升级）。
    const epochBefore = store().navigationEpoch;
    const r = await store().requestEncounter({ kind: 'start_follow_up', profileId: 'B', sourceEpisodeId: null });
    expect(r.status).toBe('opened');
    expect(store().profileId).toBe('B');
    // navigationEpoch 由模块级单调序列播种，跨用例累积，只能断言相对递增。
    expect(store().navigationEpoch).toBeGreaterThan(epochBefore);
    const ctx = store().encounterContext;
    expect(ctx.kind).toBe('follow_up');
    expect(ctx.kind === 'follow_up' && ctx.sourceEpisodeId).toBeNull();
  });

  it('P5：start_follow_up 严格保存失败时 blocked/save_failed 且现场身份不变', async () => {
    useWorkbenchStore.setState({ chiefComplaint: '未保存主诉' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const r = await store().requestEncounter({ kind: 'start_follow_up', profileId: 'B', sourceEpisodeId: 'ep-B' });
    expect(r).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect(store().profileId).toBe('A');
    expect(store().chiefComplaint).toBe('未保存主诉');
    expect(store().lastNavTarget?.kind).toBe('start_follow_up');
  });

  it('T08-4：resume_draft 已准入——保存成功时 opened 并回填唯一 workflowId', async () => {
    const r = await store().requestEncounter({
      kind: 'resume_draft',
      workflowId: 'wf-ignored',
      profileId: 'B',
      episodeId: 'ep-b',
      draftId: 'draft-b',
      stateVersion: 3,
      generationId: 'gen-b',
    });
    expect(r.status).toBe('opened');
    expect(r.reason).toBe('none');
    expect(typeof r.workflowId).toBe('string');
    // 顶层 workflowId、encounterContext.workflowId 与返回值三者同源
    expect(store().workflowId).toBe(r.workflowId);
    expect(store().encounterContext.workflowId).toBe(r.workflowId);
    expect(store().profileId).toBe('B');
    expect(store().episodeId).toBe('ep-b');
    expect(store().draftVerification).toBeNull();
  });

  it('T08-4 反例：resume_draft 严格保存失败时 blocked/save_failed 且身份四值不变', async () => {
    useWorkbenchStore.setState({
      profileId: 'A',
      episodeId: 'ep-a',
      chiefComplaint: '睡眠困扰',
      profileInput: { ...store().profileInput, age: 40 },
    });
    const before = {
      profileId: store().profileId,
      episodeId: store().episodeId,
      workflowId: store().workflowId,
      navigationEpoch: store().navigationEpoch,
    };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const r = await store().requestEncounter({
      kind: 'resume_draft',
      workflowId: 'wf-x',
      profileId: 'B',
      episodeId: 'ep-b',
      draftId: 'draft-b',
      stateVersion: 1,
      generationId: null,
    });
    expect(r).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect({
      profileId: store().profileId,
      episodeId: store().episodeId,
      workflowId: store().workflowId,
      navigationEpoch: store().navigationEpoch,
    }).toEqual(before);
  });

  it('仅联系方式不写入分析草稿', () => {
    useWorkbenchStore.setState({ profileInput: { ...store().profileInput, phone: '000123' } });
    const snapshot = snapshotFromState(store());
    expect(snapshot.profileInput.phone).toBe('');
    expect(snapshotHasContent(snapshot)).toBe(false);
  });

  // T05：合同要求的六个单字段 + 待续操作引用，逐项证明「非空现场必须严格保存」。
  const singleFieldCases: Array<[string, () => void]> = [
    ['年龄', () => useWorkbenchStore.setState({ profileInput: { ...store().profileInput, age: 40 } })],
    ['慢性病史', () => useWorkbenchStore.setState({ profileInput: { ...store().profileInput, chronicDiseases: ['高血压'] } })],
    ['过敏史', () => useWorkbenchStore.setState({ profileInput: { ...store().profileInput, allergies: ['青霉素'] } })],
    ['手术史(has)', () => useWorkbenchStore.setState({ profileInput: { ...store().profileInput, surgeryHistory: 'has' } })],
    ['手术详情', () => useWorkbenchStore.setState({ profileInput: { ...store().profileInput, surgeryDetail: '阑尾切除' } })],
    ['待续操作引用', () => useWorkbenchStore.setState({ pendingOperation: { kind: 'profile_create', commandId: 'cmd-1', workflowId: 'wf-a', createdAt: 1 } })],
  ];
  it.each(singleFieldCases)('T05：仅填写%s也必须触发严格保存，写入失败即阻断切换', async (_label, setField) => {
    // Metadata-only preservation applies to new independent profiles, not inherited identities.
    useWorkbenchStore.setState({ profileId: null });
    setField();
    expect(snapshotHasContent(snapshotFromState(store()))).toBe(true);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const r = await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    expect(spy).toHaveBeenCalled();
    expect(r).toEqual({ status: 'blocked', reason: 'save_failed' });
    expect(store().profileId).toBeNull();
  });

  it('T05 语义反例：手术史「未采」不得被判为有手术史', () => {
    useWorkbenchStore.setState({ profileInput: { ...store().profileInput, surgeryHistory: 'uncollected' } });
    expect(snapshotHasContent(snapshotFromState(store()))).toBe(false);
  });

  it.each(['running', 'busy'])('abandonAndSwitch：%s 时不得先清现场', async mode => {
    useWorkbenchStore.setState({ chiefComplaint: '必须保留', phase: mode === 'running' ? 'running' : 'idle', encounterNavBusy: mode === 'busy', encounterNavError: { reason: 'save_failed', since: 1, targetKind: 'new_encounter' } });
    const before = store();
    const result = await store().abandonAndSwitch({ kind: 'new_encounter', profileId: null }, { confirmed: true });
    expect(result).toEqual({ status: 'blocked', reason: 'busy' });
    expect(store().workflowId).toBe(before.workflowId);
    expect(store().chiefComplaint).toBe('必须保留');
    expect(store().encounterNavError).toEqual(before.encounterNavError);
  });

  it('abandonAndSwitch：未确认返回 cancelled 且零副作用；确认后显式放弃并重走导航', async () => {
    useWorkbenchStore.setState({ chiefComplaint: '未保存主诉' });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    const target = { kind: 'select_profile' as const, profileId: 'B' };
    expect((await store().requestEncounter(target)).status).toBe('blocked');
    expect(await store().abandonAndSwitch(target, { confirmed: false })).toEqual({ status: 'cancelled', reason: 'none' });
    expect(store().chiefComplaint).toBe('未保存主诉');
    vi.restoreAllMocks();
    const r = await store().abandonAndSwitch(target, { confirmed: true });
    expect(r.status).toBe('opened');
    expect(store().profileId).toBe('B');
    expect(store().chiefComplaint).toBe('');
  });

  it('awaiting 且已有结果时走草稿架严格保存，失败同样阻断', async () => {
    useWorkbenchStore.setState({ phase: 'awaiting', result: { inference: { prescription_name: '示例方' } } as never });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
    const r = await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    expect(r.status).toBe('blocked');
    expect(store().profileId).toBe('A');
    expect(localStorage.getItem(PENDING_KEY)).toBeNull();
  });
});

describe('P1 异步作用域守卫（T04/T08）', () => {
  it('C1.4：两类守卫分工——短回填严格全字段，长连接只比身份与导航代次', () => {
    const scope = captureAsyncScope();
    useWorkbenchStore.setState({ encounterEpoch: 5, generationId: 'gen-x', episodeId: 'ep-x' });
    expect(isCurrentScope(scope)).toBe(false);   // 一次性回填必须丢弃
    expect(isCurrentNavScope(scope)).toBe(true); // 同一分析内换代不得误杀 SSE
    useWorkbenchStore.setState({ navigationEpoch: 1 });
    expect(isCurrentNavScope(scope)).toBe(false);
  });

  it('C1.4：requireGeneration 只对显式开启的候选同源事件生效', () => {
    useWorkbenchStore.setState({ generationId: 'gen-1' });
    const scope = captureAsyncScope();
    useWorkbenchStore.setState({ generationId: 'gen-2' });
    expect(isCurrentNavScope(scope)).toBe(true);
    expect(isCurrentNavScope(scope, { requireGeneration: true })).toBe(false);
  });

  it('正控：同一作用域的迟到结果可以应用', () => {
    const scope = captureAsyncScope();
    expect(isCurrentScope(scope)).toBe(true);
    expect(applyAsyncResult(scope, () => 42)).toEqual({ applied: true, value: 42 });
  });

  it('A→B：导航代次变化后 A 的迟到结果整体丢弃', async () => {
    const scopeA = captureAsyncScope();
    await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    expect(isCurrentScope(scopeA)).toBe(false);
    expect(applyAsyncResult(scopeA, () => { throw new Error('不得执行'); })).toEqual({ applied: false });
  });

  it('A→B→A：第二个 A 也不能接受第一个 A 的迟到结果（epoch 严格单调）', async () => {
    const scopeA1 = captureAsyncScope();
    await store().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    await store().requestEncounter({ kind: 'select_profile', profileId: 'A' });
    expect(store().profileId).toBe('A');
    expect(isCurrentScope(scopeA1)).toBe(false);
    expect(applyAsyncResult(scopeA1, () => 1)).toEqual({ applied: false });
  });

  it('requireGeneration 默认 false；显式 true 且候选代次变化才丢弃', () => {
    const scope = captureAsyncScope();
    useWorkbenchStore.setState({ generationId: 'gen-2' });
    expect(isCurrentScope(scope)).toBe(true);
    expect(isCurrentScope(scope, { requireGeneration: true })).toBe(true); // 捕获时为 null，不比较
    const scope2 = captureAsyncScope();
    useWorkbenchStore.setState({ generationId: 'gen-3' });
    expect(isCurrentScope(scope2, { requireGeneration: true })).toBe(false);
  });

  it('encounterEpoch 单独变化也构成丢弃条件', () => {
    const scope = captureAsyncScope();
    useWorkbenchStore.setState({ encounterEpoch: scope.encounterEpoch + 1 });
    expect(isCurrentScope(scope)).toBe(false);
  });
});

describe('P1 快照 v4 迁移与草稿架兼容（T08）', () => {
  it('§3.3：临时草稿按 scope 隔离——跨 scope 条目保留但不自动应用，同 scope 才恢复', () => {
    const foreign = {
      draftId: 'd-B', timestamp: 1,
      profileInput: { ...store().profileInput, name: 'B 的录入' },
      anchor: null, chiefComplaint: 'B 主诉', step: 1 as const, confirmedFacts: {},
      profileId: 'B', episodeId: null, workflowId: 'wf-B',
    };
    useWorkbenchStore.setState({ temporaryDrafts: [foreign], chiefComplaint: 'A 当前主诉' });
    store().restoreDraft('d-B');
    expect(store().chiefComplaint).toBe('A 当前主诉');
    expect(store().temporaryDrafts).toHaveLength(1);

    const sameScope = {
      ...foreign, draftId: 'd-A', profileId: 'A', workflowId: 'wf-a',
      profileInput: { ...foreign.profileInput, name: 'A 的录入' },
    };
    useWorkbenchStore.setState({ temporaryDrafts: [sameScope, foreign] });
    store().restoreDraft('d-A');
    expect(store().profileInput.name).toBe('A 的录入');
    expect(store().temporaryDrafts.map((d) => d.draftId)).toEqual(['d-B']);
  });

  it('§3.3：freezeCurrentDraft 写入「冻结后工作面」scope，正常召回不被误伤', () => {
    useWorkbenchStore.setState({ profileInput: { ...store().profileInput, name: '待冻结' } });
    store().freezeCurrentDraft();
    const frozen = store().temporaryDrafts[0];
    expect(frozen).toMatchObject({ profileId: null, episodeId: null, workflowId: 'wf-a' });
    // freeze 后现场即为纯净态，紧随其后的召回必须成功（不得被自己的 scope 判据挡住）
    store().restoreDraft(frozen.draftId);
    expect(store().profileInput.name).toBe('待冻结');
    expect(store().temporaryDrafts).toHaveLength(0);
  });

  it('§3.3：已选人时旧无 scope 草稿不得灌入', () => {
    const legacy = {
      draftId: 'd-legacy', timestamp: 1,
      profileInput: { ...store().profileInput, name: '旧草稿' },
      anchor: null, chiefComplaint: '旧主诉', step: 1 as const, confirmedFacts: {},
    };
    useWorkbenchStore.setState({ profileId: 'B', temporaryDrafts: [legacy], chiefComplaint: 'B 当前' });
    store().restoreDraft('d-legacy');
    expect(store().chiefComplaint).toBe('B 当前');
    expect(store().temporaryDrafts).toHaveLength(1);
  });

  const base = {
    schemaVersion: 3,
    savedAt: 1,
    workflowId: 'wf-legacy',
    encounterKind: 'first_visit',
    profileId: 'A',
    episodeId: null,
    step: 1,
    profileInput: { name: '旧档案', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected' },
    anchor: null,
    chiefComplaint: '旧主诉',
    confirmedFacts: {},
    candidateFacts: [],
    result: null,
    review: null,
    decision: null,
    confirmMeta: null,
    phase: 'idle',
    awaitingState: null,
    assemblyState: 'idle',
    assemblyPath: null,
    assemblyArchetypes: [],
    currentClinicalContext: null,
    anchorRelation: null,
    generationId: null,
  };

  it('v3 快照升级到 v4 并补齐新字段，可作恢复读取', () => {
    const migrated = migrateSnapshot({ ...base });
    expect(migrated).not.toBeNull();
    expect(migrated?.schemaVersion).toBe(ACTIVE_ENCOUNTER_SCHEMA_VERSION);
    expect(migrated?.navigationEpoch).toBe(0);
    expect(migrated?.pendingOperation).toBeNull();
    expect(migrated?.temporaryDrafts).toEqual([]);
    expect(migrated?.encounterContext?.kind).toBe('first_visit');
  });

  it('v1 → v2 → v3 → v4 逐级升版不中途停止', () => {
    const v1 = { ...base, schemaVersion: 1, anchor: { diseaseId: 'd', groupId: 'g', plainLabel: '感冒', tcmLabel: '感冒' } };
    const migrated = migrateSnapshot(v1);
    expect(migrated?.schemaVersion).toBe(4);
    expect((migrated?.anchor as { diseaseName?: string } | null)?.diseaseName).toBe('感冒');
  });

  it('非法 shape / 未知版本 / v4 缺字段一律返回 null，不吞成空对象', () => {
    expect(migrateSnapshot(null)).toBeNull();
    expect(migrateSnapshot({ ...base, schemaVersion: 99 })).toBeNull();
    expect(migrateSnapshot({ ...base, schemaVersion: 4 })).toBeNull(); // 缺 v4 必填字段
    expect(migrateSnapshot({ ...base, schemaVersion: 4, workflowId: '', navigationEpoch: 0, pendingOperation: null, temporaryDrafts: [], encounterContext: { kind: 'first_visit', workflowId: '' } })).toBeNull();
  });

  it('旧 v3 草稿架条目仍可召回（不得变「显示了条目却点不开」）', () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify([
      { workflowId: 'wf-legacy', profileId: 'A', episodeId: null, patientName: '旧档案', chiefComplaint: '旧主诉', anchorLabel: '', prescriptionName: '', suggestedDoses: null, step: 3, updatedAt: 1, snapshot: { ...base } },
    ]));
    const records = readPendingDraftRecords();
    expect(records).toHaveLength(1);
    expect(records[0].snapshot.schemaVersion).toBe(4);
  });

  it('v4 快照的 navigationEpoch 只是诊断值，不因大于 0 被恢复拒绝', () => {
    const snap = { ...base, schemaVersion: 4, navigationEpoch: 7, pendingOperation: null, temporaryDrafts: [], encounterContext: { kind: 'first_visit', workflowId: 'wf-legacy' } } as ActiveEncounterSnapshot;
    localStorage.setItem(GLOBAL_KEY, JSON.stringify(snap));
    expect(readActiveEncounter()?.navigationEpoch).toBe(7);
  });

  it('follow_up 快照的 encounterContext.workflowId 为 null 仍能通过 v4 校验', () => {
    const snap = {
      ...base,
      schemaVersion: 4,
      encounterKind: 'follow_up',
      navigationEpoch: 1,
      pendingOperation: null,
      temporaryDrafts: [],
      encounterContext: { kind: 'follow_up', profileId: 'A', sourceEpisodeId: 'ep-1', feedbackSessionId: null, stage: 'collect', workflowId: null },
    } as ActiveEncounterSnapshot;
    expect(migrateSnapshot(snap)?.encounterContext?.kind).toBe('follow_up');
  });

  it('第四步复诊快照可跨刷新恢复：step=4 仅允许 follow_up', () => {
    const followUp = {
      ...base,
      schemaVersion: 4,
      encounterKind: 'follow_up',
      step: 4,
      navigationEpoch: 2,
      pendingOperation: null,
      temporaryDrafts: [],
      encounterContext: {
        kind: 'follow_up', profileId: 'A', sourceEpisodeId: 'ep-1',
        sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-1', stage: 'analyze', workflowId: 'wf-followup',
      },
    } as ActiveEncounterSnapshot;
    expect(migrateSnapshot(followUp)?.step).toBe(4);

    const firstVisit = {
      ...followUp,
      encounterKind: 'first_visit',
      encounterContext: { kind: 'first_visit', workflowId: 'wf-followup' },
    };
    expect(migrateSnapshot(firstVisit)).toBeNull();
  });
});

// 2A 纯状态与异步边界测试；不代表真实服务集成。
describe('轮次只读与异步作用域', () => {
  it('切换历史并返回时保留活动现场，失败后可重试', async () => {
    useWorkbenchStore.setState({ profileId: 'p-round', episodeId: 'e-round', workflowId: 'w-active', phase: 'idle', step: 2, chiefComplaint: '保留', roundIndex: 1 });
    const summary = { schema_version: 'episode_history_summary.v1' as const, profile_id: 'p-round', episode_id: 'e-round', chief_complaint: '', reference_status: 'archived' as const, truncated: false, entries: [{ round_index: 0, workflow_id: 'w-old', sealed: true, archived_state: 'ARCHIVED_READONLY' as const, recorded_at: 1, confirmation_event_id: 'c', closure_event_id: 'd', archived_with_risk: false, prescription: { status: 'unavailable' as const, reason: 'legacy_record_incomplete' as const, data: null } }] };
    expect(await store().selectRoundView(0, async () => { throw new Error(); })).toBe(false);
    expect(store().roundViewStatus).toBe('error');
    expect(await store().selectRoundView(0, async () => summary)).toBe(true);
    expect(store().viewedRoundData?.workflowId).toBe('w-old');
    store().returnToActiveRound();
    expect([store().step, store().chiefComplaint, store().viewRoundIndex]).toEqual([2, '保留', null]);
  });
  it('切回后迟到的历史结果不可覆盖', async () => {
    useWorkbenchStore.setState({ profileId: 'p-round', episodeId: 'e-round', workflowId: 'w-active' });
    let reject!: (error: Error) => void;
    const pending = store().selectRoundView(0, () => new Promise((_, r) => { reject = r; }));
    store().returnToActiveRound(); reject(new Error());
    expect(await pending).toBe(false);
    expect(store().roundViewStatus).toBe('idle');
  });
  it('轮次、输入版本或调用标识改变后拒绝迟到响应', () => {
    useWorkbenchStore.setState({ profileId: 'p-round', episodeId: 'e-round', workflowId: 'w-active', roundIndex: 1, inputRevision: 4, invocationId: 'i1', phase: 'idle' });
    const scope = captureAsyncScope();
    for (const patch of [{ roundIndex: 2 }, { inputRevision: 5 }, { invocationId: 'i2' }]) {
      useWorkbenchStore.setState(patch);
      expect(isCurrentScope(scope)).toBe(false);
      expect(isCurrentNavScope(scope)).toBe(false);
      useWorkbenchStore.setState({ roundIndex: 1, inputRevision: 4, invocationId: 'i1' });
    }
  });
  it('同一作用域的命令号重试可复用，清除后生成新号', () => {
    useWorkbenchStore.setState({ profileId: 'p-cmd', episodeId: 'e-cmd', workflowId: 'w-cmd', pendingFollowUpCommands: {} });
    const id = store().getStableFollowUpCommandId('freeze');
    useWorkbenchStore.setState({ pendingFollowUpCommands: {} });
    expect(store().getStableFollowUpCommandId('freeze')).toBe(id);
    store().clearStableFollowUpCommandId('freeze');
    expect(store().getStableFollowUpCommandId('freeze')).not.toBe(id);
  });
});

// 续办状态仅验证本地快照与状态投影。
describe('2A 续办快照', () => {
  it('快照恢复命令、审核原键及未明确认提示', async () => {
    const { snapshotToStatePatch } = await import('./useWorkbenchStore');
    useWorkbenchStore.setState({ workflowId: 'w-retry', profileId: 'p', episodeId: 'e', roundIndex: 2, pendingFollowUpCommands: { freeze: 'freeze-original' }, reviewRetryContext: { workflowId: 'w-retry', commandId: 'review-original', expectedState: 'REVIEW_1', expectedVersion: 4 }, confirmUncertain: false });
    store().setConfirmUncertain(true);
    const saved = JSON.parse(JSON.stringify(snapshotFromState(store())));
    const restored = snapshotToStatePatch(saved);
    expect(restored.roundIndex).toBe(2);
    expect(restored.pendingFollowUpCommands?.freeze).toBe('freeze-original');
    expect(restored.reviewRetryContext?.commandId).toBe('review-original');
    expect(restored.confirmUncertain).toBe(true);
    expect(restored.error).toBe('保存结果待确认');
  });
});

describe('阶段预设与首步准入', () => {
  it('画像不能单独通过准入，主诉可通过', () => {
    store().reset();
    store().setProfileInput({ age: 30 });
    expect(store().canPassGate1().pass).toBe(false);
    store().setChiefComplaint('头痛');
    expect(store().canPassGate1().pass).toBe(true);
  });
  it('自动折叠不锁定下一次首步，右栏宽度保存', () => {
    store().reset();
    expect(store().railCollapsed).toBe(false);
    const before = localStorage.getItem('tcm-next.railCollapsed');
    store().setStep(2);
    expect(store().railCollapsed).toBe(false);
    expect(localStorage.getItem('tcm-next.railCollapsed')).toBe(before);
    store().setArtifactWidth(420);
    expect(JSON.parse(localStorage.getItem('tcm-next.artifactWidth')!)).toBe(store().artifactWidth);
    store().reset();
    expect(store().railCollapsed).toBe(false);
  });
  it('复诊第四步同步已到达步骤', () => {
    store().enterFollowUpSession({ profileId: 'p', sourceEpisodeId: 'e', sourceWorkflowId: 'w', feedbackSessionId: 'f' });
    expect(store().maxReachedStep).toBeGreaterThanOrEqual(4);
  });
});


it('建议生成时间随活动快照往返，重置后清空', () => {
  store().setRecommendationGeneratedAt(1794573235);
  const snap = snapshotFromState(store());
  store().reset();
  expect(store().recommendationGeneratedAt).toBeNull();
  useWorkbenchStore.setState(snapshotToStatePatch(snap));
  expect(store().recommendationGeneratedAt).toBe(1794573235);
});
it('U2-B v2 历史投影保留完整结果、审核和冻结输入，不覆盖活动草稿', async () => {
  const { useWorkbenchStore } = await import('./useWorkbenchStore');
  const { asDecision } = await import('../types/api');
  useWorkbenchStore.setState({ profileId: 'u2-p', episodeId: 'u2-e', workflowId: 'u2-active', chiefComplaint: '活动草稿' });
  const inference = { syndrome: '历史证型', herbs: [{ name: '大枣', dose_gram: null, processing: '擘开' }], rationale: '完整推导' };
  const review = { decision: 'low_confidence' as const, opinion: '保留风险', modern_note: '完整审核' };
  const snapshot = { execution_report: { adherence: 'partial' }, collection_answers: [], fixed_facts: [], last_surface: { text: '原补问' } };
  const loaded = await useWorkbenchStore.getState().selectRoundView(1, async () => ({ schema_version: 'episode_history_summary.v2', profile_id: 'u2-p', episode_id: 'u2-e', chief_complaint: '历史', reference_status: 'archived', truncated: false, entries: [{ workflow_id: 'u2-old', round_index: 1, sealed: true, recorded_at: 1, confirmation_event_id: 'c', closure_event_id: 'x', archived_with_risk: true, prescription: { status: 'verified', reason: 'none', data: { prescription_name: '摘要', herbs: [], confirmed_doses: 1, review_band: 'amber' } }, full_inference: inference, full_review: review, follow_up_snapshot: snapshot }] }));
  expect(loaded).toBe(true);
  const state = useWorkbenchStore.getState();
  expect(state.viewedRoundData?.result?.inference).toEqual(inference);
  expect(state.viewedRoundData?.review).toEqual(review);
  expect(state.viewedRoundData?.decision).toBe(asDecision(review.decision));
  expect(state.viewedRoundData?.followUpSnapshot).toEqual(snapshot);
  expect(state.chiefComplaint).toBe('活动草稿');
  expect(state.workflowId).toBe('u2-active');
});

it('U3 同轮历史步骤切换复用就绪投影，返回清空查看步骤', async () => {
 useWorkbenchStore.setState({ viewRoundIndex: 0, viewRoundStep: 1, roundViewStatus: 'ready', viewedRoundData: { roundIndex: 0, workflowId: 'old', sealed: true, archivedState: null, result: null, review: null, decision: null } });
 const loader = vi.fn();
 expect(await useWorkbenchStore.getState().selectRoundView(0, loader, 2)).toBe(true);
 expect(loader).not.toHaveBeenCalled(); expect(useWorkbenchStore.getState().viewRoundStep).toBe(2);
 await useWorkbenchStore.getState().selectRoundView(0, 3); expect(useWorkbenchStore.getState().viewRoundStep).toBe(3);
 useWorkbenchStore.getState().returnToActiveRound(); expect(useWorkbenchStore.getState().viewRoundStep).toBeNull();
});
