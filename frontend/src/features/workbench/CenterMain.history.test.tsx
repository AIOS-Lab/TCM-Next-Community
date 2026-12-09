import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import CenterMain from './CenterMain';
import RightSide from './RightSide';
import { FOUR_DIAGNOSIS_GROUPS } from './factCatalog';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
vi.mock('../../api/feedback', async importOriginal => ({ ...await importOriginal<object>(), getEpisodeHistorySummary: vi.fn(async () => ({ profile_id: 'p', episode_id: 'e', entries: [] })) }));
afterEach(cleanup);
const renderCenter = () => act(async () => { render(<CenterMain />); });
beforeEach(() => useWorkbenchStore.setState({ profileId: 'p', episodeId: 'e', workflowId: 'active', roundIndex: 2, step: 1, maxReachedStep: 3, phase: 'idle', viewStep: null, chiefComplaint: '活动草稿', result: null, review: null, decision: null, error: null, thinking: [], rightPanelTab: 'prescription', artifactCollapsed: false, encounterContext: { kind: 'none' }, viewRoundIndex: 0, viewRoundStep: 1, roundViewStatus: 'ready', roundViewError: null, episodeRounds: [], viewedRoundData: {
 roundIndex: 0, workflowId: 'old', sealed: true, archivedState: 'ARCHIVED_READONLY', result: null, review: null, decision: null,
 firstVisitSnapshot: { step1_intake: { profile_snapshot: { name: '历史姓名', gender: 'female' }, entry: { plainLabel: '历史目录' }, chief_complaint: '旧时诉求', safety_screen: { allergies: { state: 'observed', values: ['花粉'], original_text: '旧时过敏' } }, time_process: { original_text: '三天前开始' } }, intake_capture: { current: [{ key: '四诊.问诊.寒热', value: '但寒不热', state: 'observed', source: 'operator_input' }], history: [] } }
} } as never));
it('初次分析三步完整只读直达，返回恢复活跃输入', async () => {
 await renderCenter();
 expect(screen.getByText('历史姓名')).toBeTruthy(); expect(screen.getByText('旧时诉求')).toBeTruthy(); expect(screen.getByText('花粉')).toBeTruthy(); expect(screen.getByText('三天前开始')).toBeTruthy();
 expect(screen.queryByTestId('page-action-bar')).toBeNull();
 fireEvent.click(screen.getByRole('button', { name: '2. 四诊采集' }));
 expect(screen.getByLabelText('历史四诊采集')).toBeTruthy(); expect(screen.getByTestId('fact-四诊.问诊.寒热')).toBeTruthy();
 fireEvent.click(screen.getByRole('button', { name: '3. 核对与推演' }));
 expect(screen.getByLabelText('历史核对总览')).toBeTruthy(); expect(screen.getByText('历史姓名')).toBeTruthy();
 await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回当前分析' })); });
 expect(useWorkbenchStore.getState().chiefComplaint).toBe('活动草稿'); expect(useWorkbenchStore.getState().viewRoundStep).toBeNull();
});
it('归档提示只在顶栏保留原状态文案，历史页只有一条返回操作条', async () => {
 await renderCenter();
 expect(screen.getAllByText('历史分析 · 只读参考')).toHaveLength(1);
 expect(screen.getByRole('heading', { name: '本轮采集事实' })).toBeTruthy();
 expect(screen.getAllByText('当前为已归档历史记录，仅作对照参考')).toHaveLength(1);
 expect(screen.getAllByRole('button', { name: '返回当前分析' })).toHaveLength(1);
});

it('默认只显示已采集分组，展开后按目录恢复全部未记录项，再收起', async () => {
 useWorkbenchStore.setState({ viewRoundStep: 3 });
 await renderCenter();
 const history = within(screen.getByLabelText('历史核对总览'));
 const fields = FOUR_DIAGNOSIS_GROUPS.flatMap(group => group.fields);
 const missing = fields.filter(field => field.key !== '四诊.问诊.寒热');
 const toggle = history.getByTestId('history-missing-toggle');
 expect(toggle.textContent).toBe(`展开未记录项（${missing.length} 项）`);
 expect(toggle.getAttribute('aria-expanded')).toBe('false');
 expect(history.getByRole('heading', { name: '自述与感受' })).toBeTruthy();
 expect(history.queryByRole('heading', { name: '闻诊' })).toBeNull();
 for (const field of missing) expect(history.queryByTestId(`fact-${field.key}`)).toBeNull();
 fireEvent.click(toggle);
 expect(toggle.getAttribute('aria-expanded')).toBe('true');
 expect(history.getByRole('heading', { name: '闻诊' })).toBeTruthy();
 for (const field of missing) expect(within(history.getByTestId(`fact-${field.key}`)).getByText('未记录')).toBeTruthy();
 fireEvent.click(toggle);
 expect(toggle.getAttribute('aria-expanded')).toBe('false');
 expect(history.queryByRole('heading', { name: '闻诊' })).toBeNull();
});

it('初次分析历史四诊按五态显示，点击值和状态不会写回', async () => {
 const data = useWorkbenchStore.getState().viewedRoundData!;
 const first = data.firstVisitSnapshot!;
 const original = first.intake_capture.current[0];
 const current = [
   { ...original, key: '四诊.问诊.寒热', value: '恶寒发热.恶寒重发热轻' },
   { ...original, key: '四诊.问诊.汗出', state: 'denied' as const, value: '汗出如常' },
   { ...original, key: '四诊.望诊.舌象.舌苔.颜色', state: 'unobserved' as const, value: null },
   { ...original, key: '四诊.切诊.脉象.左尺', state: 'unknown' as const, value: null },
   { ...original, key: '四诊.望诊.舌象.舌质.形态', value: ['齿痕', '裂纹'] },
   { ...original, key: '四诊.切诊.脉象.原话', value: '自述 A.B' },
   { ...original, key: '四诊.问诊.动态补问.1', value: '疼痛部位：左侧 A.B' },
 ];
 const s = useWorkbenchStore.getState();
 const writers = [vi.spyOn(s, 'prepareFactEdit'), vi.spyOn(s, 'setConfirmedFact'), vi.spyOn(s, 'setMultiFact'), vi.spyOn(s, 'setUnknownFact'), vi.spyOn(s, 'declareUnchecked'), vi.spyOn(s, 'removeConfirmedFact')];
 try {
   useWorkbenchStore.setState({ viewRoundStep: 2, viewedRoundData: { ...data, firstVisitSnapshot: { ...first, intake_capture: { ...first.intake_capture, current } } } });
   const before = useWorkbenchStore.getState();
   await renderCenter();
   const history = within(screen.getByLabelText('历史四诊采集'));
   expect(history.getAllByRole('button')).toEqual([history.getByTestId('history-missing-toggle')]);
   expect(history.queryAllByRole('textbox', { hidden: true })).toHaveLength(0);
   expect(history.queryByText(/可直接填写|不必等待模型/)).toBeNull();
   expect(history.queryByText('往来寒热')).toBeNull();
   const verify = (key: string, status: string, value?: string) => {
     const row = within(history.getByTestId(`fact-${key}`));
     fireEvent.click(row.getByText(status, { exact: true }));
     if (value) fireEvent.click(row.getByText(value, { exact: true }));
   };
   verify('四诊.问诊.寒热', '已记录', '恶寒发热（恶寒重发热轻）');
   verify('四诊.问诊.汗出', '明确否认', '汗出如常');
   verify('四诊.望诊.舌象.舌苔.颜色', '明确未查');
   verify('四诊.切诊.脉象.左尺', '无法判断');
   expect(within(history.getByTestId('fact-四诊.问诊.寒热')).getByText('已记录').classList.contains('fact-status--process')).toBe(true);
   fireEvent.click(history.getByTestId('history-missing-toggle'));
   verify('四诊.闻诊.语声', '未记录');
   verify('四诊.望诊.舌象.舌质.形态', '已记录', '齿痕、裂纹');
   verify('四诊.切诊.脉象.原话', '已记录', '自述 A.B');
   expect(history.getByText('补充追问记录')).toBeTruthy();
   expect(history.getByText('疼痛部位')).toBeTruthy();
   expect(history.getByText('左侧 A.B')).toBeTruthy();
   for (const writer of writers) expect(writer).not.toHaveBeenCalled();
   expect(useWorkbenchStore.getState().captureCurrent).toBe(before.captureCurrent);
   expect(useWorkbenchStore.getState().viewedRoundData).toBe(before.viewedRoundData);
 } finally {
   writers.forEach(writer => writer.mockRestore());
 }
});

it('历史望诊把带正常标记的舌质与舌苔显示为已记录（正常）', async () => {
 const data = useWorkbenchStore.getState().viewedRoundData!;
 const first = data.firstVisitSnapshot!;
 const original = first.intake_capture.current[0];
 const current = [
   { ...original, key: '四诊.望诊.舌象.舌质.颜色', state: 'denied' as const, value: '淡红(正常)' },
   { ...original, key: '四诊.望诊.舌象.舌苔.质地', state: 'denied' as const, value: ['薄润（正常）'] },
 ];
 useWorkbenchStore.setState({ viewRoundStep: 2, viewedRoundData: { ...data, firstVisitSnapshot: { ...first, intake_capture: { ...first.intake_capture, current } } } });
 await renderCenter();
 for (const fact of current) {
   const row = within(screen.getByTestId(`fact-${fact.key}`));
   expect(row.getByText('已记录（正常）').classList.contains('fact-status--syndrome')).toBe(true);
   expect(row.queryByText('明确否认')).toBeNull();
 }
 expect(useWorkbenchStore.getState().viewedRoundData?.firstVisitSnapshot?.intake_capture.current).toEqual(current);
});

it('复诊历史将归档事实声明区分为未查、无法判断、明确否认与未记录', async () => {
 useWorkbenchStore.setState({ viewRoundIndex: 1, viewedRoundData: { roundIndex: 1, workflowId: 'old-followup', sealed: true, archivedState: 'ARCHIVED_READONLY', result: null, review: null, decision: null, followUpSnapshot: { execution_report: {}, collection_answers: [], last_surface: null, fixed_facts: [
   { fact_key: '四诊.望诊.舌象.舌苔.颜色', binding_kind: 'unobserved' },
   { fact_key: '四诊.切诊.脉象.左尺', fact_status: 'unknown' },
   { fact_key: '四诊.问诊.寒热', fact_status: 'denied', fact_value: '无寒热' },
 ] } } });
 await renderCenter();
 const history = within(screen.getByLabelText('历史四诊采集'));
 expect(history.getAllByRole('button')).toEqual([history.getByTestId('history-missing-toggle')]);
 expect(within(history.getByTestId('fact-四诊.望诊.舌象.舌苔.颜色')).getByText('明确未查')).toBeTruthy();
 expect(within(history.getByTestId('fact-四诊.切诊.脉象.左尺')).getByText('无法判断')).toBeTruthy();
 const denied = within(history.getByTestId('fact-四诊.问诊.寒热'));
 expect(denied.getByText('明确否认')).toBeTruthy();
 expect(denied.getByText('无寒热')).toBeTruthy();
 fireEvent.click(history.getByTestId('history-missing-toggle'));
 expect(within(history.getByTestId('fact-四诊.闻诊.语声')).getByText('未记录')).toBeTruthy();
});

it('复诊历史完整呈现执行及核对答案', async () => {
 useWorkbenchStore.setState({ viewRoundIndex: 1, viewedRoundData: { roundIndex: 1, workflowId: 'old-followup', sealed: true, archivedState: 'ARCHIVED_READONLY', result: null, review: null, decision: null, followUpSnapshot: { execution_report: { actual_doses: 2, original_text: '实际服了两剂' }, collection_answers: [{ question: '近况如何', answer: '已有改善' }], fixed_facts: [], last_surface: null } } });
 await renderCenter(); expect(screen.getByText('实际服了两剂')).toBeTruthy(); expect(screen.getByText('近况如何')).toBeTruthy(); expect(screen.getByText('已有改善')).toBeTruthy(); expect(screen.queryByTestId('page-action-bar')).toBeNull();
});
it.each([
 ['保存的诉求原文', '保存的诉求原文'],
 ['  ', '未记录'],
])('历史诉求卡片按实际内容显示 %j', async (chiefComplaint, expected) => {
 const data = useWorkbenchStore.getState().viewedRoundData!;
 const first = data.firstVisitSnapshot!;
 useWorkbenchStore.setState({ viewedRoundData: { ...data, firstVisitSnapshot: { ...first,
   step1_intake: { ...first.step1_intake, entry: { source: 'operator', plainLabel: '' }, chief_complaint: chiefComplaint },
 } } });
 await renderCenter();
 const card = within(screen.getByRole('heading', { name: '诉求与特征' }).closest('section')!);
 expect(card.getByText(expected)).toBeTruthy();
 if (chiefComplaint.trim()) expect(card.queryByText('未记录')).toBeNull();
});
it('历史右栏全量展示同轮方剂审核，返回无结果的活跃轮次为空', async () => {
 const s = useWorkbenchStore.getState(); useWorkbenchStore.setState({ viewedRoundData: { ...s.viewedRoundData!, result: { inference: { syndrome: '历史证型', prescription_name: '历史方剂', herbs: [{ name: '历史药味', dose_gram: 3, processing: '炙' }], rationale: '完整历史依据', suggested_doses: 2 }, review: { opinion: '历史完整审核', decision: 'pass' } }, review: { opinion: '历史完整审核', decision: 'pass' }, decision: 'pass' } } as never);
 render(<RightSide />); expect(screen.getByText('历史方剂')).toBeTruthy(); expect(screen.getByText('历史药味')).toBeTruthy(); expect(screen.getAllByText('历史完整审核').length).toBeGreaterThan(0); expect(screen.queryByTestId('action-confirm')).toBeNull(); expect(screen.queryByTestId('action-save-draft')).toBeNull();
 fireEvent.click(screen.getByRole('button', { name: '返回当前分析' })); expect(screen.getByTestId('right-pure-empty')).toBeTruthy(); expect(screen.queryByText('历史方剂')).toBeNull();
});

it('首步与第三步回看同一份快捷体感', async () => {
 const data = useWorkbenchStore.getState().viewedRoundData!;
 const first = data.firstVisitSnapshot!;
 useWorkbenchStore.setState({ viewedRoundData: { ...data, firstVisitSnapshot: { ...first,
   step1_intake: { ...first.step1_intake, quick_sensations: { triggers: ['受凉吹风'], sensations: ['怕冷/恶寒'], patterns: ['夜间明显'] } },
 } } });
 await renderCenter();
 const verify = () => {
   const card = within(screen.getByRole('heading', { name: '快捷体感与诱因' }).closest('section')!);
   for (const text of ['受凉吹风', '怕冷/恶寒', '夜间明显']) expect(card.getByText(text)).toBeTruthy();
 };
 verify();
 fireEvent.click(screen.getByRole('button', { name: '3. 核对与推演' }));
 verify();
});

// 组件单元层：旧历史摘要不得借用当前档案或草稿。
it('旧历史摘要缺失字段不跨档借用活动输入', async () => {
 const data = useWorkbenchStore.getState().viewedRoundData!;
 useWorkbenchStore.setState({ profileInput: { name: '当前档案姓名' }, chiefComplaint: '当前档案困扰', viewedRoundData: { ...data, firstVisitSnapshot: undefined, inputSummary: {} } } as never);
 await renderCenter();
 const history = within(screen.getByTestId('history-page'));
 expect(history.queryByText('当前档案姓名')).toBeNull();
 expect(history.queryByText('当前档案困扰')).toBeNull();
 expect(history.getAllByText('未记录')).toHaveLength(2);
});
