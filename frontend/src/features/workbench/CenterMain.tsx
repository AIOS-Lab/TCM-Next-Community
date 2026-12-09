import { suggestedDoseLabel } from './recommendationDisplay';
import React from 'react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import Step1Intake from './Step1Intake';
import GenUIWorkSurface from './GenUIWorkSurface';
import Step3Review from './Step3Review';
import FollowUpEntryStage from './FollowUpEntryStage';
import FollowUpConsult from './FollowUpConsult';
import FollowUpResult from './FollowUpResult';
import StageHeader from './StageHeader';
import HistoryFourDiagnosisReadonly from './HistoryFourDiagnosisReadonly';
import PageFrame from './PageFrame';
import type { IntakeFact } from '../../api/intake';


const historyLabels: Record<string, string> = {
 triggers: '常见诱因', sensations: '突出体感', patterns: '发作规律', pregnancy_status: '妊娠', lactation_status: '哺乳',
 surgery_history: '手术史', surgery_detail: '手术详情', phone: '联系电话', birth_year: '出生年份', relationship_tag: '关系标签', menstrual_status: '生理期', values: '记录内容', chronicDiseases: '慢病史', surgeryHistory: '手术史',
 execution: '实际执行', medication_kind: '使用类型', actual_medications: '实际使用内容', kind: '类型', doses_taken: '实际剂数', administration_consistency: '煎服一致性', regimen_note: '执行原话', medication_changes: '使用变化', status: '状态', detail: '详情', timing_consistency: '时间一致性', period_change: '期间变化', period_change_detail: '变化详情', interval_text: '距今间隔', time_events: '执行时间', operator_text: '经过原话', actual_product_name: '实际使用名称', started_at: '开始时间', stopped_at: '结束时间', occurred_at: '发生时间', deviation_detail: '偏差说明',
 name: '姓名', gender: '性别', sex: '性别', age: '年龄', height: '身高', weight: '体重', menstrualStatus: '生理期',
 chronic_diseases: '慢病', allergies: '过敏', surgeries: '手术', state: '记录状态', items: '记录内容', description: '具体情况',
 onset_time: '起病时间', original_text: '经过原话', time_interval_to_now: '距今间隔', progression_trend: '变化趋势', past_treatments: '既往处置',
 timing_text: '处置时间', response_text: '处置反应', plainLabel: '目录特征', tcmLabel: '辨证锚点', diseaseId: '目录项目', groupId: '目录分组',
 usage_status: '使用情况', adherence: '依从性', actual_doses: '实际剂数', frequency: '频次', start_date: '开始日期', end_date: '结束日期',
 execution_status: '执行情况', taken_status: '使用情况', taken_doses: '实际剂数', actual_frequency: '实际频次', narrative: '经过原话',
 question: '核对问题', label: '问题', answer: '回答', value: '记录内容', question_text: '核对问题', answer_text: '回答',
};
const historyValues: Record<string, string> = { operator: '操作者确认', operator_stated: '操作者陈述', day: '明确日期', relative: '相对时间', has: '有记录', none_recorded: '无记录', uncollected: '未采', executed: '已执行', not_executed: '未执行', partially_executed: '部分执行', as_prescribed: '按建议执行', not_as_prescribed: '未按建议执行', unable_to_confirm: '无法确认', unused: '未使用', main_formula: '参考方剂', cpm: '中成药', both: '方剂与中成药', other: '其他', consistent: '一致', deviated: '有偏差', changed: '有变化', marked_improvement: '明显改善', slight_improvement: '略有改善', worse: '加重', new_discomfort: '出现新不适', male: '男', female: '女', unknown: '未知', unobserved: '未查', unconfirmed: '待确认', present: '有记录', denied: '明确否认', observed: '已记录', worsening: '加重', fluctuating: '反复波动', improving: '改善', sudden: '突然出现', unchanged: '无变化', full: '完整执行', partial: '部分执行', none: '未执行', taken: '已使用', not_taken: '未使用', yes: '是', no: '否' };
const SKIP_SNAPSHOT_KEYS = new Set(['schema_version', 'time_source', 'time_precision', 'recorded_at', 'reference_date', 'source', 'timezone_offset_minutes', 'precision', 'command_id', 'expected_version', 'reference_hash', 'source_revision', 'question_id', 'field_id', 'fact_key', 'confirmed_by', 'described_at', 'recommendation_id', 'run_id', 'target_version', 'reported_at', 'execution_origin', 'coherence_warning', 'actual_description', 'event_id', 'confirmed_at', 'source_message_id', 'normalization', 'local_date']);
function formatSnapshotEpoch(val: number): string {
 const ms = val < 1e12 ? val * 1000 : val;
 const d = new Date(ms);
 if (Number.isNaN(d.getTime())) return String(val);
 const pad = (n: number) => String(n).padStart(2, '0');
 return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function hasMeaningfulValue(v: unknown): boolean {
 if (v === null || v === undefined) return false;
 if (typeof v === 'string') return v.trim().length > 0;
 if (Array.isArray(v)) return v.some(hasMeaningfulValue);
 if (typeof v === 'object') return Object.entries(v).some(([k, sub]) => !SKIP_SNAPSHOT_KEYS.has(k) && hasMeaningfulValue(sub));
 return true;
}
function SnapshotValues({ value, fieldKey }: { value: unknown; fieldKey?: string }) {
 if (value === null || value === undefined || value === '') return <span>未记录</span>;
 if (Array.isArray(value)) return <div className="history-value-list">{value.length ? value.map((v, i) => <SnapshotValues key={i} value={v} />) : '未记录'}</div>;
 if (typeof value === 'object') {
   const entries = Object.entries(value).filter(([k, v]) => !SKIP_SNAPSHOT_KEYS.has(k) && hasMeaningfulValue(v));
   if (!entries.length) return <span>未记录</span>;
   return <dl className="history-fields">{entries.map(([k, v]) => <div key={k}><dt>{historyLabels[k] ?? '补充信息'}</dt><dd><SnapshotValues value={v} fieldKey={k} /></dd></div>)}</dl>;
 }
 if (fieldKey === 'state' && value === 'none') return <span>无</span>;
 if (fieldKey === 'surgery_history' || fieldKey === 'surgeryHistory') {
   if (value === 'none') return <span>无手术史</span>;
   if (value === 'has') return <span>有既往手术</span>;
   if (value === 'uncollected') return <span>未采</span>;
 }
 if ((fieldKey === 'started_at' || fieldKey === 'stopped_at' || fieldKey === 'occurred_at') && typeof value === 'number' && value > 1e9) {
   return <span>{formatSnapshotEpoch(value)}</span>;
 }
 return <span>{historyValues[String(value)] ?? String(value)}</span>;
}
function toIntakeFacts(items: unknown[]): IntakeFact[] {
  return items.flatMap((raw, idx) => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    if (typeof item.key === 'string' && typeof item.state === 'string') {
      return [item as unknown as IntakeFact];
    }
    const key = typeof item.fact_key === 'string' ? item.fact_key : '';
    if (!key) return [];
    const state: IntakeFact['state'] = item.binding_kind === 'unobserved'
      ? 'unobserved'
      : item.fact_status === 'denied' || item.fact_status === 'unknown' || item.fact_status === 'observed'
        ? item.fact_status
        : 'observed';
    const rawValue = item.fact_value;
    const value: IntakeFact['value'] = state === 'unknown' || state === 'unobserved'
      ? null
      : Array.isArray(rawValue) ? rawValue.map(String) : rawValue != null ? String(rawValue) : null;
    return [{
      fact_id: String(item.answer_id ?? `hist-fixed-${idx}`),
      key,
      state,
      value_kind: Array.isArray(rawValue) ? 'multi_enum' : value === null ? 'none' : 'enum',
      value,
      time_scope: 'current',
      source: { kind: 'operator' },
      captured_at: '',
      fact_revision: 1,
    }];
  });
}

function followUpQaPairs(follow: { collection_answers?: unknown[]; last_surface?: unknown }) {
  const answers = Array.isArray(follow.collection_answers) ? follow.collection_answers : [];
  const surface = follow.last_surface as { questions?: Array<{ question_id?: string; text?: string; options?: Array<{ option_id?: string; label?: string }> }> } | null | undefined;
  const questions = Array.isArray(surface?.questions) ? surface!.questions : [];
  const qMap = new Map(questions.map((q) => [q.question_id, q]));
  const grouped = new Map<string, { question: string; answers: string[] }>();
  for (const [idx, raw] of answers.entries()) {
    if (!raw || typeof raw !== 'object') continue;
    const ans = raw as Record<string, unknown>;
    const qid = typeof ans.question_id === 'string' ? ans.question_id : '';
    if (qid.startsWith('fixed.')) continue;
    const q = qid ? qMap.get(qid) : undefined;
    const directQuestion = typeof ans.question === 'string' ? ans.question : typeof ans.question_text === 'string' ? ans.question_text : typeof ans.label === 'string' ? ans.label : '';
    const optIds = Array.isArray(ans.option_ids) ? ans.option_ids.map(String) : [];
    const labels = optIds.map((oid) => q?.options?.find((o) => o.option_id === oid)?.label || '').filter(Boolean);
    const directAnswer = typeof ans.answer === 'string' ? ans.answer : typeof ans.answer_text === 'string' ? ans.answer_text : typeof ans.value === 'string' ? ans.value : '';
    const fallbackVal = typeof ans.text === 'string' && ans.text.trim() ? ans.text.trim()
      : ans.fact_value != null ? String(ans.fact_value)
      : ans.fact_status === 'unknown' ? '不确定'
      : ans.binding_kind === 'unobserved' ? '未采集' : directAnswer;
    const textVal = labels.join('、') || fallbackVal;
    if (!textVal) continue;
    const groupKey = qid || directQuestion || `qa-${idx}`;
    const factTopic = typeof ans.fact_key === 'string' && ans.fact_key.trim() ? ans.fact_key.replace(/^四诊\.[^.]+\./, '') : '';
    const entry = grouped.get(groupKey) ?? { question: q?.text || directQuestion || factTopic || '复诊核对问题', answers: [] };
    if (!entry.answers.includes(textVal)) entry.answers.push(textVal);
    grouped.set(groupKey, entry);
  }
  return Array.from(grouped.values());
}

function HistoryPage() {
 const s = useWorkbenchStore(); const data = s.viewedRoundData;
 const first = data?.firstVisitSnapshot; const follow = data?.followUpSnapshot; const step = s.viewRoundStep ?? 3;
 const entry = first?.step1_intake.entry;
 const complaint = first?.step1_intake.chief_complaint?.trim();
 const hasEntry = hasMeaningfulValue(entry);
 const summaryComplaint = (data?.inputSummary as { chief_complaint?: unknown } | undefined)?.chief_complaint;
 const recordedComplaint = typeof summaryComplaint === 'string' ? summaryComplaint.trim() : '';
 const followQa = follow ? followUpQaPairs(follow) : [];
 const followFixed = follow ? toIntakeFacts(follow.fixed_facts ?? []) : [];
 return <PageFrame title="本轮采集事实" testId="history-page">
 <h2 className="history-page-title">本轮采集事实</h2>
 <div className="stage-view-banner history-action-bar"><span>当前为已归档历史记录，仅作对照参考</span><button type="button" className="btn btn-sm btn-ghost" onClick={s.returnToActiveRound}>返回当前分析</button></div>
 {s.roundViewStatus === 'loading' ? <p role="status">正在读取历史分析…</p> : s.roundViewStatus === 'error' ? <div role="alert"><p>{s.roundViewError}</p><button className="btn" onClick={() => void s.selectRoundView(s.viewRoundIndex!, s.viewRoundStep ?? undefined)}>重试读取</button></div> : first ? <>
 {step !== 2 && <div className="history-overview"><section className="section-card"><h3>当时的健康档案</h3><SnapshotValues value={first.step1_intake.profile_snapshot} /></section><section className="section-card"><h3>诉求与特征</h3>
   {hasEntry && <SnapshotValues value={entry} />}
   {complaint && <p className="review-complaint-band">{first.step1_intake.chief_complaint}</p>}
   {!hasEntry && !complaint && <p>未记录</p>}
 </section>{first.step1_intake.quick_sensations && <section className="section-card">
   <h3>快捷体感与诱因</h3>
   <SnapshotValues value={first.step1_intake.quick_sensations} />
 </section>}{step === 1 && <><section className="section-card"><h3>安全排查</h3><SnapshotValues value={first.step1_intake.safety_screen} /></section><section className="section-card"><h3>时间与既往过程</h3><SnapshotValues value={first.step1_intake.time_process} /></section></>}</div>}
 {step !== 1 && <section aria-label={step === 2 ? '历史四诊采集' : '历史核对总览'}><h3>{step === 2 ? '四诊采集' : '全部四诊事实核对'}</h3><HistoryFourDiagnosisReadonly facts={first.intake_capture.current} /></section>}
 </> : follow ? <><div className="history-overview"><section className="section-card"><h3>前次 AI 方剂建议 · 只读</h3>{data?.previousResult ? <><p>{data.previousResult.prescription_name}</p><p>{data.previousResult.syndrome}</p><p>{data.previousResult.herbs?.map(h => `${h.name} ${h.dose_gram == null ? "原单位保留" : `${h.dose_gram} 克`}`).join("、")}</p><p>{data.previousResult.decoction_instructions}</p><p>建议剂数：{suggestedDoseLabel(data.previousResult)}</p></> : <p>前次建议未提供完整记录。</p>}</section><section className="section-card"><h3>实际执行报告</h3><SnapshotValues value={follow.execution_report} /></section><section className="section-card"><h3>复诊核对问答</h3>{followQa.length ? <dl className="history-fields">{followQa.map((qa, idx) => <div key={idx}><dt>{qa.question}</dt><dd>{qa.answers.join('、')}</dd></div>)}</dl> : <p className="t-muted">未记录额外核对问答</p>}</section></div><section aria-label="历史四诊采集"><h3>四诊采集</h3><HistoryFourDiagnosisReadonly facts={followFixed} /></section></> : data?.inputSummary ? <div className="history-overview"><section className="section-card"><h3>当时的健康档案</h3><SnapshotValues value={null} /></section><section className="section-card"><h3>诉求与特征</h3><p>{recordedComplaint || '未记录'}</p><p className="t-meta">该历史分析未保存分步采集明细，右侧保留已归档方剂与审核记录。</p></section></div> : <p role="alert">历史页面数据不完整，请重试读取。</p>}
 </PageFrame>;
}

export default function CenterMain() {
  const step = useWorkbenchStore((s) => s.step);
  const viewStep = useWorkbenchStore((s) => s.viewStep);
  const leaveStageView = useWorkbenchStore((s) => s.leaveStageView);
  const displayStep = viewStep ?? step;
  const encounterContext = useWorkbenchStore((s) => s.encounterContext);
  const result = useWorkbenchStore((s) => s.result);
  const viewRoundIndex = useWorkbenchStore((s) => s.viewRoundIndex);
  const viewedRoundData = useWorkbenchStore((s) => s.viewedRoundData);
  const roundViewStatus = useWorkbenchStore((s) => s.roundViewStatus);
  const roundViewError = useWorkbenchStore((s) => s.roundViewError);
  const returnToActiveRound = useWorkbenchStore((s) => s.returnToActiveRound);

  const sIsClosed = useWorkbenchStore((s) => s.phase === 'closed');
  const isFollowUp = encounterContext.kind === 'follow_up';
  const followUp = isFollowUp ? encounterContext : null;

  // 第一步的 PageFrame 已承载“初次分析 / 诉求与特征 / 当前任务”，
  // 再叠加阶段头只会重复同一标题与状态，并挤占本就紧张的纵向空间。


  return (
    <div
      className="center-main"
      data-testid="center-main"
      style={{
        backgroundColor: 'var(--bg-app)',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <StageHeader />
      {viewStep !== null && viewRoundIndex === null && (
        <div className="stage-view-banner" role="status">
          <span>只读回看，不重跑分析、不清除结果</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={leaveStageView}>返回当前阶段</button>
        </div>
      )}
      <div
        id="center-scroll"
        data-center-scroll="true"
        className="center-main-body"
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          overflowY: 'hidden',
          overflowX: 'hidden',
        }}
      >
        {viewRoundIndex !== null ? (
          <HistoryPage key={viewRoundIndex} />
        ) : followUp ? (
          step === 4 && followUp.feedbackSessionId && followUp.sourceEpisodeId ? (
            <FollowUpConsult
              key={followUp.feedbackSessionId}
              profileId={followUp.profileId}
              sourceEpisodeId={followUp.sourceEpisodeId}
              sourceWorkflowId={followUp.sourceWorkflowId || ''}
              feedbackSessionId={followUp.feedbackSessionId}
            />
          ) : step === 4 && result ? (
            <FollowUpResult />
          ) : followUp.stage === 'analyze' && followUp.workflowId ? (
            <Step3Review />
          ) : followUp.profileId && followUp.sourceEpisodeId && followUp.sourceWorkflowId ? (
            <FollowUpEntryStage
              profileId={followUp.profileId}
              sourceEpisodeId={followUp.sourceEpisodeId}
              sourceWorkflowId={followUp.sourceWorkflowId}
            />
          ) : (
            <div className="page-empty-state">
              当前记录缺少可核验的前次分析来源，不能进入复诊。
            </div>
          )
        ) : (
          <fieldset disabled={viewStep !== null || sIsClosed} aria-label={viewStep !== null || sIsClosed ? '回看阶段内容' : undefined} style={{ display: 'contents' }}>
            {displayStep === 1 && <Step1Intake />}
            {displayStep === 2 && <GenUIWorkSurface />}
            {displayStep === 3 && <Step3Review />}
          </fieldset>
        )}
      </div>
    </div>
  );
}
