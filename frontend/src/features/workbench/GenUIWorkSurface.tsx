import { UiInput, UiTextarea, UiCapsule } from '../../components/ui';
import React, { useEffect, useMemo, useState } from 'react';
import { apiPost } from '../../lib/client';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  PanelLeftOpen,
  Pencil,
  Sparkles,
} from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { AssemblyQuestion, CandidateFactItem, ConfirmedFactItem } from './types';
import PageFrame from './PageFrame';
import { fieldFor, formatFixedFactOption } from './factCatalog';
import type { SupplementQuestion } from '../../api/intake';
import FixedFourDiagnosis from './FixedFourDiagnosis';

const ROLE_LABEL: Record<AssemblyQuestion['role'], string> = {
  fast_track: '快速判断',
  differentiation: '需要区分',
  four_diagnostic: '客观补充',
  safety: '安全核对',
  followup_outcome: '本次变化',
};

const KIND_HINT: Record<AssemblyQuestion['kind'], string> = {
  single_choice: '单选',
  multi_choice: '可多选',
  visual_choice: '看图选择',
  text: '文字补充',
};

/** 三态语义：未点选不等于正常，也不等于已排除。 */
const TRICHOICE_HINT = '不确定＝本人无法判断；未采集＝本次没有查看或没有条件查看。两者都不等于正常。';

type SelectedState = 'observed' | 'unknown' | 'unobserved' | 'empty';

function factState(
  q: AssemblyQuestion,
  confirmedFacts: Record<string, ConfirmedFactItem>,
): SelectedState {
  const keys = q.options.map((o) => o.factKey).filter(Boolean);
  if (!keys.length) return 'empty';
  const states = keys.map((k) => confirmedFacts[k]?.status).filter(Boolean);
  if (states.includes('observed')) return 'observed';
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('unobserved')) return 'unobserved';
  return 'empty';
}

function selectedIds(
  q: AssemblyQuestion,
  confirmedFacts: Record<string, ConfirmedFactItem>,
): string[] {
  return q.options
    .filter((o) => {
      const f = confirmedFacts[o.factKey];
      return f?.status === 'observed' && f.factVal === o.factVal;
    })
    .map((o) => o.optionId);
}

function optionSelected(
  q: AssemblyQuestion,
  optionId: string,
  confirmedFacts: Record<string, ConfirmedFactItem>,
): boolean {
  return selectedIds(q, confirmedFacts).includes(optionId);
}

/** 可见性只由父问题已选选项决定，不引入任何概率或评分。 */
function isVisible(
  q: AssemblyQuestion,
  confirmedFacts: Record<string, ConfirmedFactItem>,
  all: AssemblyQuestion[],
): boolean {
  if (!q.visibleWhen) return true;
  const parent = all.find((x) => x.questionId === q.visibleWhen?.questionId);
  if (!parent) return false;
  const ids = selectedIds(parent, confirmedFacts);
  return q.visibleWhen.optionIds.some((id) => ids.includes(id));
}

export default function GenUIWorkSurface() {
  const s = useWorkbenchStore();
  const readOnly = s.viewStep !== null || s.viewRoundIndex !== null || s.phase === 'closed' || s.episodeRounds.some((round) => round.workflow_id === s.workflowId && round.archived_state === 'ARCHIVED_READONLY');
  const {
    anchor,
    confirmedFacts,
    setConfirmedFact,
    removeConfirmedFact,
    setUnknownFact,
    declareUnchecked,
    candidateFacts,
    setCandidateFacts,
    confirmCandidateFact,
    discardCandidateFact,
    getEvidenceCompleteness,
    setStep,
    supplementState,
    supplementQuestions,
    supplementError,
    retrySupplement,
    assemblyState,
    assemblyQuestions,
  } = s;

  const [safetyOpen, setSafetyOpen] = useState(true);
  const [detailOpen, setDetailOpen] = useState(false);
  const [textAnswers, setTextAnswers] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editVal, setEditVal] = useState('');

  useEffect(() => {
    const scenario = s.encounterContext?.kind === 'follow_up' ? 'follow_up' : 'first_visit';
    void apiPost('/workbench/warmup', { scenario }).catch(() => undefined);
  }, [s.encounterContext?.kind]);

  const completeness = getEvidenceCompleteness();
  const displayableSupplements = supplementQuestions.filter(question => !s.captureCurrent.some(fact => fact.key === question.target_key));
  const contextSummary = [s.chiefComplaint.trim(), anchor?.plainLabel, s.timeProcess?.onset_time ?? s.timeProcess?.time_interval_to_now,
    ...(s.timeProcess?.past_treatments.items.map(item => item.description) ?? [])].filter(Boolean).join(' · ');
  const visibleCandidates = candidateFacts.filter((c) => c.status !== 'discarded');

  const eligibleQuestions = assemblyQuestions.filter((q) => !q.options.some((o) => {
    if (fieldFor(o.factKey)) return true;
    const currentFact = s.captureCurrent.find((fact) => fact.key === o.factKey && (fact.state === 'observed' || fact.state === 'denied'));
    if (!currentFact) return false;
    return confirmedFacts[o.factKey]?.source === 'operator_input' || currentFact.source?.kind === 'confirmed_candidate';
  }));
  const fastTrack = eligibleQuestions.filter((q) => q.role === 'fast_track');
  const safety = eligibleQuestions.filter((q) => q.role === 'safety');
  const mainQuestions = eligibleQuestions.filter(
    (q) => q.role !== 'fast_track' && q.role !== 'safety' && q.tier !== 'C_DETAIL',
  );
  const detailQuestions = eligibleQuestions.filter(
    (q) => q.role !== 'fast_track' && q.role !== 'safety' && q.tier === 'C_DETAIL',
  );

  /** 分流效果只决定采集详略提示，不作为任何阈值、命中率或证型概率。 */
  const routeHint = useMemo(() => {
    const chosen = assemblyQuestions.filter((q) => q.role === 'fast_track').flatMap((q) =>
      q.options.filter((o) => optionSelected(q, o.optionId, confirmedFacts)).map(() => q.routeEffect),
    );
    if (chosen.includes('full')) return '当前按完整采集展开，仍可不回答任何医学问题';
    if (chosen.includes('verify_and_differentiate')) return '已按快速通道展开，并保留重点鉴别问题';
    if (chosen.includes('verify')) return '已按快速通道展开，其余问题为可选核验';
    return '尚未选择快速判断，以下为常规采集；每一问都可以跳过';
  }, [assemblyQuestions, confirmedFacts]);

  const chooseOption = async (q: AssemblyQuestion, optionId: string) => {
    if (!(await s.prepareFactEdit())) return;
    const opt = q.options.find((o) => o.optionId === optionId);
    if (!opt) return;
    if (optionSelected(q, optionId, confirmedFacts)) {
      removeConfirmedFact(opt.factKey);
      return;
    }
    setConfirmedFact(opt.factKey, opt.factVal, 'operator_confirmed');
  };

  const markUnknown = async (q: AssemblyQuestion) => {
    if (!(await s.prepareFactEdit())) return;
    q.options.forEach((o) => {
      if (o.factKey) setUnknownFact(o.factKey);
    });
  };

  const markUnobserved = async (q: AssemblyQuestion) => {
    if (!(await s.prepareFactEdit())) return;
    q.options.forEach((o) => {
      if (o.factKey) declareUnchecked(o.factKey);
    });
  };

  const clearQuestion = async (q: AssemblyQuestion) => {
    if (!(await s.prepareFactEdit())) return;
    q.options.forEach((o) => {
      if (o.factKey) removeConfirmedFact(o.factKey);
    });
  };

  const handleNextStep = () => {
    setStep(3);
  };

  const renderQuestion = (q: AssemblyQuestion) => {
    if (!isVisible(q, confirmedFacts, assemblyQuestions)) return null;
    const state = factState(q, confirmedFacts);
    const answered = state !== 'empty' || (q.kind === 'text' && (textAnswers[q.questionId] ?? '').trim());
    return (
      <div
        key={q.questionId}
        data-testid={`question-${q.questionId}`}
        data-role={q.role}
        className="section-card ui-section-card"
      >
        <div  className="collection-row-description">
          <div  className="collection-stack-field">
            <span  className="collection-note-primary">{q.text}</span>
            {q.reason && (
              <span  className="collection-note-secondary">
                {q.reason}
              </span>
            )}
          </div>
          <div  className="collection-row-annotation">
            {q.required && (
              <span  className="collection-note-tertiary">
                安全必读
              </span>
            )}
            <span  className="collection-note-detail">
              {KIND_HINT[q.kind]}
            </span>
          </div>
        </div>

        {q.kind === 'text' ? (
          <UiTextarea
            value={textAnswers[q.questionId] ?? ''}
            onChange={(e) => setTextAnswers((prev) => ({ ...prev, [q.questionId]: e.target.value }))}
            placeholder="可以只写关键词；没有或不确定可留空"
            rows={2}
            className="collection-option-content"
          />
        ) : (
          <div  className="collection-row-group">
            {q.options.map((o) => {
              const on = optionSelected(q, o.optionId, confirmedFacts);
              return (
                <UiCapsule
                  key={o.optionId}
                  type="button"
                  data-testid={`option-${q.questionId}-${o.optionId}`}
                  aria-pressed={on}
                  className={/^(无|没有|不确定|不清楚|以上都没有)/.test(o.label) ? "is-neutral" : undefined}
                  onClick={() => void chooseOption(q, o.optionId)}
                  selected={on}
                >
                  {on && <Check size={12} />}
                  {o.label}
                </UiCapsule>
              );
            })}
          </div>
        )}

        <div  className="collection-row-notice">
          {q.kind !== 'text' && q.allowUnknown && (
            <button type="button" onClick={() => void markUnknown(q)} className="ui-capsule is-neutral" aria-pressed={state === 'unknown'}>
              不确定
            </button>
          )}
          {q.kind !== 'text' && q.allowUnobserved && (
            <button type="button" onClick={() => void markUnobserved(q)} className="ui-capsule is-neutral" aria-pressed={state === 'unobserved'}>
              未采集
            </button>
          )}
          {answered && (
            <button type="button" onClick={() => void clearQuestion(q)} className="ui-capsule">
              清除
            </button>
          )}
          <span  className="collection-note-context">
            {state === 'observed' && '已记录；可随时改选或清除'}
            {state === 'unknown' && '已记为不确定，不按正常计算'}
            {state === 'unobserved' && '已记为未采集，不按正常计算'}
          </span>
          {q.evidenceRef && (
            <span  className="collection-note-summary">依据：{q.evidenceRef}</span>
          )}
        </div>
      </div>
    );
  };

  const renderCandidate = (c: CandidateFactItem) => (
    <div key={c.candidateId}  className="collection-row-warning">
      <span  className="collection-note-status">
        {c.originLabel ? `${c.originLabel}：` : ''}
        <strong  className="collection-surface-evidence">{c.factVal}</strong>
        <span  className="collection-surface-source">（{fieldFor(c.factKey)?.label ?? '补充所见'}）</span>
      </span>
      {editingId === c.candidateId ? (
        <>
          <UiInput
            value={editVal}
            onChange={(e) => setEditVal(e.target.value)}
            className="collection-note-content"
          />
          <button type="button" className="ui-capsule" onClick={() => { confirmCandidateFact(c.candidateId, editVal); setEditingId(null); }}>
            保存并确认
          </button>
          <button type="button" className="ui-capsule" onClick={() => setEditingId(null)}>取消</button>
        </>
      ) : (
        <>
          <button type="button" className="ui-capsule" onClick={() => confirmCandidateFact(c.candidateId)}>确认</button>
          <button type="button" className="ui-capsule" onClick={() => { setEditingId(c.candidateId); setEditVal(c.factVal); }}>
            <Pencil size={11} /> 修改
          </button>
          <button type="button" className="ui-capsule" onClick={() => discardCandidateFact(c.candidateId)}>撤销</button>
        </>
      )}
    </div>
  );

  return (
    <PageFrame
      testId="step2-question-page"
      eyebrow="初次分析"
      title="四诊深化"
      description="固定四诊可直接录入；后台补问只补关键缺口，失败不阻断核对。"
      status={<span className={`badge ${completeness.reached ? 'badge-accent' : 'badge-muted'}`}>{completeness.segment}</span>}
      actions={!readOnly && <div className="stage2-footer">
        <div className="stage2-progress" aria-label={`四诊采集进度：${completeness.score} 分，60 分为引导线`}>
          <span>已记录 <strong>{completeness.recordedCount}</strong> 项</span>
          <div className="stage2-progress-meters">{completeness.pillars.map(pillar =>
            <progress key={pillar.label} aria-label={pillar.label} title={`${pillar.label}：${pillar.score}/${pillar.max}`} max={pillar.max} value={pillar.score} />)}</div>
          <span className={`badge ${completeness.reached ? 'badge-accent' : 'badge-muted'}`}>{completeness.segment}</span>
          {completeness.missingSuggestions[0] && <span className="stage2-gap">{completeness.missingSuggestions[0]}</span>}
        </div>
        <div className="page-actions-row">
          <button type="button" className="btn" onClick={() => setStep(1)}><ArrowLeft size={14} /> 返回基本信息</button>
          <button type="button" className="btn btn-primary btn-page-primary" onClick={handleNextStep}>进入要素核对 <ArrowRight size={14} /></button>
        </div>
      </div>}
    >
      <div className="stage2-work-surface">
        <div className="stage2-context">
          {!readOnly && s.railCollapsed && <button type="button" className="btn btn-sm btn-ghost" onClick={() => s.setLeftRailOpen(true)}><PanelLeftOpen size={14} /> 展开左栏</button>}
          <div className="stage2-context-quote" title={contextSummary}>第一步已录诉求：<strong>{contextSummary || '暂无摘要'}</strong></div>
          <span>知道的直接点选，拿不准的可跳过（未选不代表正常）</span>
        </div>
        <FixedFourDiagnosis />
        {!readOnly && (supplementState === 'pending' || supplementState === 'failed' || supplementState === 'invalidated' || (supplementState === 'success' && displayableSupplements.length > 0)) &&
          <section className="stage2-supplement" aria-label="补充追问">
            <header className="stage2-section-heading"><div><b>肆</b><Sparkles size={15} /><h3>AI 补充追问</h3><small>只补固定四诊未覆盖的细节</small></div></header>
            {supplementState === 'pending' && <div className="stage2-supplement-notice" role="status">{supplementError || '正在补充关键细节，可继续录入四诊。'}</div>}
            {(supplementState === 'failed' || supplementState === 'invalidated') && <div className="stage2-supplement-notice" role="status">
              <span>{supplementError ?? '补问暂未就绪，可继续录入四诊。'}</span>
              <button type="button" className="btn btn-sm btn-ghost" disabled={assemblyState === 'assembling'} onClick={() => void retrySupplement()}>重试补问</button>
            </div>}
            {supplementState === 'success' && <div className="stage2-supplement-grid">{displayableSupplements.map(question =>
              <SupplementCard key={`${s.supplementRound?.id}:${question.target_key}`} question={question} />)}</div>}
          </section>}
      </div>
      <fieldset disabled={readOnly} className="collection-surface-check">
      {assemblyState === 'failed' && (
        <div role="alert"  className="collection-row-label">
          <AlertTriangle size={14} />
          <span>暂时无法生成补充问题。可继续录入四诊，或返回上一步重试。</span>
        </div>
      )}

      {assemblyQuestions.length > 0 && (
        <>
          {/* 安全题始终置顶且不可隐藏 */}
          {safety.length > 0 && (
            <div  className="collection-surface-indicator">
              <button type="button" onClick={() => setSafetyOpen((v) => !v)} className="collection-row-body">
                <span  className="collection-row-section">
                  <AlertTriangle size={14} /> 安全核对（不影响继续，但建议先看）
                </span>
                {safetyOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {safetyOpen && (
                <div  className="collection-stack-item">
                  {safety.map(renderQuestion)}
                </div>
              )}
            </div>
          )}

          {/* 快速判断：是否命中可直接验证的条文型模式 */}
          {fastTrack.length > 0 && (
            <section aria-label="快速判断"  className="collection-stack-message">
              <div  className="collection-row-card">
                <Sparkles size={15} color="var(--accent)" />
                <span  className="collection-note-entry">先做快速判断</span>
                <span  className="collection-note-feedback">命中后只收敛后续问题，不等于确诊</span>
              </div>
              <div  className="collection-note-progress">{routeHint}</div>
              {fastTrack.map(renderQuestion)}
            </section>
          )}

          {mainQuestions.length > 0 && (
            <section aria-label="进一步采集"  className="collection-stack-prompt">
              <div  className="collection-row-line">
                <Info size={15} color="var(--accent)" />
                <span  className="collection-note-result">根据当前输入继续采集</span>
              </div>
              {mainQuestions.map(renderQuestion)}
            </section>
          )}

          {detailQuestions.length > 0 && (
            <div>
              <button type="button" onClick={() => setDetailOpen((v) => !v)} className="collection-row-header">
                {detailOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                可选细节（{detailQuestions.length}）
              </button>
              {detailOpen && (
                <div  className="collection-stack-answer">
                  {detailQuestions.map(renderQuestion)}
                </div>
              )}
            </div>
          )}

          <div  className="collection-row-footer">
            <Info size={13}   className="collection-surface-track" />
            <span>{TRICHOICE_HINT}</span>
          </div>
        </>
      )}

      {/* 模型从自述中提炼的候选事实：必须经操作者确认后才入信封 */}
      {visibleCandidates.length > 0 && (
        <div  className="collection-surface-marker">
          <div  className="collection-row-meta">
            <span  className="collection-row-text">
              <Sparkles size={13} color="var(--accent)" /> 从自述中提炼、待确认的事实（{visibleCandidates.length}）
            </span>
            <button type="button" className="ui-capsule" onClick={() => setCandidateFacts([])}>全部清空</button>
          </div>
         {visibleCandidates.map(renderCandidate)}
        </div>
      )}

      </fieldset>
    </PageFrame>
  );
}

function SupplementCard({ question }: { question: SupplementQuestion }) {
  const [custom, setCustom] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const maxAnswer = Math.min(500 - [...`${question.topic.trim()}：`].length, 500 - [...`追问：${question.question}｜回答：`].length);
  const submit = async (value: string) => {
    setBusy(true);
    setNotice('');
    if (!await useWorkbenchStore.getState().answerSupplement(question, value)) setNotice('暂未记录，请检查内容后重试。');
    setBusy(false);
  };
  const unknown = async () => {
    setBusy(true);
    const initial = useWorkbenchStore.getState();
    if (await initial.prepareFactEdit()) {
      const current = useWorkbenchStore.getState();
      if (current.step === 2 && current.supplementQuestions.includes(question)) current.setUnknownFact(question.target_key);
    }
    setBusy(false);
  };
  return <article className="stage2-supplement-card">
    <small>{question.topic}</small><strong>{question.question}</strong>
    {question.answer_mode === 'choice' && <div className="stage2-options">
      {question.choices.map(choice => <UiCapsule key={choice} disabled={busy} onClick={() => void submit(choice)}>{formatFixedFactOption(choice)}</UiCapsule>)}
    </div>}
    {(custom || question.answer_mode === 'text') && <form className="stage2-supplement-input" onSubmit={event => { event.preventDefault(); void submit(text); }}>
      <UiInput aria-label={`补充${question.topic}`} maxLength={maxAnswer} value={text} placeholder="简短写下实际感受" onChange={event => setText(event.target.value)} />
      <button className="btn btn-sm" type="submit" disabled={busy || !text.trim()}>记录</button>
    </form>}
    <div className="stage2-supplement-actions">
      {question.answer_mode === 'choice' && <button className="btn btn-sm btn-ghost" type="button" aria-expanded={custom} onClick={() => setCustom(value => !value)}>自定义补充一句</button>}
      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void unknown()}>无法判断</button>
      <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => useWorkbenchStore.getState().dismissSupplement(question)}>跳过</button>
    </div>
    {notice && <span role="status">{notice}</span>}
  </article>;
}
