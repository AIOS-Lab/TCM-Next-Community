// 组件单元层：验证复诊入口按建议默认值预填，网络边界使用替身。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FollowUpEntryStage from './FollowUpEntryStage';
import * as api from '../../api/feedback';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('../../api/feedback', async importOriginal => ({
  ...await importOriginal<typeof import('../../api/feedback')>(),
  getFollowUpReference: vi.fn(),
  createFollowUpSession: vi.fn(),
  feedbackAction: vi.fn(),
  savePriorExecution: vi.fn(),
}));

const verifiedFormula = {
  status: 'verified',
  recommendation_form: 'formula',
  recommendation_generated_at: 1794573235,
  suggested_course_days: 3,
  suggested_doses_text: '3 剂',
  suggested_frequency_text: '每日 2 次',
  confirmed_doses: 3,
  syndrome: '表寒里热证',
  prescription_name: '杏苏散加减',
  herbs: [{ name: '紫苏叶', dose_gram: 6 }],
  cpm_status: 'unavailable',
  cpm_recommendations: [],
} as unknown as api.FollowUpReference;

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  vi.mocked(api.getFollowUpReference).mockResolvedValue({ reference: verifiedFormula, reference_hash: 'hash' } as never);
  vi.mocked(api.createFollowUpSession).mockResolvedValue({
    session: { feedback_session_id: 'fs-entry', version: 1 } as never,
    version: 1,
  });
});

afterEach(() => { cleanup(); });

describe('FollowUpEntryStage defaults', () => {
  it('不预选实际使用、执行情况和服用方式', async () => {
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    expect((await screen.findByLabelText('实际使用') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('是否按建议执行') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('服用方式是否与建议一致') as HTMLSelectElement).value).toBe('');
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(api.createFollowUpSession).not.toHaveBeenCalled();
  });

  it('读取失败可原位重试，事件重试保留已填写内容', async () => {
    vi.mocked(api.getFollowUpReference).mockRejectedValueOnce(new Error('offline'));
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    fireEvent.click(await screen.findByTestId('followup-retry-btn'));
    const interval = await screen.findByLabelText('距今间隔') as HTMLInputElement;
    fireEvent.change(interval, { target: { value: '自己填写' } });
    fireEvent(window, new Event('tcm:followup-retry-reference'));
    await waitFor(() => expect(api.getFollowUpReference).toHaveBeenCalledTimes(3));
    expect((await screen.findByLabelText('距今间隔') as HTMLInputElement).value).toBe('自己填写');
  });

  it('按当前时间提供可编辑间隔，确认用药后辅助填写时间，未使用清空', async () => {
    vi.spyOn(Date, 'now').mockReturnValue((verifiedFormula.recommendation_generated_at! + 7 * 86400) * 1000);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    expect((await screen.findByLabelText('距今间隔') as HTMLInputElement).value).toBe('距上次建议约 7 天');
    expect(screen.getByText(/原建议生成：/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('实际使用'), { target: { value: 'main_formula' } });
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'partial' } });
    expect((screen.getByLabelText('开始时间（不记得可留空）') as HTMLInputElement).value).not.toBe('');
    expect((screen.getByLabelText('结束时间（不记得可留空）') as HTMLInputElement).value).not.toBe('');
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'unused' } });
    expect((screen.getByLabelText('开始时间（不记得可留空）') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('结束时间（不记得可留空）') as HTMLInputElement).value).toBe('');
    vi.restoreAllMocks();
  });

  it('缺少生成时间时明确提示未知', async () => {
    vi.mocked(api.getFollowUpReference).mockResolvedValueOnce({ reference: { ...verifiedFormula, recommendation_generated_at: null }, reference_hash: 'hash' } as never);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    expect(await screen.findByText(/原分析生成时间未知/)).toBeTruthy();
  });

  it('中成药方案的方剂区按中成药内容展示，不再把中药汤剂当作唯一建议', async () => {
    vi.mocked(api.getFollowUpReference).mockResolvedValue({
      reference: {
        ...verifiedFormula,
        recommendation_form: 'cpm',
        prescription_name: null,
        herbs: [],
        suggested_course_days: 5,
        suggested_doses_text: '5天',
        suggested_frequency_text: '每日 2 次',
        cpm_status: 'available',
        cpm_recommendations: [{
          name: '通宣理肺颗粒', specification: '每袋 9g', dosage: '每次 1 袋',
          frequency: '每日 2 次', course: '5天', relation: 'alternative',
        }],
      },
      reference_hash: 'hash',
    } as never);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);

    expect(await screen.findByText(/通宣理肺颗粒/)).toBeTruthy();
    expect(screen.getByText(/每次 1 袋 · 每日 2 次 · 疗程 5天/)).toBeTruthy();
    expect(screen.queryByText('参考方剂：')).toBeNull();
  });

  it('疗程未结束时不预填未来结束时间', async () => {
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    fireEvent.change(await screen.findByLabelText('实际使用'), { target: { value: 'main_formula' } });
    expect((screen.getByLabelText('结束时间（不记得可留空）') as HTMLInputElement).value).toBe('');
  });

  it('基准读取失败时不冒充“尚未归档”，改报读取失败', async () => {
    vi.mocked(api.getFollowUpReference).mockRejectedValueOnce(new Error('访问凭证已失效，请刷新页面后重试'));
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);

    expect(await screen.findByTestId('followup-entry-read-failed')).toBeTruthy();
    expect(screen.queryByText(/前次分析尚未形成可核验的归档记录/)).toBeNull();
  });

  it('进入复诊在途时连续点击只创建一个会话', async () => {
    vi.mocked(api.createFollowUpSession).mockReturnValueOnce(new Promise(() => {}) as never);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);

    const button = await screen.findByTestId('followup-enter-btn');
    fireEvent.change(screen.getByLabelText('实际使用'), { target: { value: 'none' } });
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'unused' } });
    fireEvent.change(screen.getByLabelText('服用方式是否与建议一致'), { target: { value: 'unknown' } });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(api.createFollowUpSession).toHaveBeenCalledTimes(1);
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
  it.each(['scope', 'baseline', 'prior_execution'])('%s 断网后重放原始版本和完整载荷', async (failedStep) => {
    const initial = { feedback_session_id: 'fs-entry', version: 1, scope_choice: null, baseline_confirmation: null, source_revision: null };
    let version = 1; let scope = false; let baseline = false; let failed = false;
    const requests: unknown[] = [];
    const state = () => ({ ...initial, version, scope_choice: scope ? 'continue' : null, baseline_confirmation: baseline ? {} : null });
    vi.mocked(api.createFollowUpSession).mockResolvedValue({ session: state(), version: 1 } as never);
    vi.mocked(api.feedbackAction).mockImplementation(async (_sid, action, body) => {
      if (action === 'hydrate') return { session: state() } as never;
      if (action === failedStep) requests.push(body);
      if (action === 'scope') scope = true;
      if (action === 'baseline') baseline = true;
      version++;
      if (action === failedStep && !failed) { failed = true; throw new Error('网络中断'); }
      return { session: state() } as never;
    });
    vi.mocked(api.savePriorExecution).mockImplementation(async (_sid, body) => {
      if (failedStep === 'prior_execution') requests.push(body);
      if (failedStep === 'prior_execution' && !failed) { failed = true; version++; throw new Error('网络中断'); }
      return { session: state(), execution_report: {}, time_events: [] } as never;
    });
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    fireEvent.change(await screen.findByLabelText('实际使用'), { target: { value: 'none' } });
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'unused' } });
    fireEvent.change(screen.getByLabelText('服用方式是否与建议一致'), { target: { value: 'unknown' } });
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    await screen.findByText('网络中断');
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toEqual(requests[0]);
  });

  it('第四步返回后恢复实际执行并保存修改，保留当前采集事实', async () => {
    const state = { feedback_session_id: 'fs-edit', version: 8, scope_choice: 'continue', baseline_confirmation: {}, source_revision: null,
      execution_report: { medication_kind: 'none', adherence: 'unused', timing_consistency: 'unknown', coherence_warning: '请核对时间' } };
    useWorkbenchStore.setState({ step: 3, phase: 'idle', viewStep: null, captureCurrent: [], confirmedFacts: {}, encounterContext: {
      kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf1', feedbackSessionId: 'fs-edit', stage: 'collect', workflowId: null,
    } });
    useWorkbenchStore.getState().setConfirmedFact('四诊.望诊.舌象.舌质.颜色', '淡白');
    vi.mocked(api.feedbackAction).mockResolvedValue({ session: state } as never);
    vi.mocked(api.savePriorExecution).mockResolvedValue({ session: { ...state, version: 9 }, execution_report: {}, time_events: [] } as never);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    expect(await screen.findByText('请核对时间')).toBeTruthy();
    expect((screen.getByLabelText('是否按建议执行') as HTMLSelectElement).value).toBe('unused');
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'partial' } });
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    await waitFor(() => expect(api.savePriorExecution).toHaveBeenCalled());
    await waitFor(() => expect(useWorkbenchStore.getState().step).toBe(4));
    expect(useWorkbenchStore.getState().confirmedFacts['四诊.望诊.舌象.舌质.颜色']?.factVal).toBe('淡白');
  });

  it('从 actual_medications 回填剂数与频次，并在互斥校验阻止后允许修正重提', async () => {
    const state = { feedback_session_id: 'fs-med', version: 8, scope_choice: 'continue', baseline_confirmation: {}, source_revision: null,
      execution_report: {
        medication_kind: 'main_formula', adherence: 'as_prescribed', timing_consistency: 'consistent',
        actual_medications: [{ name: null, kind: 'main_formula', doses_taken: 3, frequency: '每日两次', administration_consistency: 'consistent' }],
      } };
    useWorkbenchStore.setState({ step: 3, phase: 'idle', viewStep: null, encounterContext: {
      kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'ep1', sourceWorkflowId: 'wf1', feedbackSessionId: 'fs-med', stage: 'collect', workflowId: null,
    } });
    vi.mocked(api.feedbackAction).mockResolvedValue({ session: state } as never);
    vi.mocked(api.savePriorExecution).mockResolvedValue({ session: { ...state, version: 9 }, execution_report: {}, time_events: [] } as never);
    render(<FollowUpEntryStage profileId="p1" sourceEpisodeId="ep1" sourceWorkflowId="wf1" />);
    await waitFor(() => expect((screen.getByLabelText('实际剂数 / 用量') as HTMLInputElement).value).toBe('3'));
    expect((screen.getByLabelText('实际频次') as HTMLInputElement).value).toBe('每日两次');
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'unused' } });
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    expect(await screen.findByText(/选择“未使用”时/)).toBeTruthy();
    expect(api.savePriorExecution).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('是否按建议执行'), { target: { value: 'partial' } });
    fireEvent.click(screen.getByTestId('followup-enter-btn'));
    await waitFor(() => expect(api.savePriorExecution).toHaveBeenCalledTimes(1));
  });

});
