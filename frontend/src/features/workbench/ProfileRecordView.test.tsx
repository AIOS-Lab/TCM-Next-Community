// 组件与接口契约层替身：不声称真实后端恢复、存储或模型集成已验证。
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProfileRecordArtifact, ProfileRecordCenter, useProfileRecordView } from './ProfileRecordView';
import type { ActiveEncounterSnapshot, RecordSelection } from './types';
import type { PendingDraft } from '../../api/drafts';

const mocks = vi.hoisted(() => ({
  local: vi.fn(), project: vi.fn(), continueLocal: vi.fn(), get: vi.fn(), inspect: vi.fn(), history: vi.fn(),
  restore: vi.fn(), command: vi.fn(), request: vi.fn(), apply: vi.fn(), close: vi.fn(), open: vi.fn(),
  apiPost: vi.fn(), state: {} as Record<string, any>, scopeCurrent: vi.fn(),
}));
vi.mock('../../lib/client', () => ({ apiGetChecked: mocks.get, apiPost: mocks.apiPost }));
vi.mock('../../lib/id', () => ({ genCommandId: mocks.command }));
vi.mock('../../api/feedback', () => ({ getEpisodeHistorySummary: mocks.history }));
vi.mock('../../api/drafts', async importOriginal => ({
  ...await importOriginal<typeof import('../../api/drafts')>(), inspectDraft: mocks.inspect, restoreDraftExplicit: mocks.restore,
}));
vi.mock('../../store/useWorkbenchStore', () => ({
  listProfileEncounterRecords: mocks.local, backendDraftToSnapshot: mocks.project, continueLocalEncounter: mocks.continueLocal,
  useWorkbenchStore: Object.assign((selector: (state: any) => unknown) => selector(mocks.state), { getState: () => mocks.state }),
  captureAsyncScope: () => ({ profileId: mocks.state.profileId, episodeId: mocks.state.episodeId, workflowId: mocks.state.workflowId,
    navigationEpoch: mocks.state.navigationEpoch, encounterEpoch: mocks.state.encounterEpoch, generationId: mocks.state.generationId }),
  isCurrentScope: mocks.scopeCurrent,
}));

const selection = (pid = 'A', sid = 1, options: Partial<RecordSelection> = {}): RecordSelection => ({
  profileId: pid, profileInput: { name: pid === 'A' ? '甲' : '乙', gender: 'unknown', age: '' }, tab: 'current', selectionId: sid, ...options,
});
function snapshot(pid = 'A', wf = `wf-${pid}`, extra: Partial<ActiveEncounterSnapshot> = {}): ActiveEncounterSnapshot {
  return {
    schemaVersion: 4, savedAt: 1_800_000_000_000, workflowId: wf, profileId: pid, episodeId: `ep-${pid}`, step: 3,
    profileInput: { name: pid === 'A' ? '甲' : '乙', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected' },
    anchor: null, chiefComplaint: `${pid}保存主诉`, confirmedFacts: {
      fever: { factKey: '发热', factVal: '有', status: 'observed', source: 'operator_input', declared: true },
      thirst: { factKey: '口渴', factVal: '无', status: 'denied', source: 'operator_input', declared: true },
      pulse: { factKey: '脉象', factVal: '不清楚', status: 'unknown', source: 'unknown_declared', declared: true },
      tongue: { factKey: '舌象', factVal: '未采', status: 'unobserved', source: 'operator_input', declared: false },
    },
    candidateFacts: [{ candidateId: 'c1', factKey: '盗汗', factVal: '可能有', status: 'candidate', source: 'rule_candidate' }],
    result: { inference: { prescription_name: '保存方甲', herbs: [{ name: '桂枝', dose_gram: 6 }], suggested_doses: 3 } },
    review: { decision: 'low_confidence', band: 'amber', issues: [{ description: '既有风险未排除' }], unchecked: [{ dimension: '舌象', reason: '未采' }] },
    decision: 'low_confidence', confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 3 }, phase: 'awaiting', awaitingState: 'AWAITING_OPERATOR_CONFIRMATION',
    assemblyState: 'ready', assemblyPath: 'A_STATIC_RULE', assemblyArchetypes: [], currentClinicalContext: { stageLabel: '原阶段', primaryFocus: '原关注',
      focusDimensions: ['寒热'], prunedDimensions: [], clinicalDirectionHint: '原装配提示' }, anchorRelation: 'consistent', generationId: 'gen-A', ...extra,
  };
}
const localRecord = (pid = 'A', extra: Partial<ActiveEncounterSnapshot> = {}, closed = false) => ({
  workflowId: `wf-${pid}`, snapshot: snapshot(pid, `wf-${pid}`, extra), source: 'local' as const, closed,
});
function present(pid = 'A', eid = `ep-${pid}`, wf = `wf-${pid}`, savedAt = 1_800_000_001) {
  const draft: PendingDraft = {
    schema_version: 'pending_prescription_draft.v1', draft_id: `draft-${eid}`, profile_id: pid, episode_id: eid, workflow_id: wf,
    status: 'awaiting_operator_confirmation', state_version: 3, generation_id: `gen-${pid}`, saved_at: savedAt,
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION', chief_complaint: `${eid}后端主诉`,
    facts: { observed: { 发热: '有' }, denied: { 口渴: '无' }, unknown: { 脉象: '不清楚' }, unobserved: ['舌象'], candidate: [{ fact_key: '盗汗', fact_val: '可能有' }] },
    inference: { prescription_name: '后端保存方', herbs: [{ name: '芍药', dose_gram: 9 }] }, review: { decision: 'hard_stop', issues: ['后端既有风险'] },
    decision: 'hard_stop', consult_context: { messages: [{ message_id: 'msg1', role: 'operator', text: '已保存限制条件' }] },
  };
  return { result: 'inspected' as const, schema_version: 'draft_inspect.v1', status: 'present', scope: { profile_id: pid, episode_id: eid },
    draft, receipt: { schema_version: 'draft_receipt.v1', draft_id: draft.draft_id, state_version: 3, generation_id: draft.generation_id,
      saved_at: savedAt, status: draft.status, awaiting_state: draft.awaiting_state, review_status: 'pending', scope: { profile_id: pid, episode_id: eid, workflow_id: wf } },
    restorable: true, block_reason: null, delete_status_known: true };
}
const absent = (pid: string, eid: string) => ({ result: 'inspected', schema_version: 'draft_inspect.v1', status: 'absent', scope: { profile_id: pid, episode_id: eid }, draft: null, receipt: null, restorable: false });
function summary(eid = 'ep-A', extra: Record<string, unknown> = {}) {
  return { schema_version: 'episode_history_summary.v1', profile_id: 'A', episode_id: eid, chief_complaint: `${eid}历史主诉`,
    reference_status: 'archived', truncated: false, entries: [{ workflow_id: `history-${eid}`, recorded_at: 1_700_000_000,
      confirmation_event_id: 'confirmed-1', closure_event_id: 'closed-1', archived_with_risk: true,
      prescription: { status: 'verified', reason: 'none', data: { prescription_name: `${eid}历史方`, herbs: [{ name: '茯苓', dose_gram: 10 }], confirmed_doses: 5, review_band: 'amber' } } }], ...extra };
}
function Harness({ value }: { value: RecordSelection | null }) {
  const view = useProfileRecordView(value);
  return view ? <><ProfileRecordCenter view={view} /><ProfileRecordArtifact view={view} /></> : null;
}
function mount(value = selection()) { mocks.state.recordSelection = value; return render(<Harness value={value} />); }
function update(rerender: ReturnType<typeof render>['rerender'], value: RecordSelection) { mocks.state.recordSelection = value; rerender(<Harness value={value} />); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

beforeEach(() => {
  Object.values(mocks).forEach(value => { if (vi.isMockFunction(value)) value.mockReset(); });
  mocks.state = { recordSelection: null, profileId: 'original', episodeId: 'ep-original', workflowId: 'wf-original', navigationEpoch: 7,
    encounterEpoch: 2, generationId: null, phase: 'awaiting', pendingOperation: { kind: 'confirm', commandId: 'unresolved' },
    requestEncounter: mocks.request, applyBackendDraft: mocks.apply, closeProfileRecord: mocks.close, openProfileRecord: mocks.open, encounterNavError: null };
  mocks.local.mockImplementation((pid: string) => Promise.resolve({ records: [localRecord(pid)], warning: null }));
  mocks.get.mockResolvedValue([]);
  mocks.inspect.mockImplementation((pid: string, eid: string) => Promise.resolve(absent(pid, eid)));
  mocks.history.mockImplementation((_: string, eid: string) => Promise.resolve(summary(eid)));
  mocks.project.mockImplementation((draft: PendingDraft) => snapshot(draft.profile_id, draft.workflow_id, { chiefComplaint: draft.chief_complaint,
    savedAt: draft.saved_at * 1000, episodeId: draft.episode_id, result: { inference: draft.inference }, review: draft.review, decision: draft.decision }));
  mocks.request.mockResolvedValue({ status: 'blocked', reason: 'busy' });
  mocks.apply.mockImplementation((draft: PendingDraft) => {
    mocks.state.backendDraft = { draftId: draft.draft_id, stateVersion: draft.state_version, generationId: draft.generation_id ?? null };
    mocks.state.confirmMeta = { state: draft.awaiting_state, version: draft.state_version };
  });
  mocks.scopeCurrent.mockReturnValue(true);
  mocks.command.mockReturnValue('explicit-command-only');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('档案选择只读查看契约', () => {
  it('存在未决确认仍回显完整保存步骤、五态、装配与风险，零写/restore/command', async () => {
    mount();
    await screen.findByText('A保存主诉');
    expect(screen.getByText('第 3 步 · AWAITING_OPERATOR_CONFIRMATION')).toBeTruthy();
    expect(screen.queryByText('已保存补问回答')).toBeNull();
    expect(screen.getByText('原装配提示')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-observed')).getByText('发热')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-denied')).getByText('口渴')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-unknown')).getByText('脉象')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-unobserved')).getByText('舌象')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-candidate')).getByText('可能有')).toBeTruthy();
    expect(within(screen.getByTestId('record-facts-observed')).queryByText('盗汗')).toBeNull();
    expect(screen.getByText('低置信度待裁决')).toBeTruthy();
    expect(screen.getByTestId('profile-record-artifact').textContent).toContain('既有风险未排除');
    expect(mocks.state.workflowId).toBe('wf-original');
    expect(mocks.state.pendingOperation.commandId).toBe('unresolved');
    [mocks.request, mocks.apply, mocks.restore, mocks.command, mocks.apiPost, mocks.continueLocal].forEach(mock => expect(mock).not.toHaveBeenCalled());
  });

  it('A/B/A以独立selectionId与取消防本地迟到；切档立即不展示旧档', async () => {
    const firstA = deferred<any>();
    mocks.local.mockImplementationOnce(() => firstA.promise).mockResolvedValueOnce({ records: [localRecord('B')], warning: null })
      .mockResolvedValueOnce({ records: [localRecord('A', { chiefComplaint: 'A第二次新回读' })], warning: null });
    const { rerender } = mount();
    update(rerender, selection('B', 2));
    await screen.findByText('B保存主诉');
    update(rerender, selection('A', 3));
    expect(screen.queryByText('B保存主诉')).toBeNull();
    await screen.findByText('A第二次新回读');
    await act(async () => firstA.resolve({ records: [localRecord('A', { chiefComplaint: 'A第一次迟到' })], warning: null }));
    expect(screen.queryByText('A第一次迟到')).toBeNull();
    expect(screen.getByText('A第二次新回读')).toBeTruthy();
  });

  it('A/B/A防后端inspect迟到，不依赖未改变的活动scope', async () => {
    mocks.local.mockResolvedValue({ records: [], warning: null });
    mocks.get.mockResolvedValue([{ episode_id: 'ep-A' }]);
    const slow = deferred<any>();
    mocks.inspect.mockImplementationOnce(() => slow.promise).mockResolvedValueOnce(absent('B', 'ep-A')).mockResolvedValueOnce(present());
    const { rerender } = mount();
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(1));
    update(rerender, selection('B', 2));
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(2));
    update(rerender, selection('A', 3));
    await screen.findByText('ep-A后端主诉');
    await act(async () => slow.resolve({ ...present(), draft: { ...present().draft, chief_complaint: '第一次迟到后端内容' } }));
    expect(screen.queryByText('第一次迟到后端内容')).toBeNull();
    expect(mocks.state.navigationEpoch).toBe(7);
  });

  it('closed快照只读历史，不提供继续；多个本机记录都可显式选择', async () => {
    const second = { ...localRecord('A', { chiefComplaint: '另一分析保存主诉' }), workflowId: 'wf-A-other', snapshot: snapshot('A', 'wf-A-other', { chiefComplaint: '另一分析保存主诉' }) };
    mocks.local.mockResolvedValue({ records: [localRecord('A', {}, true), second], warning: null });
    mount();
    await screen.findByText('原分析现场已关闭，仅供查阅，不能继续。');
    expect(screen.queryByText('继续此分析')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /另一分析保存主诉/ }));
    expect(screen.getByText('继续此分析')).toBeTruthy();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('指定workflow缺失不退另一个分析；scoped损坏提示非静默空', async () => {
    mocks.local.mockResolvedValue({ records: [localRecord()], warning: 'scoped快照损坏，需核验' });
    mocks.get.mockResolvedValue([{ episode_id: 'ep-A' }]);
    mocks.inspect.mockResolvedValue(present('A', 'ep-A', 'another-wf'));
    mount(selection('A', 1, { workflowId: 'missing-wf' }));
    await screen.findByText('未找到可核验的指定工作流记录，未改为其他分析');
    expect(screen.getByText('scoped快照损坏，需核验')).toBeTruthy();
    expect(screen.queryByText('A保存主诉')).toBeNull();
    expect(screen.queryByText('ep-A后端主诉')).toBeNull();
  });

  it('backend-only仅调用纯字段投影并保留对话，不改活动store；草稿按saved_at而非eid排序', async () => {
    mocks.local.mockResolvedValue({ records: [], warning: null });
    mocks.get.mockResolvedValue([{ episode_id: 'z-old' }, { episode_id: 'a-new' }]);
    mocks.inspect.mockImplementation((pid: string, eid: string) => Promise.resolve(present(pid, eid, `wf-${eid}`, eid === 'a-new' ? 1_900_000_000 : 1_800_000_000)));
    mount();
    await screen.findByText('a-new后端主诉');
    expect(screen.getByText('已保存限制条件')).toBeTruthy();
    expect(mocks.project).toHaveBeenCalledTimes(2);
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /z-old后端主诉/ }));
    expect(screen.getByText('z-old后端主诉')).toBeTruthy();
    expect(mocks.state.profileId).toBe('original');
  });

  it.each([
    ['原scope', { scope: { profile_id: 'B', episode_id: 'ep-A' } }],
    ['receipt归属', { receipt: { ...present().receipt, scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wrong' } } }],
    ['receipt版本', { receipt: { ...present().receipt, state_version: 4 } }],
    ['receipt缺失', { receipt: null }],
    ['保存时间', { receipt: { ...present().receipt, saved_at: 0 } }],
  ])('backend查看%s不一致不造归属、不投影/不写', async (_, mismatch) => {
    mocks.local.mockResolvedValue({ records: [], warning: null });
    mocks.inspect.mockResolvedValue({ ...present(), ...mismatch });
    mount(selection('A', 1, { episodeId: 'ep-A' }));
    await screen.findByText('病程 ep-A：草稿归属、回执或内容暂不可核验');
    expect(mocks.project).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(screen.queryByText('ep-A后端主诉')).toBeNull();
  });

  it('同源本机完整步骤优先，不被较新缺字段backend覆盖', async () => {
    mocks.get.mockResolvedValue([{ episode_id: 'ep-A' }, { episode_id: 'ep-other' }]);
    mocks.inspect.mockImplementation((pid: string, eid: string) => Promise.resolve(present(pid, eid, eid === 'ep-A' ? 'wf-A' : 'wf-other', 1_900_000_000)));
    mount();
    await waitFor(() => expect(mocks.inspect).toHaveBeenCalledTimes(2));
    expect(screen.getByText('A保存主诉')).toBeTruthy();
    expect(screen.queryByText('ep-A后端主诉')).toBeNull();
  });

  it('网络失败与重新读取保留同档案已加载内容，不冒充空态', async () => {
    mount();
    await screen.findByText('A保存主诉');
    mocks.local.mockResolvedValue({ records: [], warning: '本机读取不可用' });
    mocks.get.mockRejectedValue(new Error('HTTP 503'));
    fireEvent.click(screen.getByText('重新读取'));
    await screen.findByText('病程列表读取失败：HTTP 503；列表可能不完整');
    expect(screen.getByText('A保存主诉')).toBeTruthy();
    expect(screen.queryByText('该档案没有已读取到的保存记录')).toBeNull();
  });

  it('新建/继续拒绝给出可读未决原因；返回原现场只关引用', async () => {
    mount();
    await screen.findByText('A保存主诉');
    mocks.continueLocal.mockResolvedValue({ status: 'blocked', reason: 'busy' });
    fireEvent.click(screen.getByText('继续此分析'));
    await screen.findByText('未决操作待核验或当前任务进行中，请返回原现场处理');
    expect(mocks.close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('新建分析'));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'new_encounter', profileId: 'A' })));
    fireEvent.click(screen.getByText('返回原现场'));
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('同活动原现场继续仅关闭查看，不发恢复命令', async () => {
    Object.assign(mocks.state, { profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-A' });
    mount();
    await screen.findByText('A保存主诉');
    fireEvent.click(screen.getByText('继续此分析'));
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
    expect(mocks.continueLocal).not.toHaveBeenCalled();
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();
  });

  it('发起复诊仅发来源选择事件，不传或默认病程来源，不自动request', async () => {
    const listener = vi.fn(); window.addEventListener('tcm-profile-record-followup', listener);
    mount(); await screen.findByText('A保存主诉');
    fireEvent.click(screen.getByText('发起复诊'));
    expect(listener.mock.calls[0][0].detail).toMatchObject({ profileId: 'A', selectionId: 1 });
    expect(listener.mock.calls[0][0].detail).not.toHaveProperty('episodeId');
    expect(mocks.request).not.toHaveBeenCalled();
    window.removeEventListener('tcm-profile-record-followup', listener);
  });
});

describe('历史摘要公开形态', () => {
  it('历史列全部病程，按归档时间排序，显式切换且不灌活动事实', async () => {
    mocks.get.mockResolvedValue([{ episode_id: 'ep-old' }, { episode_id: 'ep-new' }]);
    mocks.history.mockImplementation((_: string, eid: string) => Promise.resolve(summary(eid, eid === 'ep-new' ? { entries: [{ ...summary(eid).entries[0], recorded_at: 1_800_000_000 }] } : {})));
    mount(selection('A', 1, { tab: 'history' }));
    await screen.findByText('ep-new历史方');
    expect(screen.queryByText('继续此分析')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /ep-old历史主诉/ }));
    expect(screen.getByText('ep-old历史方')).toBeTruthy();
    expect(screen.getByText('原记录带风险归档，风险仍需关注')).toBeTruthy();
    expect(screen.queryByTestId('record-facts-observed')).toBeNull();
    expect(screen.queryByText('性别 / 年龄')).toBeNull();
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it.each([
    ['未归档', () => summary('ep-A', { reference_status: 'unarchived', entries: [] }), '病程未归档'],
    ['关联不可证明', () => summary('ep-A', { entries: [{ ...summary().entries[0], prescription: { status: 'unavailable', reason: 'unproven_link', data: null } }] }), '归档与方剂关联无法证明'],
    ['旧记录不完整', () => summary('ep-A', { entries: [{ ...summary().entries[0], prescription: { status: 'unavailable', reason: 'legacy_record_incomplete', data: null } }] }), '旧记录字段不完整'],
    ['截断', () => summary('ep-A', { truncated: true }), '历史摘要已截断'],
    ['错误schema', () => summary('ep-A', { schema_version: 'wrong' }), '格式或归属不可核验'],
    ['跨档归属', () => summary('ep-A', { profile_id: 'B' }), '格式或归属不可核验'],
    ['缺方剂字段', () => summary('ep-A', { entries: [{ ...summary().entries[0], prescription: { status: 'verified', reason: 'none', data: {} } }] }), '归档方剂内容不可核验'],
  ])('%s与权威空态分开呈现', async (_, response, visible) => {
    mocks.history.mockResolvedValue(response());
    mount(selection('A', 1, { tab: 'history', episodeId: 'ep-A' }));
    await waitFor(() => expect(screen.getByTestId('profile-record-center').textContent + screen.getByTestId('profile-record-artifact').textContent).toContain(visible));
    expect(screen.queryByText('该档案没有已读取到的保存记录')).toBeNull();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('同一病程多条历史全部可选；指定原workflow只读对应归档不回退', async () => {
    const first = summary().entries[0];
    mocks.history.mockResolvedValue(summary('ep-A', { entries: [first, { ...first, workflow_id: 'history-second', recorded_at: first.recorded_at + 100,
      prescription: { ...first.prescription, data: { ...first.prescription.data, prescription_name: '同病程第二历史方' } } }] }));
    const { rerender } = mount(selection('A', 1, { tab: 'history', episodeId: 'ep-A' }));
    await screen.findByText('同病程第二历史方');
    const choices = screen.getAllByRole('button', { name: /ep-A历史主诉.*方剂可核验/ });
    expect(choices).toHaveLength(2);
    fireEvent.click(choices[1]);
    expect(screen.getByText('ep-A历史方')).toBeTruthy();
    update(rerender, selection('A', 2, { tab: 'history', episodeId: 'ep-A', workflowId: 'history-second' }));
    await screen.findByText('同病程第二历史方');
    expect(screen.getAllByRole('button', { name: /ep-A历史主诉.*方剂可核验/ })).toHaveLength(1);
    expect(screen.queryByText('ep-A历史方')).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('503历史失败显示错误，可重读且保留此前已验证方剂', async () => {
    mount(selection('A', 1, { tab: 'history', episodeId: 'ep-A' }));
    await screen.findByText('ep-A历史方');
    mocks.history.mockRejectedValue(new Error('HTTP 503'));
    fireEvent.click(screen.getByText('重新读取'));
    await screen.findByText('病程 ep-A：历史读取失败：HTTP 503');
    expect(screen.getByText('ep-A历史方')).toBeTruthy();
  });

  it('无本机与草稿才回显公开历史；明确指定病程不查其他病程', async () => {
    mocks.local.mockResolvedValue({ records: [], warning: null });
    mount(selection('A', 1, { episodeId: 'ep-A' }));
    await screen.findByText('ep-A历史方');
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.inspect).toHaveBeenCalledWith('A', 'ep-A');
    expect(mocks.history).toHaveBeenCalledWith('A', 'ep-A');
    expect(screen.queryByText('继续此分析')).toBeNull();
  });
});

describe('backend-only显式恢复契约', () => {
  function prepare() {
    mocks.local.mockResolvedValue({ records: [], warning: null }); mocks.get.mockResolvedValue([{ episode_id: 'ep-A' }]); mocks.inspect.mockResolvedValue(present());
    mocks.request.mockImplementation(async () => { Object.assign(mocks.state, { profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-A', navigationEpoch: 8 }); return { status: 'opened', reason: 'none', workflowId: 'wf-A' }; });
    return mount();
  }
  function restored() { return { result: 'restored', schema_version: 'draft_restore.v1', workflow_id: 'wf-A', draft: present().draft,
    receipt: present().receipt, hydrated: true, session_state: 'AWAITING_OPERATOR_CONFIRMATION', session_version: 3 }; }

  it('显式点击持原workflow及receipt生成唯一命令，成功三元组一致才apply并关闭', async () => {
    mocks.restore.mockResolvedValue(restored());
    prepare(); await screen.findByText('ep-A后端主诉');
    expect(mocks.command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('继续此分析'));
    await waitFor(() => expect(mocks.apply).toHaveBeenCalledWith(present().draft));
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'resume_draft', workflowId: 'wf-A', draftId: 'draft-ep-A', stateVersion: 3 }));
    expect(mocks.restore).toHaveBeenCalledWith(expect.objectContaining({ workflowId: 'wf-A', commandId: 'explicit-command-only', expectedGenerationId: 'gen-A' }));
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['session版本', { session_version: 4 }], ['作用域', { workflow_id: 'wrong' }], ['schema', { schema_version: 'wrong' }],
    ['水合', { hydrated: false }], ['代次', { receipt: { ...present().receipt, generation_id: 'another' } }],
  ])('%s不可证明不应用，保留查看与可读原因', async (_, mismatch) => {
    mocks.restore.mockResolvedValue({ ...restored(), ...mismatch });
    prepare(); await screen.findByText('ep-A后端主诉'); fireEvent.click(screen.getByText('继续此分析'));
    await screen.findByText('结果暂不可核验');
    expect(mocks.apply).not.toHaveBeenCalled(); expect(mocks.close).not.toHaveBeenCalled();
    expect(screen.getByText('ep-A后端主诉')).toBeTruthy();
  });

  it('store拒绝或未可靠应用恢复结果不能只关闭查看冒充成功', async () => {
    mocks.restore.mockResolvedValue(restored()); mocks.apply.mockImplementation(() => undefined);
    prepare(); await screen.findByText('ep-A后端主诉'); fireEvent.click(screen.getByText('继续此分析'));
    await screen.findByText('恢复结果未可靠载入原现场，已保留查看内容，请重新核验');
    expect(mocks.apply).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(screen.getByText('ep-A后端主诉')).toBeTruthy();
  });

  it('恢复失败后的同scope空现场重试仍显式恢复，不误关闭查看', async () => {
    mocks.restore.mockResolvedValueOnce({ ...restored(), hydrated: false }).mockResolvedValueOnce(restored());
    prepare(); await screen.findByText('ep-A后端主诉');
    fireEvent.click(screen.getByText('继续此分析'));
    await screen.findByText('结果暂不可核验');
    mocks.request.mockResolvedValue({ status: 'unchanged', reason: 'none', workflowId: 'wf-A' });
    fireEvent.click(screen.getByText('继续此分析'));
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.apply).toHaveBeenCalledTimes(1));
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('恢复在途A/B/A迟到不apply，不关闭新查看', async () => {
    const slow = deferred<any>(); mocks.restore.mockImplementation(() => slow.promise);
    const { rerender } = prepare(); await screen.findByText('ep-A后端主诉'); fireEvent.click(screen.getByText('继续此分析'));
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledTimes(1));
    update(rerender, selection('B', 2)); update(rerender, selection('A', 3));
    await act(async () => slow.resolve(restored()));
    expect(mocks.apply).not.toHaveBeenCalled(); expect(mocks.close).not.toHaveBeenCalled();
  });

  it('原AsyncScope变更即拒迟到结果，同查看保留可读提示', async () => {
    mocks.restore.mockResolvedValue(restored()); mocks.scopeCurrent.mockReturnValue(false);
    prepare(); await screen.findByText('ep-A后端主诉'); fireEvent.click(screen.getByText('继续此分析'));
    await screen.findByText('原现场状态已变化，迟到恢复结果未应用；请重新核验');
    expect(mocks.apply).not.toHaveBeenCalled(); expect(mocks.close).not.toHaveBeenCalled();
  });
});
