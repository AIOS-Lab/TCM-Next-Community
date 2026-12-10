// 2026-09-29 事故回归（Step 3 推演按钮永久停在「推理席辨证与审核反向证伪中...」）。
// 根因：前门返回「语境澄清」是合法终态，但前端没有任何分支解除 running。
// 本文件锁定三条契约：
//   ① 工作台显式声明现实语境，不再触发「现实 / 学术」二选一（Master 产品边界定案）；
//   ② 若后端仍返回澄清，必须解除运行态并如实提示，绝不静默悬挂；
//   ③ 正常受理但终审未到时必须保持运行态（结果由 SSE 终审事件收敛，不误清）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Step3Review from './Step3Review';
import { IntakeSafety } from './IntakeSafety';
import * as intakeApi from '../../api/intake';
import { DYNAMIC_SUPPLEMENT_SLOTS } from './factCatalog';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const submitCommandMock = vi.fn();
const getFollowUpReferenceMock = vi.fn();

vi.mock('../../api/commands', () => ({
  submitCommand: (...args: unknown[]) => submitCommandMock(...args),
}));

vi.mock('../../api/feedback', async importOriginal => ({
  ...await importOriginal<typeof import('../../api/feedback')>(),
  getFollowUpReference: (...args: unknown[]) => getFollowUpReferenceMock(...args),
}));

const store = () => useWorkbenchStore.getState();

beforeEach(() => {
  submitCommandMock.mockReset();
  getFollowUpReferenceMock.mockReset();
  getFollowUpReferenceMock.mockResolvedValue({
    reference: { status: 'unarchived' },
    reference_hash: '',
  });
  useWorkbenchStore.setState({
    step: 3,
    workflowId: 'wf-test-step3',
    profileId: null,
    episodeId: null,
    anchor: null,
    chiefComplaint: '入睡困难，彻夜不眠',
    safetyScreen: {},
    confirmedFacts: {},
    captureCurrent: [],
    phase: 'idle',
    error: null,
    clarify: null,
    confirmMeta: null,
    inputRevision: 1,
    frozenRevision: null,
    viewStep: null,
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('核对第一步本次勾选与补充原话，并区分安全排查四态', () => {
  const { rerender } = render(<IntakeSafety />);
  const chronic = within(screen.getByRole('group', { name: '慢病史' }));
  fireEvent.click(chronic.getByRole('button', { name: '高血压' }));
  fireEvent.change(chronic.getByRole('textbox'), { target: { value: '近半年血压波动' } });
  fireEvent.click(within(screen.getByRole('group', { name: '过敏史' })).getByRole('button', { name: '无' }));
  rerender(<Step3Review />);

  const rowFor = (label: string) => screen.getByText(label).parentElement?.textContent;
  expect(rowFor('慢性病史：')).toBe('慢性病史：高血压、近半年血压波动');
  expect(rowFor('过敏体质：')).toBe('过敏体质：无');
  expect(rowFor('手术史：')).toBe('手术史：待确认');

  rerender(<IntakeSafety />);
  fireEvent.click(within(screen.getByRole('group', { name: '手术史' })).getByRole('button', { name: '不清楚' }));
  rerender(<Step3Review />);
  expect(rowFor('手术史：')).toBe('手术史：不清楚');
});

it('第三步四诊按原分组显示黛青与暖玉金，高危安全项目为朱砂红', () => {
  store().setMultiFact('四诊.望诊.舌象.舌质.颜色', ['淡红(正常)']);
  store().setConfirmedFact('四诊.切诊.脉象.左关', '浮');
  useWorkbenchStore.setState({ safetyScreen: { allergies: { state: 'present', values: ['花粉'], original_text: null, confirmed_by: null } } });
  render(<Step3Review />);
  const normal = screen.getByText('舌质颜色').closest<HTMLDivElement>('.review-fact-item')!;
  const observed = screen.getByText('左关').closest<HTMLDivElement>('.review-fact-item')!;
  expect(within(normal).getByText('已记录（正常）').classList.contains('fact-status--syndrome')).toBe(true);
  expect(within(observed).getByText('已记录').classList.contains('fact-status--process')).toBe(true);
  for (const label of ['望诊', '切诊']) expect(screen.getByRole('heading', { name: label })).toBeTruthy();
  expect(screen.getByText('花粉').classList.contains('fact-status--risk')).toBe(true);
});

describe('第三步复诊入口区（ADR 补充 2.3）', () => {
  it('确凿事实用目录名称和可读的补充维度显示', () => {
    store().setConfirmedFact('四诊.望诊.舌象.舌苔.颜色', '白');
    store().setConfirmedFact('四诊.问诊.寒热', '但寒不热');
    store().setConfirmedFact('四诊.问诊.小便', '小便清长');
    store().setConfirmedFact('四诊.问诊.咳嗽.时段', '晨起');
    render(<Step3Review />);
    const page = screen.getByTestId('step3-review-page');
    expect(page.querySelectorAll('[style]')).toHaveLength(0);
    const heading = screen.getByRole('heading', { name: '已确认四诊信息 (4)' });
    expect(heading.closest('.review-section-head')).not.toBeNull();
    const fact = screen.getByText('舌苔颜色').closest('.review-fact-item');
    expect(fact?.querySelector('.review-fact-label')?.textContent).toBe('舌苔颜色');
    expect(fact?.querySelector('.review-fact-val')?.textContent).toBe('白');
    for (const label of ['舌苔颜色', '全身寒热', '小便', '咳嗽 · 时段']) {
      expect(screen.getByText(label, { exact: true })).toBeTruthy();
    }
    expect(screen.queryByText(/望诊\.舌象|自述与感受\./)).toBeNull();
  });

  it('并行填写四诊后，实际补问答案以主题和原文投影到核对页', async () => {
    useWorkbenchStore.setState({ step: 2, intakeRef: 'current-intake', supplementRound: null,
      supplementQuestions: [], supplementExcluded: new Set(), result: null });
    const question: intakeApi.SupplementQuestion = {
      target_key: DYNAMIC_SUPPLEMENT_SLOTS[0], topic: '不适部位', question: '哪里不适？',
      depends_on_keys: [], answer_mode: 'text', choices: [],
    };
    vi.spyOn(intakeApi, 'postSupplement').mockImplementationOnce(async request => ({
      status: 200, body: { status: 'ok', request_id: request.request_id, encounter_id: request.encounter_id,
        input_revision: request.input_revision, questions: [question] },
    }));
    await store().startSupplement();
    store().setMultiFact('四诊.问诊.寒热', ['寒热正常']);
    expect(await store().answerSupplement(question, '左侧 A.B')).toBe(true);
    store().setStep(3);
    store().setMultiFact('四诊.切诊.脉象.左关', ['弦', '细弱']);
    render(<Step3Review />);
    for (const label of ['不适部位', '左侧 A.B', '左关', '弦、细弱']) expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText(/四诊\.问诊\.动态补问/)).toBeNull();
  });

  it('首次分析归档后可携带当前作用域进入复诊', async () => {
    const requestEncounter = vi.fn();
    useWorkbenchStore.setState({ phase: 'closed', profileId: 'p1', episodeId: 'e1', workflowId: 'w1', viewRoundIndex: null, encounterContext: { kind: 'first_visit', workflowId: 'w1' }, requestEncounter });
    render(<Step3Review />);
    expect(screen.queryByText('上次 AI 用药建议')).toBeNull();
    expect(screen.queryByTestId('followup-enter-btn')).toBeNull();
    expect(screen.queryByTestId('page-action-bar')).toBeNull();
    expect(requestEncounter).not.toHaveBeenCalled();
    expect(getFollowUpReferenceMock).not.toHaveBeenCalled();
  });

  it('未归档时不渲染任何可进入复诊的入口或旧连续分析按钮', () => {
    useWorkbenchStore.setState({ phase: 'awaiting', profileId: 'p1', episodeId: 'e1', workflowId: 'w1' });
    render(<Step3Review />);
    expect(screen.queryByText(/连续分析/)).toBeNull();
    expect(screen.queryByTestId('followup-enter-btn')).toBeNull();
    expect(getFollowUpReferenceMock).not.toHaveBeenCalled();
  });

  it('复诊来源现场不把历史就诊基准的内部 URI 与 generation_id 当作确凿事实', () => {
    useWorkbenchStore.setState({
      phase: 'awaiting', profileId: 'p1', episodeId: 'e1', workflowId: 'w1', step: 4,
      encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'e1', sourceWorkflowId: 'w0', feedbackSessionId: 'fs1', stage: 'analyze', workflowId: 'w1' },
      confirmedFacts: {
        '历史就诊基准.accepted_candidate_ref.generation_id': { factKey: '历史就诊基准.accepted_candidate_ref.generation_id', factVal: 'gen-source', status: 'observed', source: 'imported_record', declared: true },
        '历史就诊基准.accepted_candidate_ref.reasoning_record_uri': { factKey: '历史就诊基准.accepted_candidate_ref.reasoning_record_uri', factVal: 'viking://user/operator/resources/x.json', status: 'observed', source: 'imported_record', declared: true },
        '四诊.问诊.咳嗽': { factKey: '四诊.问诊.咳嗽', factVal: '减轻', status: 'observed', source: 'imported_record', declared: true },
      } as never,
    });
    render(<Step3Review />);
    expect(screen.getByText('已确认四诊信息 (1)')).toBeTruthy();
    expect(screen.queryByText('gen-source')).toBeNull();
    expect(screen.queryByText(/viking:\/\//)).toBeNull();
    expect(screen.getByText('减轻')).toBeTruthy();
    expect(screen.getByText('复诊核对摘要：')).toBeTruthy();
  });
});

describe('Step 3 发起推演：语境声明与终态收敛', () => {
  beforeEach(() => { store().setConfirmedFact('四诊.问诊.睡眠', '入睡困难'); useWorkbenchStore.setState({ reviewRetryContext: null, viewRoundIndex: null }); });
  it('只读回看不提供推进按钮、不重跑且不清除现有结果', () => {
    const result = { inference: { prescription_name: '既有建议' } };
    useWorkbenchStore.setState({ viewStep: 2, result, phase: 'awaiting' });
    render(<Step3Review />);
    expect(screen.queryByTestId('trigger-inference')).toBeNull();
    expect(screen.queryByText('返回四诊深化')).toBeNull();
    expect(store().result).toBe(result);
    expect(submitCommandMock).not.toHaveBeenCalled();
  });

  it('发起推演时显式声明现实语境，不再让用户做现实/学术二选一', async () => {
    submitCommandMock.mockResolvedValue({
      result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 5, data: {},
    });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));

    await waitFor(() => expect(submitCommandMock).toHaveBeenCalledTimes(1));
    expect(submitCommandMock.mock.calls[0][0]).toMatchObject({
      contextHint: 'reality',
      workflowId: 'wf-test-step3',
      encounterType: 'first_visit',
    });
  });

  it('后端仍返回语境澄清时：解除运行态 + 如实提示 + 留痕澄清载荷', async () => {
    submitCommandMock.mockResolvedValue({
      result: 'accepted',
      current_state: 'PREFLIGHT_CHECK',
      current_version: 2,
      message: '为避免误判，请先确认语境',
      data: {
        requires_clarification: true,
        context_type: 'unclear',
        clarification: {
          message: '为避免误判，请先确认：这是您或身边人当下正在发生的实际情况，还是在讨论古籍医案/理论问题？',
          options: [],
        },
      },
    });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));

    await waitFor(() => expect(store().phase).toBe('idle'));
    expect(screen.getByTestId('trigger-inference').textContent).toContain('确认事实，发起经方辨证推演');
    expect(screen.getByText(/工作台按现实语境处理/)).toBeTruthy();
    expect(store().clarify?.context_type).toBe('unclear');
  });

  it('正常受理但终审未到时保持运行态，不误清（结果由 SSE 终审事件收敛）', async () => {
    submitCommandMock.mockResolvedValue({
      result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 5, data: {},
    });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));

    await waitFor(() => expect(store().confirmMeta?.state).toBe('AWAITING_OPERATOR_CONFIRMATION'));
    expect(store().phase).toBe('running');
    expect(screen.getByTestId('trigger-inference').textContent).toContain('推理席辨证与审核反向证伪中');
  });

  it('审核失败解锁界面，并以同一工作流和审核版本重试', async () => {
    submitCommandMock.mockResolvedValueOnce({
      result: 'model_failed', current_state: 'REVIEW_1', current_version: 7,
      data: { retry_review: true },
    }).mockResolvedValueOnce({
      result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 8, data: {},
    });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));
    await screen.findByText('重试审核');
    expect(store().phase).toBe('idle');
    expect(store().result).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-inference'));
    await waitFor(() => expect(store().confirmMeta?.state).toBe('AWAITING_OPERATOR_CONFIRMATION'));
    const [first, second] = submitCommandMock.mock.calls;
    expect(second[0]).toEqual({ ...first[0], expected: { state: 'REVIEW_1', version: 7 } });
    expect(second[0].commandId).toBe(first[0].commandId);
  });

  it('审核失败后回改四诊再发起，须生成新 commandId 并保留后端 REVIEW 状态版本', async () => {
    submitCommandMock.mockResolvedValueOnce({
      result: 'model_failed', current_state: 'REVIEW_1', current_version: 7,
      data: { retry_review: true },
    }).mockResolvedValueOnce({
      result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 8, invocation_id: 'inv-new', data: {},
    });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));
    await screen.findByText('重试审核');
    store().setConfirmedFact('四诊.问诊.寒热', '但寒不热');
    await waitFor(() => expect(screen.getByTestId('trigger-inference').textContent).toContain('确认事实，发起经方辨证推演'));
    fireEvent.click(screen.getByTestId('trigger-inference'));
    await waitFor(() => expect(store().confirmMeta?.state).toBe('AWAITING_OPERATOR_CONFIRMATION'));
    const [first, second] = submitCommandMock.mock.calls;
    expect(second[0].commandId).not.toBe(first[0].commandId);
    expect(second[0].expected).toEqual({ state: 'REVIEW_1', version: 7 });
    expect(store().invocationId).toBe('inv-new');
  });

  it('发起推理冻结输入 revision；不再上送已废止的 supplementary_qa', async () => {
    submitCommandMock.mockResolvedValue({
      result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 5, data: {},
    });
    useWorkbenchStore.setState({ inputRevision: 7, frozenRevision: null });
    render(<Step3Review />);
    fireEvent.click(screen.getByTestId('trigger-inference'));

    await waitFor(() => expect(submitCommandMock).toHaveBeenCalledTimes(1));
    const args = submitCommandMock.mock.calls[0][0];
    expect(args.input.input_revision).toBe(7);
    expect(args.input.schema_version).toBe('workbench_input.v2');
    expect(args.input.supplementary_qa).toBeUndefined();
    expect(store().frozenRevision).toBe(7);
  });
});

it('封存轮次不允许修改或发起分析', () => {
  useWorkbenchStore.setState({ workflowId: 'wf-sealed', phase: 'idle', viewStep: null, viewRoundIndex: null, episodeRounds: [{ workflow_id: 'wf-sealed', round_index: 0, encounter_type: 'first_visit', sealed: true, archived_state: 'ARCHIVED_READONLY' }] });
  render(<Step3Review />);
  expect((screen.getByTitle('回到第一步修正') as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByTitle('回到四诊深化修正') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByTestId('trigger-inference')).toBeNull();
});

 it('待确认状态不重复徽标且事实值使用中文括号展示', () => {
  useWorkbenchStore.setState({ phase: 'awaiting', confirmedFacts: {
    '四诊.问诊.寒热': { status: 'observed', factVal: '恶寒发热.恶寒重发热轻' },
  } as never });
  render(<Step3Review />);
  expect(screen.getByText('恶寒发热（恶寒重发热轻）')).toBeTruthy();
  expect(screen.queryByText('待确认建议')).toBeNull();
});

 it('命令长请求未返回时先绑定准确的 run_started，不把预览写进结果槽', async () => {
  store().setConfirmedFact('四诊.问诊.睡眠', '入睡困难');
  let finish!: (response: any) => void;
  submitCommandMock.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<Step3Review />);
  fireEvent.click(screen.getByTestId('trigger-inference'));
  await waitFor(() => expect(submitCommandMock).toHaveBeenCalledTimes(1));
  const { workflowId, commandId } = submitCommandMock.mock.calls[0][0];
  const base = { schema: 'workbench.analysis.v1' as const, workflow_id: workflowId, command_id: commandId!, run_id: 'run-before-http', generation: 1, at_ms: 100 };
  await act(async () => {
    store().applyRunEvent({ ...base, seq: 1, event: 'run_started', payload: { state: 'preflight', started_at_ms: 100, stage_started_at_ms: 100 } });
    store().applyRunEvent({ ...base, seq: 2, event: 'reasoning_ready', payload: { inference: { syndrome: '测试' }, reasoning_version: 1 } });
  });
  expect(store().preview?.reasoning?.inference.syndrome).toBe('测试');
  expect(store().result).toBeNull();
  await act(async () => finish({ result: 'accepted', data: {} }));
  expect(store().activeRun?.run_id).toBe('run-before-http');
});

it('前门回执已失效时自动续签前门并无感重试发起推演', async () => {
  store().setConfirmedFact('四诊.问诊.寒热', '怕冷/畏寒');
  useWorkbenchStore.setState({ intakeRef: 'expired-intake-ref' });
  const preflightSpy = vi.spyOn(intakeApi, 'postPreflight').mockResolvedValueOnce({
    status: 200,
    body: { request_id: 'pf-refresh', status: 'allow', intake_ref: 'fresh-intake-ref' },
  });
  submitCommandMock
    .mockResolvedValueOnce({
      result: 'rejected',
      code: 'stale_context',
      message: '前门回执已失效',
      current_state: 'DRAFT',
      current_version: 2,
    })
    .mockResolvedValueOnce({
      result: 'accepted',
      current_state: 'RUNNING',
      current_version: 3,
      invocation_id: 'inv-fresh',
      data: {},
    });

  render(<Step3Review />);
  fireEvent.click(screen.getByTestId('trigger-inference'));

  await waitFor(() => expect(submitCommandMock).toHaveBeenCalledTimes(2));
  expect(preflightSpy).toHaveBeenCalledTimes(1);
  expect(submitCommandMock.mock.calls[1][0].input.intake_ref).toBe('fresh-intake-ref');
  expect(submitCommandMock.mock.calls[1][0].expected).toEqual({ state: 'DRAFT', version: 2 });
  expect(store().intakeRef).toBe('fresh-intake-ref');
  expect(store().error).toBeNull();
  expect(store().phase).toBe('running');
});

it('自动续签前门若触发急症红旗必须硬停拦截，不得绕过安全门', async () => {
  store().setConfirmedFact('四诊.问诊.寒热', '怕冷/畏寒');
  useWorkbenchStore.setState({ intakeRef: 'expired-intake-ref', hardStop: null });
  vi.spyOn(intakeApi, 'postPreflight').mockResolvedValueOnce({
    status: 200,
    body: { request_id: 'pf-stop', status: 'blocked', result: 'emergency_stop', reason: '疑似急性胸痛，请立即就医' },
  });
  submitCommandMock.mockResolvedValueOnce({
    result: 'rejected',
    code: 'stale_context',
    message: '前门回执已失效',
    current_state: 'DRAFT',
    current_version: 1,
  });

  render(<Step3Review />);
  fireEvent.click(screen.getByTestId('trigger-inference'));

  await waitFor(() => expect(store().hardStop?.message).toBe('疑似急性胸痛，请立即就医'));
  expect(submitCommandMock).toHaveBeenCalledTimes(1);
  expect(store().phase).toBe('idle');
});
