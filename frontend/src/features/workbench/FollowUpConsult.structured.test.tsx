// 组件单元层：第四步进入即生成结构化采集，不再以自由文本作为唯一入口。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FollowUpConsult from './FollowUpConsult';
import * as api from '../../api/feedback';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('../../api/feedback', async importOriginal => ({
  ...await importOriginal<typeof import('../../api/feedback')>(),
  feedbackAction: vi.fn(),
  sampleRequest: vi.fn(),
}));

const question: api.FollowUpQuestion = {
  question_id: 'q_overall',
  kind: 'single_choice',
  role: 'followup_outcome',
  text: '与上次相比，这次整体感觉有什么变化？',
  reason: '先判断病势进退，再决定后续核对重点。',
  fact_key: 'followup_overall_change',
  options: [
    { option_id: 'o_better', label: '明显好转', binding_kind: 'fact', fact_key: 'followup_overall_change', fact_val: '明显好转', fact_status: 'observed' },
    { option_id: 'o_same', label: '没有变化', binding_kind: 'fact', fact_key: 'followup_overall_change', fact_val: '没有变化', fact_status: 'observed' },
    { option_id: 'o_unknown', label: '说不清', binding_kind: 'fact', fact_key: 'followup_overall_change', fact_val: null, fact_status: 'unknown' },
  ],
};

const baseSession = {
  schema_version: 'feedback_session.v2',
  identity_fingerprint: '0'.repeat(64),
  feedback_session_id: 'fs_initial',
  workflow_id: 'wf_1',
  profile_id: 'p1',
  source_episode_id: 'ep1',
  source_note_id: null,
  target_episode_id: 'ep1',
  scope_choice: 'continue',
  status: 'open',
  version: 3,
  summary_version: 0,
  messages: [],
  candidate_changes: [],
  summary: null,
  execution_report: { medication_kind: 'main_formula', adherence: 'as_prescribed', actual_description: '按建议完成 3 剂' },
  execution_report_message_id: null,
  execution_report_version: 2,
  frozen_snapshot_id: null,
  run_id: null,
  created_at: 1,
  updated_at: 1,
  follow_up_stage: 'collecting',
  baseline_reference: {
    status: 'verified',
    recommendation_form: 'formula',
    prescription_name: '杏苏散加减',
    cpm_status: 'unavailable',
    cpm_recommendations: [],
  },
  baseline_confirmation: {},
  time_events: [],
  collection_answers: [],
  collection_version: 0,
  last_surface: null,
} as unknown as api.FeedbackSession;

const surface = {
  schema_version: 'follow_up_surface.v2' as const,
  generation_id: 'gen_initial',
  surface_mode: 'collecting' as const,
  session_version: 4,
  questions: [question],
  time_proposals: [],
  candidate_changes: [],
  text: '已根据上次主诉咳嗽与实际执行，生成本次核对问题。',
};

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useWorkbenchStore.setState({ captureCurrent: [], confirmedFacts: {} });
  useWorkbenchStore.setState({
    step: 1,
    phase: 'idle',
    workflowId: 'wf_source',
    profileId: 'p1',
    episodeId: 'ep1',
    result: null,
    review: null,
    decision: null,
    confirmMeta: null,
    backendDraft: null,
    generationId: null,
    agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
    encounterContext: { kind: 'first_visit', workflowId: 'wf_source' },
  });
  vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action) => {
    if (action === 'hydrate') return { session: baseSession } as never;
    if (action === 'assemble') {
      return {
        session: { ...baseSession, version: 4, status: 'summary_ready', last_surface: surface },
        surface,
      } as never;
    }
    throw new Error(`unexpected action ${action}`);
  });
});

afterEach(() => { cleanup(); });

describe('FollowUpConsult initial structured surface', () => {
  it('时间确认先写原话再写独立事件，不提交前次执行事件，失败原键重试', async () => {
    const prior = { event_id: 'prior-1', kind: 'execution_started', origin: 'prior_execution', precision: 'unknown', source_text: '开始时间记不清', source_message_id: null };
    let current = { ...baseSession, time_events: [prior], last_surface: surface } as unknown as api.FeedbackSession;
    let fail = true;
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      if (action === 'hydrate') return { session: current } as never;
      if (action === 'messages') {
        const request = body as { message_id: string; text: string };
        current = { ...current, version: current.version + 1, messages: [...current.messages, { message_id: request.message_id, text: request.text, role: 'operator', recorded_at: 1 }] };
        return { session: current } as never;
      }
      if (action === 'time-events') {
        if (fail) { fail = false; throw new Error('时间保存超时'); }
        current = { ...current, version: current.version + 1, time_events: [prior as unknown as api.OperatorTimeEvent, ...(body as { events: api.OperatorTimeEvent[] }).events] };
        return { session: current } as never;
      }
      throw new Error(`unexpected ${action}`);
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    await screen.findByText('与上次相比，这次整体感觉有什么变化？');
    fireEvent.change(screen.getByLabelText('时间经过（保留原话）'), { target: { value: '昨天夜里出现咳嗽' } });
    fireEvent.change(screen.getByLabelText('时间精度'), { target: { value: 'day' } });
    fireEvent.change(screen.getByLabelText('发生日期'), { target: { value: '2026-11-29' } });
    fireEvent.click(screen.getByText('确认并保存时间'));
    await screen.findByText('时间保存超时');
    fireEvent.click(screen.getByText('重试保存'));
    await screen.findByText('已保存本次时间记录。');
    const writes = vi.mocked(api.feedbackAction).mock.calls.filter(([, action]) => action === 'time-events');
    expect(writes).toHaveLength(2);
    expect(JSON.stringify(writes[0][2])).toBe(JSON.stringify(writes[1][2]));
    const events = (writes[0][2] as { events: Record<string, unknown>[] }).events;
    expect(events[0].timezone_offset_minutes === -new Date('2026-11-29T12:00').getTimezoneOffset()).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'symptom_occurred', precision: 'day', local_date: '2026-11-29', occurred_at: null, source_text: '昨天夜里出现咳嗽' });
    expect(Object.keys(events[0]).sort()).toEqual(['event_id', 'kind', 'precision', 'occurred_at', 'local_date', 'timezone_offset_minutes', 'source_text', 'source_message_id', 'normalization', 'proposal_id'].sort());
    expect(events[0]).not.toHaveProperty('confirmed_at');
    expect(current.time_events?.[0]).toEqual(prior);
    expect(vi.mocked(api.feedbackAction).mock.calls.filter(([, action]) => action === 'messages')).toHaveLength(1);
  });
  it('固定四诊写入事实状态并在重新挂载后恢复选择和核对答案', async () => {
    const view = render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    fireEvent.click(await screen.findByText('明显好转'));
    fireEvent.click(screen.getByText('淡白'));
    await waitFor(() => expect(useWorkbenchStore.getState().confirmedFacts['四诊.望诊.舌象.舌质.颜色']?.factVal).toBe('淡白'));
    view.unmount();
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    expect((await screen.findByText('明显好转')).closest('button')?.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^淡白$/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('进入第四步即请求 UI agent 生成本次核对问题，并渲染可选项', async () => {
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);

    await waitFor(() => expect(vi.mocked(api.feedbackAction)).toHaveBeenCalledWith(
      'fs_initial', 'assemble', expect.objectContaining({ surface_mode: 'collecting' }),
    ));
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    expect(screen.getByText('明显好转')).toBeTruthy();
    expect(screen.getByText('没有变化')).toBeTruthy();
    expect(screen.getByText('说不清')).toBeTruthy();
    expect(screen.getByText('已根据上次主诉咳嗽与实际执行，生成本次核对问题。')).toBeTruthy();
    expect(screen.queryByText(/请描述现在最困扰的问题/)).toBeNull();
    expect(screen.queryByPlaceholderText(/请描述现在最困扰的问题/)).toBeNull();
  });

  it('发起复诊后仍停留第四步，并启动右栏可观测的复诊推演', async () => {
    const operatorMessage = {
      message_id: 'm-operator', role: 'operator' as const,
      text: '本次复诊核对：本次变化：明显好转', recorded_at: 10,
    };
    let version = 4;
    let messages: Array<typeof operatorMessage> = [];
    let savedMessageText = '';
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const surfaceMode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') {
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'assemble' && surfaceMode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') {
        return {
          session: { ...baseSession, version, messages, last_surface: surface },
          surface,
        } as never;
      }
      if (action === 'answers') {
        version = 5;
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'messages') {
        version = 6;
        savedMessageText = String((body as { text?: string } | undefined)?.text || '');
        messages = [operatorMessage];
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'freeze') {
        return {
          version: 7,
          frozen_input: {
            input_snapshot_id: 'snap-followup', workflow_id: 'wf-followup',
            episode_id: 'ep1', receipt: { receipt_id: 'receipt-followup' },
            fact_envelope_hash: 'hash-followup',
          },
        } as never;
      }
      throw new Error(`unexpected action ${action}`);
    });
    vi.mocked(api.sampleRequest).mockResolvedValue({
      result: 'accepted', workflow_id: 'wf-followup',
      current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 7,
    } as never);

    useWorkbenchStore.getState().enterFollowUpSession({
      profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1',
      feedbackSessionId: 'fs_initial',
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);

    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByTestId('followup-start-analysis'));

    await waitFor(() => expect(api.sampleRequest).toHaveBeenCalledWith(
      '/workbench/command', expect.objectContaining({
        profile_id: 'p1', episode_id: 'ep1', workflow_id: 'wf-followup', encounter_type: 'follow_up',
        expected_state: 'DRAFT', expected_version: 7,
        frozen_input_ref: { input_snapshot_id: 'snap-followup', confirmation_receipt_id: 'receipt-followup', fact_envelope_hash: 'hash-followup' },
      }), 'POST', true,
    ));
    expect(savedMessageText).toBe('本次复诊核对：本次变化：明显好转');
    await waitFor(() => expect(useWorkbenchStore.getState().step).toBe(4));
    const state = useWorkbenchStore.getState();
    expect(state.workflowId).toBe('wf-followup');
    expect(state.phase).toBe('running');
    expect(state.encounterContext).toMatchObject({
      kind: 'follow_up', stage: 'analyze', workflowId: 'wf-followup', sourceWorkflowId: 'wf_1',
    });
    expect(screen.getByTestId('followup-analysis-status')).toBeTruthy();
    expect(screen.getByText('本次复诊推演进行中')).toBeTruthy();
    useWorkbenchStore.getState().setPhase('closed');
    await waitFor(() => expect(screen.queryByText('分析已受理，正在进入本次复诊推演。')).toBeNull());
  });

  it('复诊命令未受理时回退运行态，恢复采集可操作而不卡在受理中', async () => {
    const operatorMessage = { message_id: 'm1', role: 'operator' as const, text: '本次复诊核对：明显好转', recorded_at: 1 };
    let version = 4;
    let messages: Array<typeof operatorMessage> = [];
    let savedMessageText = '';
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const surfaceMode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: { ...baseSession, version, messages } } as never;
      if (action === 'assemble' && surfaceMode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') {
        return { session: { ...baseSession, version, messages, last_surface: surface }, surface } as never;
      }
      if (action === 'answers') {
        version = 5;
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'messages') {
        version = 6;
        messages = [operatorMessage];
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'freeze') {
        return { version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-followup', episode_id: 'ep1', receipt: { receipt_id: 'r' }, fact_envelope_hash: 'h' } } as never;
      }
      throw new Error(`unexpected action ${action}`);
    });
    vi.mocked(api.sampleRequest).mockRejectedValue(new Error('analysis rejected'));

    useWorkbenchStore.getState().enterFollowUpSession({
      profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1',
      feedbackSessionId: 'fs_initial',
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);

    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByTestId('followup-start-analysis'));

    await waitFor(() => expect(useWorkbenchStore.getState().phase).toBe('idle'));
    expect(screen.queryByTestId('followup-analysis-status')).toBeNull();
    expect(screen.getByText('复诊分析未受理')).toBeTruthy();
    expect(screen.queryByText('分析已受理，正在进入本次复诊推演。')).toBeNull();
  });

  it('放弃保存失败的可选时间记录后可继续发起复诊分析', async () => {
    const operatorMessage = { message_id: 'm1', role: 'operator' as const, text: '本次复诊核对：明显好转', recorded_at: 1 };
    let version = 4;
    let messages: Array<typeof operatorMessage> = [];
    let savedMessageText = '';
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const surfaceMode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: { ...baseSession, version, messages } } as never;
      if (action === 'assemble' && surfaceMode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') {
        return { session: { ...baseSession, version, messages, last_surface: surface }, surface } as never;
      }
      if (action === 'answers') {
        version = 5;
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'messages') {
        version = 6;
        messages = [operatorMessage];
        return { session: { ...baseSession, version, messages } } as never;
      }
      if (action === 'time-events') throw new Error('时间保存超时');
      if (action === 'freeze') {
        return { version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-followup', episode_id: 'ep1', receipt: { receipt_id: 'r' }, fact_envelope_hash: 'h' } } as never;
      }
      throw new Error(`unexpected action ${action}`);
    });
    vi.mocked(api.sampleRequest).mockRejectedValue(new Error('analysis rejected'));

    useWorkbenchStore.getState().enterFollowUpSession({
      profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1',
      feedbackSessionId: 'fs_initial',
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);

    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.change(screen.getByLabelText('时间经过（保留原话）'), { target: { value: '昨晚开始不适' } });
    fireEvent.click(screen.getByText('确认并保存时间'));
    await screen.findByText('重试保存');
    fireEvent.click(screen.getByText('放弃本条可选记录'));
    expect((screen.getByLabelText('时间经过（保留原话）') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByText('重试保存')).toBeNull();
    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    await waitFor(() => expect(api.sampleRequest).toHaveBeenCalled());
    await screen.findByText('复诊分析未受理');
  });

  it('点击发起即进入三席运行态，不等命令返回（E12）', async () => {
    const operatorMessage = { message_id: 'm1', role: 'operator' as const, text: '本次复诊核对：明显好转', recorded_at: 1 };
    let version = 4;
    let messages: Array<typeof operatorMessage> = [];
    let releaseFreeze: (value: never) => void = () => {};
    const freezeGate = new Promise<never>(resolve => { releaseFreeze = resolve; });
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const surfaceMode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: { ...baseSession, version, messages } } as never;
      if (action === 'assemble' && surfaceMode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') {
        return { session: { ...baseSession, version, messages, last_surface: surface }, surface } as never;
      }
      if (action === 'answers') { version = 5; return { session: { ...baseSession, version, messages } } as never; }
      if (action === 'messages') { version = 6; messages = [operatorMessage]; return { session: { ...baseSession, version, messages } } as never; }
      if (action === 'freeze') return freezeGate;
      throw new Error(`unexpected action ${action}`);
    });
    useWorkbenchStore.getState().enterFollowUpSession({
      profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1', feedbackSessionId: 'fs_initial',
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByTestId('followup-start-analysis'));

    await waitFor(() => expect(useWorkbenchStore.getState().phase).toBe('running'));
    expect(useWorkbenchStore.getState().agents).toEqual({ intake: 'run', reasoning: 'wait', review: 'wait' });
    expect(api.sampleRequest).not.toHaveBeenCalled();
    releaseFreeze({ version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-followup', episode_id: 'ep1', receipt: { receipt_id: 'r' }, fact_envelope_hash: 'h' } } as never);
    await waitFor(() => expect(api.sampleRequest).toHaveBeenCalled());
  });

  it('安全题否定选项不提示拦截，阳性选项给出可见安全提示（ENG-OP-009）', async () => {
    const safety: api.FollowUpQuestion = {
      question_id: 'q_safety', kind: 'single_choice', role: 'safety',
      text: '目前是否有以下急性症状？', reason: '前门安全核对。', fact_key: 'followup_safety',
      options: [
        { option_id: 's_neg', label: '均无上述情况（无咯血、无高热）', binding_kind: 'fact', fact_key: 'followup_safety', fact_val: '均无', fact_status: 'denied' },
        { option_id: 's_pos', label: '当前咯血', binding_kind: 'fact', fact_key: 'followup_safety', fact_val: '当前咯血', fact_status: 'observed' },
      ],
    };
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action) => {
      if (action === 'hydrate') return { session: baseSession } as never;
      return { session: { ...baseSession, last_surface: { ...surface, questions: [safety] } }, surface: { ...surface, questions: [safety] } } as never;
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    expect(await screen.findByText('目前是否有以下急性症状？')).toBeTruthy();
    fireEvent.click(screen.getByText('均无上述情况（无咯血、无高热）'));
    expect(screen.queryByTestId('safety-selection-warning')).toBeNull();
    fireEvent.click(screen.getByText('当前咯血'));
    expect(screen.getByTestId('safety-selection-warning')).toBeTruthy();
  });

  it('执行报告带时间一致性提示时在核对摘要中可见（ENG-OP-021）', async () => {
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action) => {
      if (action === 'hydrate') {
        const report = { ...(baseSession.execution_report as Record<string, unknown>), coherence_warning: '开始服用时间早于建议生成时间，请核对。' };
        return { session: { ...baseSession, execution_report: report } } as never;
      }
      return { session: baseSession, surface: { ...surface, questions: [] } } as never;
    });
    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_initial" />);
    const warning = await screen.findByTestId('prior-execution-coherence-warning');
    expect(warning.textContent).toContain('开始服用时间早于建议生成时间');
  });
});
