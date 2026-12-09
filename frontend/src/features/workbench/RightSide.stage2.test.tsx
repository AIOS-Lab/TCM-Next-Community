import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { consultRoundReadonly, readConsultHistory } from '../../api/consult';
import * as analysisApi from '../../api/analysisRuns';

vi.mock('../../api/analysisRuns', async importOriginal => ({ ...await importOriginal<typeof import('../../api/analysisRuns')>(), listAnalysisRuns: vi.fn() }));
import { emptyAnalysisRun } from '../../store/analysisRun';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { RunSnapshot } from '../../types/api';
import RightSide from './RightSide';
import { readableAnalysisText } from './ConsultPanel';

vi.mock('../../api/consult', async importOriginal => ({ ...await importOriginal<typeof import('../../api/consult')>(), consultRoundReadonly: vi.fn(), readConsultHistory: vi.fn() }));
const initial = useWorkbenchStore.getInitialState();
const resolveReviewRetry = vi.fn(async () => {});
const run: RunSnapshot = {
  workflow_id: 'round', run_id: 'run-1', command_id: 'analysis', generation: 1, seq: 4,
  state: 'reviewing', stage: 'review', started_at_ms: 0, stage_started_at_ms: 1,
  updated_at_ms: 35001, server_now_ms: 35001,
  evidence: { status: 'ok', source_status: { classic: 'ok', formula: 'no_match' }, knowledge_gap: false, duration_ms: 4, items: ['典籍甲', '典籍乙'].map((title, i) => ({ id: String(i), title, source_type: 'classic', locator: '卷一', summary: '参考提要', excerpt: '可核对节选', content_sha256: null, exact_read: true })) },
  reasoning: { reasoning_version: 1, inference: { round: 1, syndrome: '辨证结论', prescription_name: '参考甲方', herbs: [{ name: '药味甲', processing: '炙', dose_gram: 3 }], suggested_doses: 2, differentiation_narrative: '完整论述样本' } },
  review: null, retry_request: null, ready: null, restore: null, cancelled: null, failure: null, retry_resolution: null,
};
const retry = { retry_available: true, review_version: 1, reasoning_version: 1 as const, retry_reasons: ['[fact_conflict] 资料与依据不一致'], objections: [], correction_requests: ['请核对来源'] };
function update(patch: Partial<RunSnapshot> = {}) {
  const activeRun = { ...run, ...patch };
  useWorkbenchStore.setState({ analysisRun: { ...emptyAnalysisRun(1), activeRun, preview: activeRun, observedAt: 0, effectiveCandidate: activeRun.ready ? { ...activeRun.ready, runId: activeRun.run_id, generation: activeRun.generation } : null } });
}
function pending() { update({ state: 'retry_pending', retry_request: retry, review: { opinion: '[internal_conflict] 建议核对资料', band: 'amber', modern_note: '未核查：未提供资料', classical_note: '在已提供资料范围内，无特别提示' } }); }
function Host() { return <><button>窗口外</button><RightSide /></>; }
beforeEach(() => {
  vi.mocked(readConsultHistory).mockReset().mockResolvedValue([]);
  vi.mocked(analysisApi.listAnalysisRuns).mockReset().mockRejectedValue(new Error('snapshot unavailable'));
  vi.spyOn(performance, 'now').mockReturnValue(0);
  useWorkbenchStore.setState({ ...initial, workflowId: 'round', profileId: 'profile', episodeId: 'episode', phase: 'running', artifactCollapsed: false, resolveReviewRetry }, true);
  update();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('四阶段、35 秒严格边界和未复核锁定', () => {
  render(<Host />);
  expect(within(screen.getByTestId('p2-run-steps')).getAllByRole('listitem').map(node => node.textContent)).toEqual(['检索参考', '推理辨证', '独立复核', '研析就绪']);
  expect(screen.queryByText(/本步用时较长/)).toBeNull();
  expect(screen.getByText('建议已生成，正在独立复核')).toBeTruthy();
  expect((screen.getByRole('button', { name: /采纳建议并保存/ }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('tab', { name: 'AI 讨论' }) as HTMLButtonElement).disabled).toBe(true);
  act(() => update({ server_now_ms: 35002 }));
  expect(screen.getByText(/本步用时较长/)).toBeTruthy();
});

it('预览正文依次直读定性、方药和论述，不出现方解浮窗', () => {
  render(<Host />);
  const result = screen.getByTestId('p2-results');
  const text = result.textContent!;
  expect(text.indexOf('辨证结论')).toBeLessThan(text.indexOf('药味甲'));
  expect(text.indexOf('药味甲')).toBeLessThan(text.indexOf('完整论述样本'));
  expect(within(result).getByText('完整论述样本').closest('[hidden]')).toBeNull();
  expect(screen.queryByRole('button', { name: '查看完整辨证思考' })).toBeNull();
  expect(screen.queryByTestId('p2-reading-window')).toBeNull();
});

function assertOrder(container: HTMLElement, parts: string[]) {
  let previous = -1;
  for (const part of parts) {
    const index = container.textContent!.indexOf(part);
    expect(index, `缺失或顺序错误：${part}`).toBeGreaterThan(previous);
    previous = index;
  }
}

it('最终态同序呈现正文和独立复核', async () => {
  const inference = { ...run.reasoning!.inference, suggested_doses: 2, reasoning_summary: '定性摘要', knowledge_refs: ['0'] };
  const review = { opinion: '最终复核意见', decision: 'pass' as const, band: 'green' as const };
  update({ state: 'ready', ready: { final_pack: { generation_id: 'g1', inference, review }, confirm: {
    generation_id: 'g1', reasoning_version: 1, review_version: 1, current_state: 'AWAITING_CONFIRMATION', current_version: 1,
    input_snapshot_id: 'input', input_digest: 'digest', risk_ack_required: false, risk_summary_version: 'risk',
  } } });
  render(<Host />);
  const panel = screen.getByRole('tabpanel', { name: '研析结果' });
  assertOrder(panel, ['典籍甲', '辨证结论', '药味甲', '完整论述样本', '最终复核意见']);
  expect(within(panel).queryByText('定性摘要')).toBeNull();
  const consult = within(panel).getByRole('button', { name: /与 AI 研析化裁.*围绕本次建议讨论/ });
  const archive = within(panel).getByRole('button', { name: /采纳建议并保存.*确认分析并归档/ });
  expect(consult.closest('.p2-action-pair')).toBe(archive.closest('.p2-action-pair'));
  expect(consult.closest('.side-fixed-action')).not.toBeNull();
  expect(consult.classList.contains('p2-action-consult')).toBe(true);
  expect(archive.classList.contains('p2-action-archive')).toBe(true);
  await act(async () => {});
});

it('历史只读先呈现典籍再呈现方解和复核', () => {
  const inference = { ...run.reasoning!.inference, reasoning_summary: '历史摘要', knowledge_refs: ['历史典籍引证'] };
  const review = { opinion: '历史复核意见', objections: ['历史独立异议'], decision: 'low_confidence' as const };
  useWorkbenchStore.setState({ viewRoundIndex: 0, viewedRoundData: { roundIndex: 0, workflowId: 'old', sealed: true, archivedState: 'ARCHIVED_READONLY', result: { inference, review }, review, decision: 'low_confidence' } } as never);
  render(<Host />);
  const body = document.querySelector('.side-decision-body') as HTMLElement;
  assertOrder(body, ['历史典籍引证', '辨证结论', '药味甲', '完整论述样本', '历史独立异议']);
  expect(screen.queryByRole('button', { name: /采纳建议并保存/ })).toBeNull();
});

it('复诊守方按定性、守方理由、论述及复核呈现，不展示前次药味', () => {
  const inference = { ...run.reasoning!.inference, herbs: [], prescription_name: '', branch_rationale: '本轮守方理由', differentiation_narrative: '守方论述' };
  update({ reasoning: { reasoning_version: 1, inference }, review: { opinion: '守方复核意见' } });
  render(<Host />);
  const panel = screen.getByRole('tabpanel', { name: '研析结果' });
  assertOrder(panel, ['辨证结论', '本轮守方理由', '守方论述', '守方复核意见']);
  expect(panel.textContent).not.toContain('药味甲');
});

it('复核失败保留建议但禁止归档', () => {
  update({ state: 'failed_review' });
  render(<Host />);
  expect(screen.getByText('完整论述样本')).toBeTruthy();
  expect((screen.getByRole('button', { name: /采纳建议并保存/ }) as HTMLButtonElement).disabled).toBe(true);
});

it('打回时只读讨论可用，分区完整，人工选择不会自动触发', async () => {
  pending();
  const current = useWorkbenchStore.getState().analysisRun.activeRun!;
  update({ ...current, review: { ...current.review, issues: [{ id: 'issue-1', kind: 'fact_conflict', severity: 'warning', target: '/herbs/8/processing', description: '请核对 ev-formula-001', basis_refs: ['ev-formula-001'] }] } });
  render(<Host />);
  const review = screen.getByTestId('p2-review');
  expect(screen.getByTestId('p2-results').contains(review)).toBe(false);
  expect(review.textContent).not.toMatch(/fact_conflict|internal_conflict|\/herbs\/|ev-/);
  expect(within(review).queryByText('方剂组成第 9 味炮制')).toBeNull();
  expect(within(review).getByText('资料与依据不一致')).toBeTruthy();
  fireEvent.click(within(review).getByTestId('review-details-toggle'));
  expect(within(review).getByText('方剂组成第 9 味炮制')).toBeTruthy();
  expect(resolveReviewRetry).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(within(review).getByRole('button', { name: /暂不重推/ })); });
  expect(resolveReviewRetry).toHaveBeenCalledWith('keep_current');
});

it('键盘切换保留同代问题，换代丢弃在途答复', async () => {
  pending(); render(<Host />);
  const result = screen.getByRole('tab', { name: '研析结果' });
  result.focus(); fireEvent.keyDown(result, { key: 'ArrowRight' });
  const input = screen.getByRole('textbox', { name: '输入你想讨论的问题' });
  fireEvent.change(input, { target: { value: '为什么？' } });
  fireEvent.click(result);
  fireEvent.click(screen.getByRole('tab', { name: 'AI 讨论' }));
  expect((input as HTMLTextAreaElement).value).toBe('为什么？');
  let finish!: (data: Awaited<ReturnType<typeof consultRoundReadonly>>) => void;
  vi.mocked(consultRoundReadonly).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(consultRoundReadonly).toHaveBeenCalledWith(expect.objectContaining({ message: '为什么？', profileId: 'profile' }));
  act(() => update({ run_id: 'run-2', generation: 2, state: 'retry_pending', retry_request: retry, review: {} }));
  await act(async () => finish({ workflow_id: 'round', run_id: 'run-1', generation: 1, reasoning_version: 1, review_version: 1, result: 'discussed', reply: '旧答复', references: [] }));
  expect(screen.queryByText('旧答复')).toBeNull();
  expect((screen.getByRole('textbox', { name: '输入你想讨论的问题' }) as HTMLTextAreaElement).value).toBe('');
});

it('等待参考不展示无可读内容的弱条目，保留仅有节选的条目', () => {
  update({ reasoning: null, evidence: { ...run.evidence!, items: [
    { ...run.evidence!.items[0], id: 'weak', title: '弱条目', summary: null, excerpt: ' ' },
    { ...run.evidence!.items[1], id: 'excerpt', title: '节选条目', summary: null, excerpt: '真实节选' },
  ] } });
  render(<Host />);
  expect(screen.queryByText('弱条目')).toBeNull();
  expect(screen.queryByText('真实节选')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开摘要' }));
  expect(screen.getByText('真实节选')).toBeTruthy();
});

it('两源无匹配与故障分别提示', () => {
  update({ reasoning: null, evidence: { ...run.evidence!, source_status: { classic: 'no_match', formula: 'unavailable' }, items: [] } });
  render(<Host />);
  expect(screen.getByText('典籍：未找到相关参考')).toBeTruthy();
  expect(screen.getByText('方剂：参考暂不可用')).toBeTruthy();
  act(() => update({ reasoning: null, evidence: { ...run.evidence!, source_status: { classic: 'failure', formula: 'no_match' }, items: [] } }));
  expect(screen.getByText('典籍：参考暂不可用')).toBeTruthy();
  expect(screen.getByText('方剂：未找到相关参考')).toBeTruthy();
});

it('典籍浮窗同代保留阅读与焦点，新代清理，参考先于正文', () => {
  update({ reasoning: null });
  render(<Host />);
  const trigger = screen.getByRole('button', { name: /典籍甲/ });
  trigger.focus(); fireEvent.click(trigger);
  const reading = screen.getByTestId('p2-evidence-reading');
  expect(reading.closest('[role=dialog]')).toBeTruthy();
  const focus = document.activeElement;
  act(() => update());
  expect(screen.getByTestId('p2-evidence-reading')).toBe(reading);
  expect(document.activeElement).toBe(focus);
  const result = screen.getByTestId('p2-results');
  expect(result.compareDocumentPosition(screen.getByRole('heading', { name: '对症典籍参考' })) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  fireEvent.click(within(reading).getByRole('button', { name: '返回参考列表' }));
  expect(screen.queryByTestId('p2-evidence-reading')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  act(() => update({ run_id: 'run-2', generation: 2, reasoning: null, evidence: { ...run.evidence!, items: [] } }));
  expect(screen.queryByTestId('p2-evidence-reading')).toBeNull();
});

it('实际引证独立于等待参考过滤并如实标识未知引用', () => {
  update({ evidence: { ...run.evidence!, items: [{ ...run.evidence!.items[0], id: 'weak-ref', title: '原文出处', summary: null, excerpt: null }] },
    reasoning: { ...run.reasoning!, inference: { ...run.reasoning!.inference, knowledge_refs: ['weak-ref', '未知出处'] } } });
  render(<Host />);
  const citation = screen.getByRole('button', { name: /原文出处/ });
  fireEvent.click(citation);
  expect(screen.getByTestId('p2-evidence-reading').textContent).toContain('暂无法核对');
  fireEvent.click(within(screen.getByTestId('p2-evidence-reading')).getByRole('button', { name: '返回参考列表' }));
  fireEvent.click(screen.getByRole('button', { name: '未知出处' }));
  expect(screen.getByTestId('p2-evidence-reading').textContent).toContain('暂无法核对');
});

it('取消运行及切换轮次后清理已展开的阅读状态', () => {
  render(<Host />);
  fireEvent.click(screen.getByRole('button', { name: /典籍甲/ }));
  expect(screen.getByTestId('p2-evidence-reading')).toBeTruthy();
  act(() => update({ state: 'cancelled' }));
  expect(screen.queryByTestId('p2-evidence-reading')).toBeNull();
  act(() => update());
  expect(screen.queryByTestId('p2-evidence-reading')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /典籍甲/ }));
  act(() => useWorkbenchStore.setState({ viewRoundIndex: 0 }));
  act(() => useWorkbenchStore.setState({ viewRoundIndex: null }));
  expect(screen.queryByTestId('p2-evidence-reading')).toBeNull();
});

it('已归档分析允许查看 AI 讨论但不能发送', async () => {
  useWorkbenchStore.setState({ phase: 'closed' });
  render(<Host />);
  fireEvent.click(screen.getByRole('tab', { name: 'AI 讨论' }));
  expect(screen.getByText('历史分析只读参考，不可继续发送')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '输入你想讨论的问题' })).toBeNull();
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
  expect(await screen.findByText('本轮暂无 AI 讨论记录')).toBeTruthy();
  expect(readConsultHistory).toHaveBeenCalledWith({ profileId: 'profile', episodeId: 'episode', workflowId: 'round' });
});

it('活动轮按运行与代次回填已保存对话，且仍可继续输入', async () => {
  pending();
  vi.mocked(readConsultHistory).mockResolvedValue([{ command_id: 'saved', message: '原来的问题', reply: '请核对 /herbs/8/processing', references: ['ev-formula-001'], reasoning_version: 1, review_version: 1, created_at_ms: 1 }]);
  render(<Host />);
  fireEvent.click(screen.getByRole('tab', { name: 'AI 讨论' }));
  expect(await screen.findByText('原来的问题')).toBeTruthy();
  const log = screen.getByRole('log', { name: '本轮讨论消息' });
  expect(log.textContent).not.toMatch(/\/herbs\/|ev-/);
  expect(log.textContent).toContain('参考方剂依据');
  expect(readConsultHistory).toHaveBeenCalledWith({ profileId: 'profile', episodeId: 'episode', workflowId: 'round', runId: 'run-1', generation: 1 });
  expect(screen.getByRole('textbox', { name: '输入你想讨论的问题' })).toBeTruthy();
});


it('优先呈现服务端可读意见，重推区不重复理由且不抢滚动', () => {
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
  update({ state: 'retry_pending', retry_request: { ...retry, retry_reasons: ['同一风险'], correction_requests: ['同一风险'] }, review: { opinion: '同一风险', readable_opinions: ['同一风险', '另一项未核验'], objections: ['同一风险'] } });
  render(<Host />);
  const review = screen.getByTestId('p2-review');
  expect(review.textContent?.split('同一风险')).toHaveLength(2);
  expect(review.textContent?.split('另一项未核验')).toHaveLength(2);
  expect(screen.getByTestId('p2-review-retry').textContent).not.toContain('同一风险');
  expect(scroll).not.toHaveBeenCalled();
  expect((screen.getByRole('button', { name: /采纳建议并保存/ }) as HTMLButtonElement).disabled).toBe(true);
  const discuss = screen.getByRole('button', { name: /与 AI 研析化裁/ });
  const accept = screen.getByRole('button', { name: /采纳建议并保存/ });
  expect(discuss.closest('.p2-action-pair')).toBe(accept.closest('.p2-action-pair'));
  expect([discuss, accept].every(button => button.classList.contains('p2-primary-action'))).toBe(true);
});

it('清理内部事实路径、证据编号及占位文本，不替换为相关内容', () => {
  const text = readableAnalysisText('请核对 .observed.患者主诉 [fact_conflict] facts:/四诊/主诉 ev-formula-001 相关内容 {{target}}');
  expect(text).not.toMatch(/observed|患者主诉|fact_conflict|facts:|ev-formula|相关内容|\{\{/);
});


it('风险确认显示当前意见一次，版本变化后必须重新确认', () => {
  const ready = { final_pack: { generation_id: 'g1', inference: { ...run.reasoning!.inference, suggested_doses: 2 }, review: { band: 'amber' as const, readable_opinions: ['当前风险摘要'] } }, confirm: {
    generation_id: 'g1', reasoning_version: 1 as const, review_version: 1, current_state: 'AWAITING_CONFIRMATION', current_version: 1,
    input_snapshot_id: 'input', input_digest: 'digest', risk_ack_required: true, risk_summary_version: 'risk1',
  } };
  useWorkbenchStore.setState({ confirmMeta: { state: 'AWAITING_CONFIRMATION', version: 1 } });
  update({ state: 'ready', ready });
  render(<Host />);
  fireEvent.click(screen.getByRole('button', { name: /采纳建议并保存/ }));
  expect(screen.getByRole('dialog').textContent).toContain('当前风险摘要');
  expect(document.body.textContent?.split('当前风险摘要')).toHaveLength(2);
  act(() => update({ state: 'ready', ready: { ...ready, confirm: { ...ready.confirm, risk_summary_version: 'risk2' } } }));
  expect(screen.queryByRole('dialog')).toBeNull();
});


it.each([
  { opinion: '[fact_conflict] 同一历史风险', objections: ['同一历史风险'], modern_note: '同一历史风险', issues: [{ id: 'x', kind: 'fact_conflict', severity: 'warning', target: '.observed.患者主诉', basis_refs: ['facts:/四诊/主诉'], description: '同一历史风险' }] },
  { opinion: '旧的重复理由', objections: ['旧的重复理由'], readable_opinions: ['同一历史风险', '同一历史风险', '请核对 .observed.患者主诉 facts:/四诊/主诉 [fact_conflict] 相关内容 {{target}}'] },
])('历史复核只呈现一份清理后的意见且没有写入口 %#', review => {
  const inference = { ...run.reasoning!.inference, suggested_doses: 2 };
  useWorkbenchStore.setState({ viewRoundIndex: 0, viewedRoundData: { roundIndex: 0, workflowId: 'old', sealed: true, archivedState: 'ARCHIVED_READONLY', result: { inference, review }, review, decision: 'low_confidence' } } as never);
  render(<Host />);
  const section = screen.getByTestId('review-opinion-section');
  expect(section.textContent?.split('同一历史风险')).toHaveLength(2);
  expect(section.textContent).not.toMatch(/observed|患者主诉|facts:|fact_conflict|相关内容|\{\{|旧的重复理由/);
  expect(screen.queryByRole('button', { name: /重推|重新生成|采纳|保存|弃用/ })).toBeNull();
});

it('RS-2 等待即显示典籍胶囊，六段顺序实时与历史一致', () => {
  update({ reasoning: null });
  render(<Host />);
  expect(screen.getByRole('button', { name: '展开摘要' }).getAttribute('aria-expanded')).toBe('false');
  const trigger = screen.getByRole('button', { name: /典籍甲/ });
  trigger.focus(); fireEvent.click(trigger);
  const reading = screen.getByTestId('p2-evidence-reading');
  act(() => update());
  expect(screen.getByTestId('p2-evidence-reading')).toBe(reading);
  fireEvent.click(within(reading).getByRole('button', { name: '返回参考列表' }));
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(screen.getByTestId('right-focus-toggle'));
  expect(screen.getByTestId('right-focus-toggle').textContent).toBe('恢复对照');
  fireEvent.click(screen.getByTestId('right-focus-toggle'));
  const sections = ['对症典籍参考', '辨证定性', 'AI 推荐方剂（参考）', '辨证方解与化裁考量', '中成药应急参考', '安全与复核要点'];
  assertOrder(screen.getByRole('tabpanel', { name: '研析结果' }), sections);
  act(() => useWorkbenchStore.setState({ viewRoundIndex: 0, viewedRoundData: { workflowId: 'archived', sealed: true, result: { inference: run.reasoning!.inference, evidence: run.evidence }, review: {} } } as never));
  assertOrder(screen.getByRole('tabpanel', { name: '研析结果' }), sections);
  expect(screen.getByRole('button', { name: /典籍甲.*卷一/ })).toBeTruthy();
});

it('RS-2 默认四条以内，不展示机器质控，展开保留每组核查明细', () => {
  update({ review: { band: 'amber', opinion: '过敏史待核对。不要超量。呼吸困难应及时就医。', classical_note: '经方说明', modern_note: '合并用药须核对', objections: ['不要超量'], unresolved_conflicts: ['未解记录'], unchecked: [{ dimension: '复核维度', reason: '未核查原因' }], issues: [{ id: 'i', kind: 'dose_unit', severity: 'warning', description: '方剂组成第9味未列清' }] } });
  render(<Host />);
  const review = screen.getByTestId('p2-review');
  const summary = within(review).getAllByRole('listitem');
  expect(summary.length).toBeGreaterThanOrEqual(3);
  expect(summary.length).toBeLessThanOrEqual(4);
  expect(review.textContent).not.toContain('未列清');
  const toggle = within(review).getByTestId('review-details-toggle');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  for (const text of ['经方说明', '合并用药须核对', '未解记录', '未核查原因', '方剂组成第9味未列清']) expect(review.textContent).toContain(text);
});

it('RS-2 从成药卡读取国家标准详情，Esc 恢复原入口焦点', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, item: { product_name: '标准药名', composition_text: '完整组成正文', efficacy: '功能说明', precautions: '注意事项正文', adverse_reactions: '不良反应正文', has_usage_spec: false } })));
  vi.stubGlobal('fetch', fetcher);
  try {
    const inference = { ...run.reasoning!.inference, suggested_doses: 2, cpm_alternatives: [{ product_id: 'CPM/1', product_name: '标准药名', form: '丸剂', source: '标准出处甲', composition_herbs: ['组成甲'], overlap_herbs: ['共有药味甲'] }] };
    useWorkbenchStore.setState({ phase: 'awaiting', result: { inference }, analysisRun: emptyAnalysisRun(1) });
    render(<Host />);
    expect(screen.getByText(/组成甲/)).toBeTruthy();
    expect(screen.queryByText(/共有药味甲/)).toBeNull();
    const trigger = screen.getByTestId('cpm-detail-btn');
    trigger.focus(); fireEvent.click(trigger);
    const modal = await screen.findByRole('dialog');
    await within(modal).findByText('完整组成正文');
    expect(fetcher).toHaveBeenCalledWith('/api/v1/cpm/detail?product_id=CPM%2F1&product_name=%E6%A0%87%E5%87%86%E8%8D%AF%E5%90%8D', expect.anything());
    expect(modal.textContent).toContain('国家标准条目暂未收录具体规格与用法用量');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally { vi.unstubAllGlobals(); }
});

it('RS-2 历史仅存引用编号时，用本轮的已就绪运行快照恢复篇名和定位', async () => {
  const lookup = vi.spyOn(analysisApi, 'listAnalysisRuns').mockResolvedValue({ ...run, workflow_id: 'old', state: 'ready' });
  const inference = { ...run.reasoning!.inference, knowledge_refs: ['0'] };
  useWorkbenchStore.setState({ viewRoundIndex: 0, viewedRoundData: { workflowId: 'old', sealed: true, result: { inference } } } as never);
  render(<Host />);
  expect(await screen.findByRole('button', { name: /典籍甲.*卷一/ })).toBeTruthy();
  expect(lookup).toHaveBeenCalledWith({ profile_id: 'profile', episode_id: 'episode', workflow_id: 'old' });
});

it('RS-2 旧运行的典籍结果迟到，不能回填到另一轮', async () => {
  let finish!: (snapshot: RunSnapshot) => void;
  vi.spyOn(analysisApi, 'listAnalysisRuns').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const inference = { ...run.reasoning!.inference, knowledge_refs: ['ev-classic-old'] };
  useWorkbenchStore.setState({ viewRoundIndex: 0, viewedRoundData: { workflowId: 'old', sealed: true, result: { inference } } } as never);
  render(<Host />);
  expect(analysisApi.listAnalysisRuns).toHaveBeenCalledWith({ profile_id: 'profile', episode_id: 'episode', workflow_id: 'old' });
  act(() => useWorkbenchStore.setState({ viewRoundIndex: 1, viewedRoundData: { workflowId: 'new', sealed: true, result: { inference: { ...inference, knowledge_refs: ['新轮原有来源'] } } } } as never));
  await act(async () => finish({ ...run, workflow_id: 'old', state: 'ready', evidence: { ...run.evidence!, items: [{ ...run.evidence!.items[0], id: 'ev-classic-old' }] } }));
  expect(screen.queryByRole('button', { name: /典籍甲/ })).toBeNull();
  expect(screen.getByRole('button', { name: '新轮原有来源' })).toBeTruthy();
});
