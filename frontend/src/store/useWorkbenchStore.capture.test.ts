import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkbenchStore, snapshotFromState, snapshotToStatePatch } from './useWorkbenchStore';
import { buildInputSnapshotV2 } from '../features/workbench/inputSnapshot';
import { DYNAMIC_SUPPLEMENT_SLOTS, FOUR_DIAGNOSIS_GROUPS } from '../features/workbench/factCatalog';
import { postAnalysisInvalidation, postPreflight, postSupplement, type SupplementQuestion, type SupplementRequest } from '../api/intake';

vi.mock('../api/intake', async (original) => ({
  ...await original<typeof import('../api/intake')>(),
  postAnalysisInvalidation: vi.fn(),
  postPreflight: vi.fn(),
  postSupplement: vi.fn(),
}));

const cold = '四诊.问诊.寒热';
const [stool, urine, sweat] = DYNAMIC_SUPPLEMENT_SLOTS;
const question = (target_key: string, depends_on_keys: string[]): SupplementQuestion => ({
  target_key, topic: '位置细节', depends_on_keys, question: '补一题', answer_mode: 'choice',
  choices: target_key === stool ? ['大便干', '大便稀'] : ['无寒热', '发热'],
});

function deferSupplement() {
  let complete!: (value: Awaited<ReturnType<typeof postSupplement>>) => void;
  let request!: SupplementRequest;
  vi.mocked(postSupplement).mockImplementationOnce((payload) => {
    request = payload;
    return new Promise((resolve) => { complete = resolve; });
  });
  return (questions: SupplementQuestion[], requestId?: string) => complete({
    status: 200, body: {
      status: 'ok', request_id: requestId ?? request.request_id, encounter_id: request.encounter_id,
      input_revision: request.input_revision, questions,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useWorkbenchStore.setState({
    confirmedFacts: {}, captureCurrent: [], captureHistory: [], intakeRef: null,
    viewStep: null, maxReachedStep: 1, result: null, phase: 'idle',
    supplementState: 'idle', supplementQuestions: [], supplementError: null,
    supplementRound: null, supplementExcluded: new Set<string>(), inputRevision: 0,
    workflowId: 'wf', navigationEpoch: 0, encounterEpoch: 0, profileDeletionPending: false,
    assemblyState: 'idle',
  });
});

describe('四诊补问对账', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({ step: 2, intakeRef: 'open-intake', frozenRevision: null, profileId: null, episodeId: null });
    useWorkbenchStore.getState().setConfirmedFact(cold, '无寒热');
  });

  it('请求目标不包含固定四诊且只请求五个动态槽位', async () => {
    const finish = deferSupplement();
    const pending = useWorkbenchStore.getState().startSupplement();
    const requested = vi.mocked(postSupplement).mock.lastCall![0].requested_target_keys;
    const fixed = FOUR_DIAGNOSIS_GROUPS.flatMap(group => group.fields.map(field => field.key));
    expect(requested.filter(key => fixed.includes(key))).toEqual([]);
    expect(requested).toEqual(DYNAMIC_SUPPLEMENT_SLOTS);
    finish([]);
    await pending;
  });

  it('无关事实编辑保留尚未作答的题，不接纳目标已填写的题', async () => {
    const finish = deferSupplement();
    const state = useWorkbenchStore.getState();
    const pending = state.startSupplement();
    state.setConfirmedFact(urine, '小便频');
    expect(useWorkbenchStore.getState().supplementState).toBe('pending');
    const retained = question(stool, [cold]);
    finish([retained, question(sweat, []), question(urine, [cold])]);
    await pending;
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([retained, question(sweat, [])]);
    expect(useWorkbenchStore.getState().confirmedFacts[stool]).toBeUndefined();
  });

  it('固定四诊可在补问生成前后并行填写，作答和跳过只移除当前题', async () => {
    const finish = deferSupplement();
    const state = useWorkbenchStore.getState();
    const pending = state.startSupplement();
    state.setMultiFact(cold, ['寒热正常']);
    state.setMultiFact('四诊.望诊.舌象.舌苔.质地', ['薄润(正常)']);
    const questions = DYNAMIC_SUPPLEMENT_SLOTS.slice(0, 4).map(key => question(key, []));
    finish(questions);
    await pending;
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual(questions);

    state.setMultiFact('四诊.问诊.大便', ['每日成形黄软(正常)']);
    state.setMultiFact('四诊.切诊.脉象.脉形', ['弦', '紧']);
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual(questions);
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key === cold)).toMatchObject({
      state: 'denied', value: ['寒热正常'],
    });
    expect(await state.answerSupplement(questions[0], '大便干')).toBe(true);
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual(questions.slice(1));
    state.dismissSupplement(questions[1]);
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual(questions.slice(2));
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key === stool)).toMatchObject({
      state: 'observed', value_kind: 'text', value: '位置细节：大便干',
    });
  });

  it.each(['pending', 'success'])('返回第一步修改主诉使 %s 补问作废', async (phase) => {
    const finish = deferSupplement();
    const state = useWorkbenchStore.getState();
    const pending = state.startSupplement();
    const questions = [question(stool, [])];
    if (phase === 'success') { finish(questions); await pending; }
    expect(useWorkbenchStore.getState().supplementState).toBe(phase);
    state.setStep(1);
    state.setChiefComplaint('修改后的健康困扰');
    if (phase === 'pending') { finish(questions); await pending; }
    expect(useWorkbenchStore.getState()).toMatchObject({
      step: 1, intakeRef: null, supplementRound: null, supplementState: 'idle', supplementQuestions: [],
    });
    expect(await state.answerSupplement(questions[0], '大便干')).toBe(false);
  });

  it('同批三题逐条回答，第一条不会使其余无依赖题失效', async () => {
    const finish = deferSupplement();
    const pending = useWorkbenchStore.getState().startSupplement();
    const questions = [question(stool, []), question(urine, []), question(sweat, [])];
    finish(questions);
    await pending;
    for (let index = 0; index < questions.length; index++) {
      expect(await useWorkbenchStore.getState().answerSupplement(questions[index], questions[index].choices[0])).toBe(true);
      expect(useWorkbenchStore.getState().supplementQuestions).toEqual(questions.slice(index + 1));
    }
    expect(useWorkbenchStore.getState().supplementState).toBe('empty');
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key === stool)).toMatchObject({ state: 'observed', value_kind: 'text', value: '位置细节：大便干', original_text: '追问：补一题｜回答：大便干' });
  });

  it('自定义作答落账，无法判断保留同批其他题，重试剔除已答及已跳过槽位', async () => {
    const done = deferSupplement();
    const s = useWorkbenchStore.getState();
    const pending = s.startSupplement();
    const [answered, skipped, unknown] = [question(stool, []), question(urine, []), question(sweat, [])];
    done([answered, skipped, unknown]);
    await pending;
    expect(await s.answerSupplement(answered, '  右侧持续跳痛  ')).toBe(true);
    s.setUnknownFact(unknown.target_key);
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([skipped]);
    s.dismissSupplement(skipped);
    const retryDone = deferSupplement();
    const retry = s.startSupplement();
    expect(vi.mocked(postSupplement).mock.lastCall?.[0].requested_target_keys).toEqual(DYNAMIC_SUPPLEMENT_SLOTS.slice(3));
    retryDone([]);
    await retry;
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key === answered.target_key)?.value).toBe('位置细节：右侧持续跳痛');
    expect(useWorkbenchStore.getState().captureCurrent.find(f => f.key === unknown.target_key)).toMatchObject({ state: 'unknown', value: null });
  });

  it('主题缺失视为补问失败，不将坏回包冒充合法空问集', async () => {
    const finish = deferSupplement();
    const pending = useWorkbenchStore.getState().startSupplement();
    finish([{ ...question(stool, []), topic: ' ' }]);
    await pending;
    expect(useWorkbenchStore.getState().supplementState).toBe('failed');
  });

  it('已展示题在答题前重新校验依赖，变化的题不可写入', async () => {
    const finish = deferSupplement();
    const state = useWorkbenchStore.getState();
    const pending = state.startSupplement();
    const old = question(stool, [cold]);
    finish([old]);
    await pending;
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([old]);
    state.removeConfirmedFact(cold);
    state.setConfirmedFact(cold, '无寒热');
    expect(await useWorkbenchStore.getState().answerSupplement(old, '大便干')).toBe(false);
    expect(useWorkbenchStore.getState().confirmedFacts[stool]).toBeUndefined();
  });

  it.each(['冻结', '换档', '错请求 ID'])('%s 后不得接纳旧回包', async (action) => {
    const finish = deferSupplement();
    const state = useWorkbenchStore.getState();
    const pending = state.startSupplement();
    if (action === '冻结') state.freezeInput();
    const captureBefore = structuredClone(useWorkbenchStore.getState().captureCurrent);
    if (action === '换档') useWorkbenchStore.setState({ profileId: 'next', navigationEpoch: state.navigationEpoch + 1 });
    finish([question(stool, [cold])], action === '错请求 ID' ? 'not-current' : undefined);
    await pending;
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([]);
    expect(useWorkbenchStore.getState().captureCurrent).toEqual(captureBefore);
    expect(useWorkbenchStore.getState().supplementState).not.toBe('success');
  });

  it('操作者关闭题目后，同批次回包不得再次展示', async () => {
    const finish = deferSupplement();
    const pending = useWorkbenchStore.getState().startSupplement();
    const dismissed = question(stool, [cold]);
    finish([dismissed]);
    await pending;
    useWorkbenchStore.getState().dismissSupplement(dismissed);
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([]);
    expect(useWorkbenchStore.getState().supplementState).toBe('empty');
  });

  it('进入核对后封闭在途补问，迟到回包不展示', async () => {
    const finish = deferSupplement();
    const pending = useWorkbenchStore.getState().startSupplement();
    useWorkbenchStore.getState().setStep(3);
    finish([question(stool, [cold])]);
    await pending;
    expect(useWorkbenchStore.getState().supplementQuestions).toEqual([]);
    expect(useWorkbenchStore.getState().supplementState).toBe('invalidated');
    expect(useWorkbenchStore.getState().intakeRef).toBe('open-intake');
  });

  it('失败后重试使用当前事实和新请求 ID', async () => {
    vi.mocked(postPreflight).mockResolvedValue({
      status: 200, body: { request_id: 'preflight-retry', status: 'allow', intake_ref: 'new-intake', supplement_response_deadline_ms: 1000 },
    });
    vi.mocked(postSupplement)
      .mockResolvedValueOnce({ status: 503, body: {
        status: 'failed', request_id: 'first', encounter_id: 'wf', input_revision: 0,
        code: 'route_unavailable', retryable: true, questions: [],
      } })
      .mockImplementationOnce(async (payload) => ({ status: 200, body: {
        status: 'ok', request_id: payload.request_id, encounter_id: payload.encounter_id,
        input_revision: payload.input_revision, questions: [],
      } }));
    await useWorkbenchStore.getState().startSupplement();
    expect(useWorkbenchStore.getState().supplementState).toBe('failed');
    useWorkbenchStore.getState().setConfirmedFact(urine, '小便频');
    await useWorkbenchStore.getState().retrySupplement();
    const calls = vi.mocked(postSupplement).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].request_id).not.toBe(calls[1][0].request_id);
    expect(calls[1][0].facts.some((fact) => fact.key === urine && fact.value === '小便频')).toBe(true);
    expect(useWorkbenchStore.getState().supplementState).toBe('empty');
  });
});

describe('固定四诊事实合同', () => {
  it('明确阴性写 denied，不按 observed 提交', () => {
    useWorkbenchStore.getState().setConfirmedFact('四诊.问诊.寒热', '无寒热');
    const state = useWorkbenchStore.getState();
    expect(state.confirmedFacts['四诊.问诊.寒热'].status).toBe('denied');
    expect(state.captureCurrent[0].state).toBe('denied');
    expect(state.captureCurrent[0].value).toBe('无寒热');
  });

  it('多选事实保留数组且不伪造拼接值', () => {
    useWorkbenchStore.getState().setMultiFact('四诊.切诊.脉象.脉形', ['弦', '紧']);
    expect(useWorkbenchStore.getState().captureCurrent[0].value).toEqual(['弦', '紧']);
    expect(useWorkbenchStore.getState().captureCurrent[0].value_kind).toBe('multi_enum');
  });

  it('刷新后不恢复旧补问回执或问题', () => {
    useWorkbenchStore.setState({
      step: 2, intakeRef: 'old', supplementState: 'success',
      supplementQuestions: [{ target_key: stool, topic: '位置细节', depends_on_keys: [], question: '冷热？', answer_mode: 'choice', choices: ['无寒热'] }],
    });
    const patch = snapshotToStatePatch({
      schemaVersion: 4, savedAt: 1, workflowId: 'wf', step: 2,
      profileInput: useWorkbenchStore.getState().profileInput,
      anchor: null, chiefComplaint: '主诉', confirmedFacts: {}, candidateFacts: [],
      result: null, review: null, decision: null, confirmMeta: null,
      phase: 'idle', awaitingState: null, assemblyState: 'idle', assemblyPath: null,
      assemblyArchetypes: [], currentClinicalContext: null, anchorRelation: null,
      generationId: null,
    } as never);
    expect(patch.intakeRef).toBeNull();
    expect(patch.supplementState).toBe('failed');
    expect(patch.supplementQuestions).toEqual([]);
  });

  it('新快照携带类型化采集扩展并让服务端重建 facts', () => {
    useWorkbenchStore.getState().setConfirmedFact('四诊.问诊.寒热', '无寒热');
    const state = useWorkbenchStore.getState();
    const snapshot = buildInputSnapshotV2(state, { revision: 1, encounterType: 'first_visit' });
    expect(snapshot.capture_schema).toBe('tcm_intake_capture.v1');
    expect(snapshot.intake_capture?.current[0].state).toBe('denied');
    expect(snapshot.facts).toEqual([]);
  });

  it('阶段回看不重跑、不清结果且拒绝事实编辑', () => {
    const result = { inference: { syndrome: '测试候选' } };
    useWorkbenchStore.setState({ step: 3, maxReachedStep: 3, result, confirmedFacts: {}, captureCurrent: [] });
    expect(useWorkbenchStore.getState().viewStage(1)).toBe(true);
    useWorkbenchStore.getState().setConfirmedFact('四诊.问诊.寒热', '无寒热');
    useWorkbenchStore.getState().startRun();
    expect(useWorkbenchStore.getState().result).toBe(result);
    expect(useWorkbenchStore.getState().captureCurrent).toEqual([]);
    expect(useWorkbenchStore.getState().phase).not.toBe('running');
    useWorkbenchStore.getState().leaveStageView();
    expect(useWorkbenchStore.getState().viewStep).toBeNull();
  });
});


describe('首步结构与快照', () => {
  it('保留首步原话、相对时间并在修改时作废预检', async () => {
    const screen = { allergies: { state: 'observed' as const, values: ['花粉'], original_text: '花粉过敏', confirmed_by: null } };
    const process = { onset_time: '约五天前', time_interval_to_now: '约五天', time_precision: 'relative' as const,
      time_source: 'operator_stated' as const, progression_trend: 'unknown' as const,
      past_treatments: { state: 'unknown' as const, items: [] }, original_text: '约五天前', confirmed_by: null, described_at: null };
    useWorkbenchStore.setState({ step: 1, viewStep: null, intakeRef: 'old', safetyScreen: {}, timeProcess: null });
    useWorkbenchStore.getState().setSafetyScreen(screen);
    useWorkbenchStore.getState().setTimeProcess(process);
    expect(useWorkbenchStore.getState().intakeRef).toBeNull();
    const snapshot = snapshotFromState(useWorkbenchStore.getState());
    const restored = snapshotToStatePatch(snapshot);
    expect(restored.safetyScreen).toEqual(screen);
    expect(restored.timeProcess).toEqual(process);
    vi.mocked(postPreflight).mockResolvedValueOnce({ status: 200, body: { request_id: 'r', status: 'allow', intake_ref: 'new' } });
    await useWorkbenchStore.getState().enterFixedIntake();
    expect(vi.mocked(postPreflight).mock.lastCall?.[0].intake).toMatchObject({ safety_screen: screen, time_process: process });
  });
});


describe('候选修改前作废', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({ viewStep: null, phase: 'awaiting', profileId: 'profile', episodeId: 'episode', workflowId: 'wf',
      inputRevision: 7, analysisInvalidated: false, review: { review_version: 1 },
      result: { analysis_input: { input_snapshot_id: 'snapshot' }, inference: { round: 1 } } as never });
  });
  it('结果不明时保留原命令，重试同一载荷', async () => {
    vi.mocked(postAnalysisInvalidation).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ status: 200, body: { result: 'invalidated' } });
    expect(await useWorkbenchStore.getState().prepareFactEdit()).toBe(false);
    expect(await useWorkbenchStore.getState().prepareFactEdit()).toBe(true);
    expect(vi.mocked(postAnalysisInvalidation).mock.calls[0][0]).toEqual(vi.mocked(postAnalysisInvalidation).mock.calls[1][0]);
    expect(useWorkbenchStore.getState().analysisInvalidated).toBe(true);
  });
  it('封存冲突切换只读并保留候选', async () => {
    vi.mocked(postAnalysisInvalidation).mockResolvedValueOnce({ status: 409, body: { result: 'rejected', code: 'ENCOUNTER_ALREADY_SEALED' } });
    expect(await useWorkbenchStore.getState().prepareFactEdit()).toBe(false);
    expect(useWorkbenchStore.getState().phase).toBe('closed');
    expect(useWorkbenchStore.getState().result).not.toBeNull();
  });
  it('输入变化后的迟到回执不覆盖现场', async () => {
    let finish!: (value: Awaited<ReturnType<typeof postAnalysisInvalidation>>) => void;
    vi.mocked(postAnalysisInvalidation).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = useWorkbenchStore.getState().prepareFactEdit();
    useWorkbenchStore.setState({ inputRevision: 8 });
    finish({ status: 200, body: { result: 'invalidated' } });
    expect(await pending).toBe(false);
    expect(useWorkbenchStore.getState().analysisInvalidated).toBe(false);
  });
});
