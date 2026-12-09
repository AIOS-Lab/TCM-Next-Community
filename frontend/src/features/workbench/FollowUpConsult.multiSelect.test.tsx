// 组件单元层：复诊第四步多选（ADR-SUP-2026-11-20 §1.1）。
// 证明对象：多选可同时保留多个选项、第三态与具体选项互斥、旧题按单选兼容、
// 摘要包含全部已选项、未答仍不能发起。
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

const multiQuestion: api.FollowUpQuestion = {
  question_id: 'q_new_symptoms', question_type: 'multi_select', kind: 'single_choice',
  role: 'differentiation', text: '本次新出现了哪些情况？（可多选）', reason: '新发症状需要逐项核对',
  options: [
    { option_id: 'sputum', label: '痰微黄', binding_kind: 'fact', fact_key: '四诊.问诊.咳嗽.痰质', fact_val: '咳吐黄稠痰', fact_status: 'observed' },
    { option_id: 'night', label: '夜间咳甚', binding_kind: 'fact', fact_key: '四诊.问诊.咳嗽.时段', fact_val: '夜间咳甚', fact_status: 'observed' },
    { option_id: 'none', label: '以上都没有', binding_kind: 'fact', fact_key: '复诊.新发症状', fact_val: '无', fact_status: 'denied' },
    { option_id: 'unsure', label: '不确定', binding_kind: 'fact', fact_key: '复诊.新发症状', fact_val: null, fact_status: 'unknown' },
  ],
};

const singleQuestion: api.FollowUpQuestion = {
  question_id: 'q_overall', kind: 'single_choice', role: 'followup_outcome',
  text: '与上次相比，这次整体感觉有什么变化？', reason: '先判断病势进退。',
  fact_key: '复诊.总体变化',
  options: [
    { option_id: 'o_better', label: '明显好转', binding_kind: 'fact', fact_key: '复诊.总体变化', fact_val: '明显好转', fact_status: 'observed' },
    { option_id: 'o_same', label: '没有变化', binding_kind: 'fact', fact_key: '复诊.总体变化', fact_val: '没有变化', fact_status: 'observed' },
  ],
};

const baseSession = {
  schema_version: 'feedback_session.v2', identity_fingerprint: '0'.repeat(64),
  feedback_session_id: 'fs_multi', workflow_id: 'wf_1', profile_id: 'p1',
  source_episode_id: 'ep1', source_note_id: null, target_episode_id: 'ep1',
  scope_choice: 'continue', status: 'open', version: 3, summary_version: 0,
  messages: [], candidate_changes: [], summary: null,
  execution_report: { medication_kind: 'main_formula', adherence: 'as_prescribed', actual_description: '按建议完成 3 剂' },
  execution_report_message_id: null, execution_report_version: 2,
  frozen_snapshot_id: null, run_id: null, created_at: 1, updated_at: 1,
  follow_up_stage: 'collecting',
  baseline_reference: { status: 'verified', recommendation_form: 'formula', prescription_name: '桑杏汤加减', cpm_status: 'unavailable', cpm_recommendations: [] },
  baseline_confirmation: {}, time_events: [], collection_answers: [], collection_version: 0,
  last_surface: null,
} as unknown as api.FeedbackSession;

const mountWith = (questions: api.FollowUpQuestion[], answers: unknown[] = []) => {
  const nextSurface = {
    schema_version: 'follow_up_surface.v2', generation_id: 'gen_multi', surface_mode: 'collecting',
    session_version: 4, questions, time_proposals: [], candidate_changes: [], text: '本次核对说明',
  };
  vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action) => {
    const session = { ...baseSession, collection_answers: answers, last_surface: nextSurface };
    if (action === 'hydrate') return { session } as never;
    return { session: { ...session, version: 4 }, surface: nextSurface } as never;
  });
  render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_multi" />);
};

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useWorkbenchStore.setState({
    step: 4, phase: 'idle', workflowId: 'wf_1', profileId: 'p1', episodeId: 'ep1',
    result: null, review: null, decision: null, confirmMeta: null, backendDraft: null,
    generationId: null, agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
    encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf_1', feedbackSessionId: 'fs_multi', stage: 'collect', workflowId: 'wf_1' },
  });
});

afterEach(() => { cleanup(); });

describe('FollowUpConsult multi_select', () => {
  it('多选可同时保留两个选项，第三态与具体选项互斥', async () => {
    mountWith([multiQuestion]);
    expect(await screen.findByText('本次新出现了哪些情况？（可多选）')).toBeTruthy();
    expect(screen.getByTestId('followup-multi-badge-q_new_symptoms')).toBeTruthy();

    fireEvent.click(screen.getByText('痰微黄'));
    fireEvent.click(screen.getByText('夜间咳甚'));
    expect(screen.getByText('痰微黄').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('夜间咳甚').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByText('不确定'));
    expect(screen.getByText('不确定').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('痰微黄').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('夜间咳甚').getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByText('痰微黄'));
    expect(screen.getByText('不确定').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('痰微黄').getAttribute('aria-pressed')).toBe('true');
  });

  it('整体否定选项与具体选项互斥（多选）', async () => {
    mountWith([multiQuestion]);
    expect(await screen.findByText('本次新出现了哪些情况？（可多选）')).toBeTruthy();
    fireEvent.click(screen.getByText('痰微黄'));
    fireEvent.click(screen.getByText('以上都没有'));
    expect(screen.getByText('以上都没有').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('痰微黄').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByText('夜间咳甚'));
    expect(screen.getByText('以上都没有').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('夜间咳甚').getAttribute('aria-pressed')).toBe('true');
  });

  it('旧问题缺 question_type 时按单选兼容：选中第二项替换第一项', async () => {
    mountWith([singleQuestion]);
    expect(await screen.findByText('与上次相比，这次整体感觉有什么变化？')).toBeTruthy();
    expect(screen.queryByTestId('followup-multi-badge-q_overall')).toBeNull();
    fireEvent.click(screen.getByText('明显好转'));
    fireEvent.click(screen.getByText('没有变化'));
    expect(screen.getByText('明显好转').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('没有变化').getAttribute('aria-pressed')).toBe('true');
  });

  it('恢复已答多选时按题目顺序回填全部选项', async () => {
    mountWith([multiQuestion], [
      { answer_id: 'a1', question_id: 'q_new_symptoms', generation_id: 'gen_multi', binding_kind: 'fact', option_ids: ['night'] },
      { answer_id: 'a2', question_id: 'q_new_symptoms', generation_id: 'gen_multi', binding_kind: 'fact', option_ids: ['sputum'] },
    ]);
    expect(await screen.findByText('本次新出现了哪些情况？（可多选）')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('痰微黄').getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByText('夜间咳甚').getAttribute('aria-pressed')).toBe('true');
  });

  it('多选未作答时不能发起（未答仍阻塞）', async () => {
    mountWith([multiQuestion]);
    expect(await screen.findByText('本次新出现了哪些情况？（可多选）')).toBeTruthy();
    const start = screen.getByTestId('followup-start-analysis') as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByText('痰微黄'));
    await waitFor(() => expect((screen.getByTestId('followup-start-analysis') as HTMLButtonElement).disabled).toBe(false));
  });

  it('多选摘要包含全部已选项且按题目顺序拼接', async () => {
    const operatorMessage = { message_id: 'm1', role: 'operator' as const, text: '摘要占位', recorded_at: 1 };
    let version = 4;
    let messages: Array<typeof operatorMessage> = [];
    let savedMessageText = '';
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      const surfaceMode = (body as { surface_mode?: string } | undefined)?.surface_mode;
      const nextSurface = {
        schema_version: 'follow_up_surface.v2', generation_id: 'gen_multi', surface_mode: 'collecting',
        session_version: 4, questions: [multiQuestion], time_proposals: [], candidate_changes: [], text: '本次核对说明',
      };
      if (action === 'hydrate') {
        return { session: { ...baseSession, version, messages, last_surface: nextSurface } } as never;
      }
      if (action === 'assemble' && surfaceMode === 'final_review') {
        return { final_review: { blockers: [], ready_for_freeze: true } } as never;
      }
      if (action === 'assemble') {
        return { session: { ...baseSession, version, messages, last_surface: nextSurface }, surface: nextSurface } as never;
      }
      if (action === 'answers') {
        version = 5;
        return { session: { ...baseSession, version, messages, last_surface: nextSurface } } as never;
      }
      if (action === 'messages') {
        version = 6;
        savedMessageText = String((body as { text?: string } | undefined)?.text || '');
        messages = [operatorMessage];
        return { session: { ...baseSession, version, messages, last_surface: nextSurface } } as never;
      }
      if (action === 'freeze') {
        return { version: 7, frozen_input: { input_snapshot_id: 's', workflow_id: 'wf-followup', episode_id: 'ep1', receipt: { receipt_id: 'r' }, fact_envelope_hash: 'h' } } as never;
      }
      throw new Error(`unexpected action ${action}`);
    });
    vi.mocked(api.sampleRequest).mockResolvedValue({ result: 'accepted', workflow_id: 'wf-followup' } as never);

    render(<FollowUpConsult profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf_1" feedbackSessionId="fs_multi" />);
    expect(await screen.findByText('本次新出现了哪些情况？（可多选）')).toBeTruthy();
    fireEvent.click(screen.getByText('夜间咳甚'));
    fireEvent.click(screen.getByText('痰微黄'));
    fireEvent.click(screen.getByTestId('followup-start-analysis'));

    await waitFor(() => expect(api.sampleRequest).toHaveBeenCalled());
    expect(savedMessageText).toContain('痰微黄、夜间咳甚');
  });
});
