// 第三轮优化 R3-5（SPEC §6.2）组件级验证（jsdom 真实渲染，非逻辑替身）：
// 右栏分段切换：未推演时研析入口置灰且不展示空壳对话；推演后可切换；
// 研析模式下不提供终审动作（响应不含方剂、不推进状态机）。
// 真机浏览器证据见 E 层（E-12）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import RightSide from './RightSide';
import { hasCurrentFormula, noCurrentFormulaMessage } from './recommendationDisplay';
import type { PendingDraft } from '../../api/drafts';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack } from '../../types/api';

const samplePack = {
  inference: {
    syndrome: '太阳伤寒表实证',
    prescription_name: '麻黄汤',
    herbs: [{ name: '生麻黄', dose_gram: 3 }],
    suggested_doses: 3,
    dose_rationale: '表实无汗，推导 3 剂当表解汗出。',
  },
} as unknown as FinalPack;

function resetTo(state: Record<string, unknown>) {
  useWorkbenchStore.setState({
    workflowId: 'wf-rightside',
    profileId: 'prof-1',
    episodeId: 'epi-1',
    result: null,
    review: null,
    decision: null,
    phase: 'idle',
    generationId: null,
    recommendationGeneratedAt: null,
    isRestoredDraft: false,
    confirmMeta: null,
    thinking: [],
    lowAckChecked: false,
    archivedWithRisk: false,
    rightPanelTab: 'prescription',
    consultMessages: [],
    consultState: 'idle',
    viewStep: null,
    artifactCollapsed: false,
    ...state,
  });
}

beforeEach(() => {
  (globalThis as any).fetch = vi.fn(() => Promise.reject(new Error('no network in unit test')));
});

afterEach(() => cleanup());

const consultTab = () => screen.getByRole('tab', { name: 'AI 讨论' });
const prescriptionTab = () => screen.getByRole('tab', { name: '研析结果' });

it.each(['暂不拟方', '无需新拟方', '不拟方'])('本次%s时不显示夹带的历史药味', (name) => {
  resetTo({ result: { ...samplePack, inference: { ...samplePack.inference, prescription_name: name } }, phase: 'awaiting', recordSelection: null });
  render(<RightSide />);
  expect(screen.getByText(/当前四诊信息尚不足以锁定具体方剂/)).toBeTruthy();
  expect(screen.queryByText('生麻黄')).toBeNull();
  expect(screen.queryByRole('heading', { name: /完整药味与煎服说明/ })).toBeNull();
});

it('未拟定新方且仅照录前次组合时不展示历史药味或剂数', () => {
  const herbs = ['紫苏叶', '生姜', '陈皮'].map((name) => ({ name }));
  resetTo({ result: { inference: { ...samplePack.inference, prescription_name: '未拟定新方；以下仅照录前次参考组合', herbs, suggested_doses: 1 } }, phase: 'awaiting', recordSelection: null });
  render(<RightSide />);
  expect(screen.getByText(noCurrentFormulaMessage)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: /完整药味与煎服说明/ })).toBeNull();
  for (const { name } of herbs) expect(screen.queryByText(name)).toBeNull();
  expect(screen.queryByText('1 剂')).toBeNull();
});

it.each(['prescription_name', 'dose_rationale', 'decoction_instructions'] as const)('从 %s 识别不拟方或仅供历史参考的说明', (field) => {
  for (const marker of ['暂不拟方', '未拟定新方', '无需拟定新方', '不拟定新方', '仅照录前次', '仅照录上次', '仅为历史参考', '非本次用药建议', '不作本次用药建议', '暂不实施', '占位']) {
    expect(hasCurrentFormula({ herbs: [{ name: '生姜' }], [field]: marker })).toBe(false);
  }
});

describe('E-12 右栏双 Tab 切换', () => {
  it('待确认展示原生成时间，首诊归档后提供直接进入复诊的入口', () => {
    const originalRequest = useWorkbenchStore.getState().requestEncounter;
    const request = vi.fn().mockResolvedValue({ status: 'opened' });
    resetTo({ result: samplePack, phase: 'awaiting', recommendationGeneratedAt: new Date(2026, 10, 20, 9, 5).getTime(), encounterContext: { kind: 'first_visit', workflowId: 'wf-rightside' }, viewRoundIndex: null, recordSelection: null, requestEncounter: request });
    const { rerender } = render(<RightSide />);
    expect(screen.getByTitle('原建议生成于 2026-11-20 09:05')).toBeTruthy();
    act(() => useWorkbenchStore.setState({ phase: 'closed' }));
    rerender(<RightSide />);
    fireEvent.click(screen.getByTestId('enter-followup-after-confirm-btn'));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ kind: 'start_follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1', sourceWorkflowId: 'wf-rightside' }));
    useWorkbenchStore.setState({ requestEncounter: originalRequest });
  });

  it.each([
    [{}, '09:05'],
    [{ generated_at: new Date(2026, 10, 20, 8, 45).getTime() }, '08:45'],
    [{ recommendation_generated_at: new Date(2026, 10, 20, 8, 30).getTime() / 1000, generated_at: 1 }, '08:30'],
  ] as const)('新建议显示原生成时间，并在同代回放时保留该时间 (%j)', (timestamps, time) => {
    resetTo({ phase: 'running' });
    const day = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 20, 9, 5).getTime());
    const pack = { ...samplePack, ...timestamps, generation_id: 'fresh' };
    try {
      useWorkbenchStore.getState().applyFinal(pack);
      const generatedAt = useWorkbenchStore.getState().recommendationGeneratedAt;
      day.mockReturnValue(new Date(2026, 10, 20, 10, 0).getTime());
      useWorkbenchStore.getState().applyFinal(pack);
      expect(useWorkbenchStore.getState().recommendationGeneratedAt).toBe(generatedAt);
      expect(useWorkbenchStore.getState().isRestoredDraft).toBe(false);
      render(<RightSide />);
      expect(screen.getByTitle(`原建议生成于 2026-11-20 ${time}`)).toBeTruthy();
      expect(screen.queryByText('原分析生成时间未知')).toBeNull();
    } finally {
      day.mockRestore();
    }
  });

  it('只有恢复的草稿缺少原时间时才提示未知，重新推演与重置会清理恢复标记', () => {
    resetTo({ phase: 'awaiting', result: samplePack, episodeRounds: [] });
    const draft: PendingDraft = {
      schema_version: '1', draft_id: 'old', profile_id: 'prof-1', episode_id: 'epi-1', workflow_id: 'wf-rightside',
      status: 'pending', state_version: 1, generation_id: 'old-generation', saved_at: 123,
      facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] },
      inference: { ...samplePack.inference }, review: { decision: 'pass' },
    };
    render(<RightSide />);
    expect(screen.queryByText('原分析生成时间未知')).toBeNull();
    act(() => useWorkbenchStore.getState().applyBackendDraft(draft));
    expect(useWorkbenchStore.getState().isRestoredDraft).toBe(true);
    expect(useWorkbenchStore.getState().recommendationGeneratedAt).toBeNull();
    expect(screen.getByTitle('原分析生成时间未知')).toBeTruthy();
    act(() => useWorkbenchStore.getState().applyBackendDraft({
      ...draft, recommendation_generated_at: new Date(2026, 10, 20, 8, 0).getTime() / 1000,
    }));
    expect(screen.getByTitle('原建议生成于 2026-11-20 08:00')).toBeTruthy();
    act(() => {
      useWorkbenchStore.getState().startRun();
      useWorkbenchStore.getState().applyFinal({
        ...samplePack, generation_id: 'new-generation', generated_at: new Date(2026, 10, 22, 12, 30).getTime() / 1000,
      });
    });
    expect(useWorkbenchStore.getState().isRestoredDraft).toBe(false);
    expect(screen.getByTitle('原建议生成于 2026-11-22 12:30')).toBeTruthy();
    act(() => useWorkbenchStore.getState().reset());
    expect(useWorkbenchStore.getState().recommendationGeneratedAt).toBeNull();
    expect(useWorkbenchStore.getState().isRestoredDraft).toBe(false);
  });
  it('直接展开中成药参考并区分未收到结果与已确认无备选', () => {
    resetTo({ result: samplePack, phase: 'awaiting', decision: 'pass' });
    render(<RightSide />);
    expect(screen.queryByRole('button', { name: /中成药应急参考/ })).toBeNull();
    expect(screen.getByText('本次分析暂无中成药参考结果。')).toBeTruthy();
    expect(screen.queryByText('本次分析明确无中成药备选。')).toBeNull();
  });

  it('无保存回执时不能声称已暂存本机', () => {
    resetTo({ result: samplePack, phase: 'awaiting', decision: 'pass', confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 }, backendDraft: null, draftNotice: null, draftOp: 'failed' });
    render(<RightSide />);
    expect(screen.getByText(/尚未确认保存（档案同步待重试）/)).toBeTruthy();
    expect(screen.queryByText(/已暂存本机/)).toBeNull();
  });

  it('研析后可返回建议操作面', () => {
    resetTo({ result: samplePack, phase: 'awaiting', decision: 'pass' });
    render(<RightSide />);
    fireEvent.click(consultTab());
    fireEvent.click(screen.getByRole('button', { name: '返回 AI 方剂建议' }));
    expect(prescriptionTab().getAttribute('aria-selected')).toBe('true');
  });
  it('未推演时研析入口置灰并提示，不展示空壳对话', () => {
    resetTo({ result: null, phase: 'idle' });
    render(<RightSide />);

    expect((consultTab() as HTMLButtonElement).disabled).toBe(true);
    expect(consultTab().getAttribute('title')).toContain('推演完成后可与 AI 研析化裁');
    expect(screen.queryByPlaceholderText(/就当前建议提问/)).toBeNull();
    expect(prescriptionTab().getAttribute('aria-selected')).toBe('true');
  });

  it('推演后可切换到与 AI 交流，并显示范围说明与输入区', () => {
    resetTo({
      result: samplePack,
      phase: 'awaiting',
      decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    });
    render(<RightSide />);

    expect((consultTab() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(consultTab());

    expect(useWorkbenchStore.getState().rightPanelTab).toBe('consult');
    expect(screen.getByText(/研析范围限于当前分析待确认建议/)).toBeTruthy();
    expect(screen.getByPlaceholderText(/就当前建议提问/)).toBeTruthy();
    // 研析模式不呈现终审动作
    expect(screen.queryByText(/知情确认并归档/)).toBeNull();
    // 也不呈现方剂结论卡
    expect(screen.queryByText('麻黄汤')).toBeNull();
  });

  it('切回方剂结论后恢复终审区与方剂卡', () => {
    resetTo({
      result: samplePack,
      phase: 'awaiting',
      decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    });
    render(<RightSide />);

    fireEvent.click(consultTab());
    fireEvent.click(prescriptionTab());

    expect(useWorkbenchStore.getState().rightPanelTab).toBe('prescription');
    expect(screen.getByText('麻黄汤')).toBeTruthy();
    expect(screen.getByText(/采纳建议并保存/)).toBeTruthy();
    expect(screen.queryByPlaceholderText(/就当前建议提问/)).toBeNull();
  });

  it('推演结论消失时自动回落到方剂结论，不停留在空壳研析', () => {
    resetTo({
      result: samplePack,
      phase: 'awaiting',
      decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
      rightPanelTab: 'consult',
    });
    const { rerender } = render(<RightSide />);
    expect(useWorkbenchStore.getState().rightPanelTab).toBe('consult');

    act(() => {
      resetTo({ result: null, phase: 'idle', rightPanelTab: 'consult' });
    });
    rerender(<RightSide />);

    expect(useWorkbenchStore.getState().rightPanelTab).toBe('prescription');
    expect(screen.queryByPlaceholderText(/就当前方案提问/)).toBeNull();
  });

  it('只读回看保留建议与审核，但不提供终审或研析写入', () => {
    resetTo({
      result: samplePack, phase: 'awaiting', decision: 'pass', viewStep: 2,
      review: { decision: 'pass', band: 'green', opinion: '合成审核意见' },
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    });
    render(<RightSide />);
    expect(screen.getByText('麻黄汤')).toBeTruthy();
    expect(screen.getByTestId('side-decision-status').textContent).toContain('只读回看');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
    expect((consultTab() as HTMLButtonElement).disabled).toBe(true);
  });

  it('硬拦截时不提供研析入口（不出方即无方案可研析）', () => {
    resetTo({
      result: samplePack,
      phase: 'hard_stop',
      decision: 'hard_stop',
    });
    render(<RightSide />);

    expect((consultTab() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/发现高风险 · 已暂停生成方剂建议/)).toBeTruthy();
  });

  it('硬拦截时仍必须呈现红标与方剂意见（意见必达，不得被硬停屏蔽）', () => {
    resetTo({
      result: {
        ...samplePack,
        review: {
          decision: 'hard_stop',
          band: 'red',
          review_action: 'hard_stop',
          candidate_disposition: 'hard_stop',
          challenge_result: 'not_applicable',
          opinion: '方剂命中十八反禁忌（乌头配半夏），系统强制终止出方',
          classical_note: '经方严戒反畏毒性配伍',
          modern_note: '违反中国药典十八反规定',
          objections: ['乌头反半夏'],
        },
      },
      review: {
        decision: 'hard_stop',
        band: 'red',
        review_action: 'hard_stop',
        candidate_disposition: 'hard_stop',
        challenge_result: 'not_applicable',
        opinion: '方剂命中十八反禁忌（乌头配半夏），系统强制终止出方',
        classical_note: '经方严戒反畏毒性配伍',
        modern_note: '违反中国药典十八反规定',
        objections: ['乌头反半夏'],
      },
      phase: 'hard_stop',
      decision: 'hard_stop',
    });
    render(<RightSide />);

    // 标头和硬停意见保持可见；原两层说明在核查折叠内
    expect(screen.getByTestId('review-band-badge').textContent).toContain('红标');
    expect(screen.getByTestId('review-opinion-text').textContent).toContain('十八反');
    fireEvent.click(screen.getByTestId('review-details-toggle'));
    expect(screen.getByTestId('review-classical-note').textContent).toContain('反畏');
    expect(screen.getByTestId('review-modern-note').textContent).toContain('药典');
    // 硬停不得出现追问卡片（硬门不发起反问）
    expect(screen.queryByTestId('review-challenge-box')).toBeNull();
  });

  it('经典依据正确渲染典籍条文与方证化裁', () => {
    const packWithRefs = {
      ...samplePack,
      inference: {
        ...samplePack.inference,
        knowledge_refs: [
          '《伤寒论》第318条：“少阴病，四逆，其人或咳，或悸，或小便不利，或腹中痛，或泄利下重者，四逆散主之。”',
        ],
        derivation: {
          path: 'modified',
          base_formula: '四逆散',
          basis_refs: ['《伤寒论》第318条四逆散方证'],
          rationale: '透郁阳、折浊火、护胃阴。',
          change_summary: ['增入芦根15g甘寒清热'],
        },
      },
    };
    resetTo({
      result: packWithRefs,
      phase: 'awaiting',
      decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    });
    render(<RightSide />);

    expect(screen.getByText('2 条参考')).toBeTruthy();
    expect(screen.getByText('经方化裁')).toBeTruthy();
    expect(screen.getByRole('button', { name: '《伤寒论》第318条' })).toBeTruthy();
    expect(screen.queryByText(/少阴病，四逆/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开摘要' }));
    expect(screen.getByText(/少阴病，四逆/)).toBeTruthy();
    expect(screen.getByText('四逆散')).toBeTruthy();
    expect(screen.getByText(/透郁阳、折浊火、护胃阴/)).toBeTruthy();
    expect(screen.getByText((_, node) => node?.tagName === 'LI' && /增入芦根15g甘寒清热/.test(node.textContent ?? ''))).toBeTruthy();
  });

  it('复诊采集阶段右栏保持本次复诊空态', () => {
    resetTo({
      step: 4,
      phase: 'idle',
      encounterContext: {
        kind: 'follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1',
        feedbackSessionId: 'fs-1', stage: 'collect', workflowId: null,
      },
    });
    render(<RightSide />);
    expect(screen.getByTestId('followup-right-empty')).toBeTruthy();
    expect(screen.queryByText('分析进度')).toBeNull();
  });

  it('复诊受理中（命令尚未返回）右栏立即显示三席进度', () => {
    resetTo({
      step: 4,
      phase: 'running',
      workflowId: 'wf-source',
      agents: { intake: 'run', reasoning: 'wait', review: 'wait' },
      encounterContext: {
        kind: 'follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1',
        feedbackSessionId: 'fs-1', stage: 'collect', workflowId: 'wf-source',
      },
    });
    render(<RightSide />);
    expect(screen.getByTestId('followup-right-analysis')).toBeTruthy();
    expect(screen.getByText('分析进度')).toBeTruthy();
    expect(screen.queryByTestId('followup-right-empty')).toBeNull();
  });

  it('复诊发起后仍在第四步显示三席实时进度与结果栏', () => {
    resetTo({
      step: 4,
      phase: 'running',
      workflowId: 'wf-followup',
      agents: { intake: 'done', reasoning: 'run', review: 'wait' },
      result: null,
      encounterContext: {
        kind: 'follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1',
        feedbackSessionId: 'fs-1', stage: 'analyze', workflowId: 'wf-followup',
      },
    });
    render(<RightSide />);
    expect(screen.getByTestId('followup-right-analysis')).toBeTruthy();
    expect(screen.getByTestId('seg-right-panel')).toBeTruthy();
    expect(screen.getByText('分析进度')).toBeTruthy();
    expect(screen.getByText('分析席')).toBeTruthy();
    expect(screen.getByText('推理辨证席')).toBeTruthy();
    expect(screen.getByText('审核质控席')).toBeTruthy();
  });
});

describe('ENG-OP-010/016 右栏呈现反例', () => {
  it('awaiting 态不渲染实时思考流，旧思考文本不得残留', () => {
    resetTo({
      result: samplePack, phase: 'awaiting', decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
      thinking: ['推理辨证席正在多维辨证推演...'],
    });
    render(<RightSide />);
    expect(screen.queryByText(/推演过程/)).toBeNull();
    expect(screen.queryByText(/推理辨证席正在多维辨证推演/)).toBeNull();
  });

  it('running 态仍渲染实时思考流', () => {
    resetTo({ result: null, phase: 'running', thinking: ['推理辨证席正在多维辨证推演...'] });
    render(<RightSide />);
    expect(screen.getByText(/推演过程/)).toBeTruthy();
  });

  it('context_envelope 含对象与内部标识时不渲染 [object Object] 或 inv- 标识', () => {
    resetTo({
      result: { ...samplePack, context_envelope: { substrate_version: '2.0.0', invocation_id: 'inv-351b35a1', nested: { a: 1 } } } as unknown as FinalPack,
      phase: 'awaiting', decision: 'pass',
      confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 12 },
    });
    const { container } = render(<RightSide />);
    expect(container.textContent).not.toContain('[object Object]');
    expect(container.textContent).not.toContain('inv-351b35a1');
  });
});

describe('第四步右栏错误可见性（施工指令包 B3）', () => {
  it('复诊第四步的归档错误在右栏可见，不只在 store 中', () => {
    resetTo({
      result: samplePack, phase: 'awaiting', step: 4,
      encounterContext: { kind: 'follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1', sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-1', stage: 'analyze', workflowId: 'wf-rightside' },
      error: '归档结果未确认 · 待核验：网络超时', confirmMeta: null,
    });
    render(<RightSide />);
    const alert = screen.getByTestId('workbench-error');
    expect(alert.textContent).toContain('归档结果未确认');
  });

  it('归档成功后右栏不再显示旧错误', () => {
    resetTo({
      result: samplePack, phase: 'closed', step: 4,
      encounterContext: { kind: 'follow_up', profileId: 'prof-1', sourceEpisodeId: 'epi-1', sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-1', stage: 'analyze', workflowId: 'wf-rightside' },
      error: '归档结果未确认 · 待核验：网络超时', confirmMeta: null,
    });
    render(<RightSide />);
    act(() => { useWorkbenchStore.getState().finishArchive(false); });
    expect(screen.queryByTestId('workbench-error')).toBeNull();
  });
});


describe('复诊隔离与安全提醒', () => {
  it('采集时不展示残留旧建议', () => {
    resetTo({ result: samplePack, step: 4, phase: 'idle', viewRoundIndex: null, encounterContext: { kind: 'follow_up', profileId: 'p', sourceEpisodeId: 'e', sourceWorkflowId: 'w', feedbackSessionId: 'f', stage: 'entry', workflowId: 'new' } });
    render(<RightSide />); expect(screen.getByTestId('followup-right-empty')).toBeTruthy(); expect(screen.queryByText('麻黄汤')).toBeNull();
  });
  it('硬门保留草稿与风险且不出现采纳', () => {
    resetTo({ result: samplePack, phase: 'hard_stop', decision: 'hard_stop', viewRoundIndex: null, encounterContext: { kind: 'none' }, backendDraft: { draftId: 'draft-x', stateVersion: 1, savedAt: 1, generationId: null } });
    render(<RightSide />); expect(screen.getByText(/已保存的草稿仍保留/)).toBeTruthy(); expect(screen.queryByTestId('action-confirm')).toBeNull(); expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-x');
  });
});


it('原始特殊单位与炮制信息如实显示，不补造克数', async () => {
  const HerbTable = (await import('./HerbTable')).default;
  render(<HerbTable herbs={[{ name: '甘草', processing: '炙', dose_gram: null, dose_original: { raw_quantity_text: '三枚', value: 3, unit: '枚' }, conversion: { status: 'preserved_raw', basis: '该单位未配置折算', rule_version: null, source: null } }]} />);
  expect(screen.getByText('炙')).toBeTruthy(); expect(screen.getByText('三枚')).toBeTruthy(); expect(screen.getByText('该单位未配置折算')).toBeTruthy(); expect(screen.queryByText('0 g')).toBeNull();
});

it('U1 纯采集手动打开右栏只显示引导，不挂审核、经典与终审空壳', () => {
  resetTo({ phase: 'idle', error: null, viewRoundIndex: null, encounterContext: { kind: 'first_visit', workflowId: 'wf-rightside' }, step: 1 });
  render(<RightSide />);
  expect(screen.getByTestId('right-pure-empty')).toBeTruthy();
  expect(screen.queryByText('完整审核记录与质控细节')).toBeNull();
  expect(screen.queryByText('经典依据')).toBeNull();
  expect(screen.queryByText(/终审权归操作者/)).toBeNull();
  expect(screen.getByTestId('right-collapse-btn').textContent).toContain('收起');
  fireEvent.click(screen.getByTestId('right-collapse-btn'));
  expect(useWorkbenchStore.getState().artifactCollapsed).toBe(true);
});

describe('右栏收起与图标坞交互与左栏对等', () => {
  it('收起后渲染 50px 图标坞，点击展开或功能槽位可恢复对应模式', () => {
    resetTo({ result: samplePack, phase: 'awaiting', viewRoundIndex: null, recordSelection: null });
    render(<RightSide />);
    const collapseBtn = screen.getByTestId('right-collapse-btn');
    expect(collapseBtn.textContent).toContain('收起');
    fireEvent.click(collapseBtn);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(true);

    const dock = screen.getByTestId('right-icon-bar');
    expect(dock.getAttribute('data-right-icon-bar-px')).toBe('50');
    expect(dock.style.width).toBe('50px');
    expect(screen.getByTestId('right-expand')).toBeTruthy();
    expect(screen.getByTestId('dock-prescription')).toBeTruthy();
    expect(screen.getByTestId('dock-consult')).toBeTruthy();
    expect(screen.getByTestId('dock-right-status')).toBeTruthy();

    fireEvent.click(screen.getByTestId('dock-consult'));
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(false);
    expect(useWorkbenchStore.getState().rightPanelTab).toBe('consult');
  });

  it('只读归档记录下可阅读核查记录及展开右栏，但无修改入口', () => {
    resetTo({
      result: samplePack,
      phase: 'closed',
      recordSelection: { profileId: 'prof-1', selectionId: 1, tab: 'history', workflowId: 'wf-rightside', episodeId: 'epi-1' },
    });
    render(<RightSide />);
    expect(document.querySelector('[data-record-readonly="true"]')).toBeTruthy();
    for (const id of ['action-confirm', 'action-save-draft', 'action-discard', 'risk-ack-checkbox']) expect(screen.queryByTestId(id)).toBeNull();
    const collapseBtn = screen.getByTestId('right-collapse-btn') as HTMLButtonElement;
    expect(collapseBtn.disabled).toBe(false);
    fireEvent.click(collapseBtn);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(true);
    const expandBtn = screen.getByTestId('right-expand') as HTMLButtonElement;
    expect(expandBtn.disabled).toBe(false);
    fireEvent.click(expandBtn);
    expect(useWorkbenchStore.getState().artifactCollapsed).toBe(false);
  });

  it('历史只读视图载入已归档记录时展示方剂与「开始下一次复诊」入口', () => {
    const originalRequest = useWorkbenchStore.getState().requestEncounter;
    const request = vi.fn().mockResolvedValue({ status: 'opened' });
    resetTo({
      phase: 'idle',
      viewRoundIndex: 0,
      recordSelection: null,
      episodeRounds: [{ workflow_id: 'wf-archived-0', round_index: 0, encounter_type: 'first_visit', sealed: true }],
      viewedRoundData: {
        roundIndex: 0,
        workflowId: 'wf-archived-0',
        sealed: true,
        archivedState: 'ARCHIVED_READONLY',
        result: samplePack,
        review: { decision: 'pass', band: 'green', opinion: '归档审核通过' },
        decision: 'pass',
      },
      requestEncounter: request,
    });
    render(<RightSide />);
    expect(screen.getByText('麻黄汤')).toBeTruthy();
    expect(screen.getByTestId('review-opinion-text').textContent).toBe('归档审核通过');
    fireEvent.click(screen.getByTestId('action-continue-analysis'));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'start_follow_up',
      profileId: 'prof-1',
      sourceEpisodeId: 'epi-1',
      sourceWorkflowId: 'wf-archived-0',
    }));
    useWorkbenchStore.setState({ requestEncounter: originalRequest, viewRoundIndex: null, viewedRoundData: null, episodeRounds: [] });
  });
});
