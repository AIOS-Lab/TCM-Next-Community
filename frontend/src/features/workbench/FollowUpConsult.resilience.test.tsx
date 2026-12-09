// 组件单元层：复诊并发与残缺回执（施工指令包 C4）。
// 证明对象：极速双击只发一次请求；残缺 frozenRef 不发请求且给出可读错误；
// 重新读取失败时清除旧成功通知并显示失败。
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
  question_id: 'q_overall', kind: 'single_choice', role: 'followup_outcome',
  text: '与上次相比，这次整体感觉有什么变化？', reason: '先判断病势进退。',
  fact_key: '复诊.总体变化',
  options: [
    { option_id: 'o_better', label: '明显好转', binding_kind: 'fact', fact_key: '复诊.总体变化', fact_val: '明显好转', fact_status: 'observed' },
    { option_id: 'o_same', label: '没有变化', binding_kind: 'fact', fact_key: '复诊.总体变化', fact_val: '没有变化', fact_status: 'observed' },
  ],
};

const surface: api.FollowUpSurface = {
  schema_version: 'follow_up_surface.v2', generation_id: 'gen_1', surface_mode: 'collecting',
  session_version: 4, questions: [question], time_proposals: [], candidate_changes: [], text: '本次核对说明',
};

const baseSession = {
  schema_version: 'feedback_session.v2', identity_fingerprint: '0'.repeat(64),
  feedback_session_id: 'fs_r', workflow_id: 'wf_1', profile_id: 'p1',
  source_episode_id: 'ep1', source_note_id: null, target_episode_id: 'ep1',
  scope_choice: 'continue', status: 'summary_ready', version: 4, summary_version: 1,
  messages: [{ message_id: 'm1', role: 'operator', text: '本次复诊核对：明显好转', recorded_at: 1 }],
  candidate_changes: [], summary: { text: '已核对', summary_version: 1, generated_at: 1 },
  execution_report: { medication_kind: 'main_formula', adherence: 'as_prescribed', actual_description: '按建议完成 3 剂' },
  execution_report_message_id: null, execution_report_version: 2,
  frozen_snapshot_id: null, run_id: null, created_at: 1, updated_at: 1,
  follow_up_stage: 'collecting',
  baseline_reference: { status: 'verified', recommendation_form: 'formula', prescription_name: '桑杏汤加减', cpm_status: 'unavailable', cpm_recommendations: [] },
  baseline_confirmation: {}, time_events: [], collection_answers: [], collection_version: 1,
  last_surface: surface,
} as unknown as api.FeedbackSession;

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useWorkbenchStore.setState({
    step: 4, phase: 'idle', workflowId: 'wf_1', profileId: 'p1', episodeId: 'ep1',
    captureCurrent: [], confirmedFacts: {},
    result: null, review: null, decision: null, confirmMeta: null, backendDraft: null,
    generationId: null, agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
    encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1', feedbackSessionId: 'fs_r', stage: 'collect', workflowId: 'wf_1' },
  });
});

afterEach(() => { cleanup(); });

const mountReady = () => {
  render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_r" />);
};

describe('FollowUpConsult 并发与残缺回执', () => {
  it('极速双击只产生一次分析请求（在途锁）', async () => {
    let releaseFreeze: (value: never) => void = () => {};
    const gate = new Promise<never>(resolve => { releaseFreeze = resolve; });
    let freezeCalls = 0;
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const mode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: baseSession } as never;
      if (action === 'assemble' && mode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') return { session: baseSession, surface } as never;
      if (action === 'answers') return { session: baseSession } as never;
      if (action === 'messages') return { session: baseSession } as never;
      if (action === 'freeze') { freezeCalls += 1; return gate; }
      throw new Error(`unexpected ${action}`);
    });
    vi.mocked(api.sampleRequest).mockResolvedValue({ result: 'accepted', workflow_id: 'wf-2' } as never);

    mountReady();
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    const start = screen.getByTestId('followup-start-analysis');
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(freezeCalls).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(freezeCalls).toBe(1);
    releaseFreeze({ version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-2', episode_id: 'ep1', receipt: { receipt_id: 'r' }, fact_envelope_hash: 'h' } } as never);
    await waitFor(() => expect(api.sampleRequest).toHaveBeenCalledTimes(1));
  });

  it('冻结回执残缺时不发起请求并给出可读错误（C4）', async () => {
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const mode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: baseSession } as never;
      if (action === 'assemble' && mode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') return { session: baseSession, surface } as never;
      if (action === 'answers') return { session: baseSession } as never;
      if (action === 'messages') return { session: baseSession } as never;
      if (action === 'freeze') {
        return { version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-2', episode_id: 'ep1', receipt: {}, fact_envelope_hash: '' } } as never;
      }
      throw new Error(`unexpected ${action}`);
    });

    mountReady();
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    expect(await screen.findByText(/冻结回执不完整/)).toBeTruthy();
    expect(api.sampleRequest).not.toHaveBeenCalled();
    // 失败后必须退出运行态，允许重试而不是永久 running。
    await waitFor(() => expect(useWorkbenchStore.getState().phase).toBe('idle'));
  });

  it('重新读取失败时清除旧成功通知并显示失败（C4）', async () => {
    let hydrateCalls = 0;
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action) => {
      if (action === 'hydrate') {
        hydrateCalls += 1;
        if (hydrateCalls === 1) return { session: baseSession } as never;
        throw new Error('重新读取失败');
      }
      if (action === 'answers') return { session: baseSession } as never;
      return { session: baseSession, surface } as never;
    });
    mountReady();
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByText('保存本次核对'));
    expect(await screen.findByText('重新读取失败')).toBeTruthy();
    expect(screen.queryByText('已记录本次核对答案。')).toBeNull();
  });

  it('第四步固定四诊写入 fixed_facts 并在 freeze/command 失败后原键续办', async () => {
    const emptySurface = { ...surface, questions: [] };
    let currentSession = { ...baseSession, last_surface: emptySurface, messages: [] as typeof baseSession.messages };
    const answerPayloads: Array<Record<string, unknown>> = [];
    const messagePayloads: Array<Record<string, unknown>> = [];
    const freezeCommands: string[] = [];
    const promoteCommands: string[] = [];
    let freezeAttempts = 0;
    let promoteAttempts = 0;
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const mode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: currentSession } as never;
      if (action === 'assemble' && mode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') return { session: currentSession, surface: emptySurface } as never;
      if (action === 'answers') {
        answerPayloads.push(body as Record<string, unknown>);
        return { session: currentSession } as never;
      }
      if (action === 'messages') {
        messagePayloads.push(body as Record<string, unknown>);
        currentSession = { ...currentSession, messages: [{ message_id: 'm2', role: 'operator', text: (body as { text: string }).text, recorded_at: 2 }] };
        return { session: currentSession } as never;
      }
      if (action === 'freeze') {
        freezeAttempts += 1;
        freezeCommands.push(String((body as { command_id?: string }).command_id));
        if (freezeAttempts === 1) throw new Error('冻结响应丢失');
        return { version: 7, frozen_input: { input_snapshot_id: 's1', workflow_id: 'wf-2', episode_id: 'ep1', receipt: { receipt_id: 'r1' }, fact_envelope_hash: 'h1' } } as never;
      }
      throw new Error(`unexpected ${action}`);
    });
    vi.mocked(api.sampleRequest).mockImplementation(async (_path, body) => {
      promoteAttempts += 1;
      promoteCommands.push(String((body as { command_id?: string }).command_id));
      if (promoteAttempts === 1) throw new Error('受理响应超时');
      return {
        result: 'accepted', workflow_id: 'wf-2', invocation_id: 'inv-fu',
        current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 8,
        data: { awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION', inference: { prescription_name: '桑杏汤加减', herbs: [] }, review: { decision: 'pass' } },
      } as never;
    });

    useWorkbenchStore.getState().setConfirmedFact('四诊.望诊.舌象.舌质.颜色', '淡白');
    useWorkbenchStore.getState().setUnknownFact('四诊.问诊.寒热');
    useWorkbenchStore.getState().declareUnchecked('四诊.切诊.脉象.脉位');
    mountReady();
    expect(await screen.findByText(/当前没有可用的核对问题/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    expect(await screen.findByText('冻结响应丢失')).toBeTruthy();
    expect(answerPayloads).toHaveLength(1);
    expect(answerPayloads[0].fixed_facts).toEqual([
      { fact_key: '四诊.望诊.舌象.舌质.颜色', status: 'observed', value: '淡白' },
      { fact_key: '四诊.问诊.寒热', status: 'unknown', value: null },
      { fact_key: '四诊.切诊.脉象.脉位', status: 'unobserved', value: null },
    ]);
    expect(String(messagePayloads[0].text)).toContain('舌质颜色：淡白');
    expect(String(messagePayloads[0].text)).not.toContain('无法判断');
    expect(String(messagePayloads[0].text)).not.toContain('未查');

    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    expect(await screen.findByText('等待服务响应超时，当前输入已保留，请先查看结果再重试。')).toBeTruthy();
    expect(freezeCommands).toHaveLength(2);
    expect(freezeCommands[1]).toBe(freezeCommands[0]);
    expect(answerPayloads).toHaveLength(1);

    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    await waitFor(() => expect(promoteCommands).toHaveLength(2));
    expect(promoteCommands[1]).toBe(promoteCommands[0]);
    expect(freezeCommands).toHaveLength(2);
    await waitFor(() => expect(useWorkbenchStore.getState().invocationId).toBe('inv-fu'));
    expect(useWorkbenchStore.getState().phase).toBe('awaiting');
  });

  it('初始问题生成失败后，发起分析自动补建 generationId 并将固定四诊写入 fixed_facts', async () => {
    let currentSession: api.FeedbackSession = { ...baseSession, last_surface: null, messages: [] };
    let assembleCount = 0;
    const answerPayloads: Array<Record<string, unknown>> = [];
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const mode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      if (action === 'hydrate') return { session: currentSession } as never;
      if (action === 'assemble' && mode === 'collecting') {
        assembleCount += 1;
        if (assembleCount === 1) throw new Error('初始问题生成超时');
        const emptySurface = { ...surface, generation_id: 'gen_recovered', questions: [] };
        currentSession = { ...currentSession, last_surface: emptySurface };
        return { session: currentSession, surface: emptySurface } as never;
      }
      if (action === 'assemble' && mode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true, chief_complaint_binding: { message_id: 'm3', source_snippet: (currentSession.messages[0]?.text || ''), confirmed: true } } } as never;
      }
      if (action === 'answers') {
        answerPayloads.push(body as Record<string, unknown>);
        return { session: currentSession } as never;
      }
      if (action === 'messages') {
        currentSession = { ...currentSession, messages: [{ message_id: 'm3', role: 'operator', text: (body as { text: string }).text, recorded_at: 3 }] };
        return { session: currentSession } as never;
      }
      if (action === 'freeze') {
        return { version: 7, frozen_input: { input_snapshot_id: 's3', workflow_id: 'wf-3', episode_id: 'ep1', receipt: { receipt_id: 'r3' }, fact_envelope_hash: 'h3' } } as never;
      }
      throw new Error(`unexpected ${action}`);
    });
    vi.mocked(api.sampleRequest).mockResolvedValue({ result: 'accepted', workflow_id: 'wf-3' } as never);

    useWorkbenchStore.getState().setConfirmedFact('四诊.望诊.舌象.舌质.颜色', '红');
    mountReady();
    expect(await screen.findByText('等待服务响应超时，当前输入已保留，请先查看结果再重试。')).toBeTruthy();

    fireEvent.click(screen.getByTestId('followup-start-analysis'));
    await waitFor(() => expect(answerPayloads).toHaveLength(1));
    expect(answerPayloads[0].generation_id).toBe('gen_recovered');
    expect(answerPayloads[0].fixed_facts).toEqual([
      { fact_key: '四诊.望诊.舌象.舌质.颜色', status: 'observed', value: '红' },
    ]);
  });
});
