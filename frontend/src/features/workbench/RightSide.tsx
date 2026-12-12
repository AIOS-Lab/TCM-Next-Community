import { operatorMessage } from '../../lib/operatorMessage';
import { useEffect, useState } from 'react';
import { projectAnalysisRun, roundDiscussionScope } from '../../store/analysisRun';
import {
  Archive,
  Ban,
  Check,
  Leaf,
  MessageCircle,
  Save,
  ShieldAlert,
  History,
} from 'lucide-react';
import { isResultPanel, useWorkbenchStore } from '../../store/useWorkbenchStore';
import { listAnalysisRuns } from '../../api/analysisRuns';
import type { EvidenceView } from '../../types/api';
import { runConfirmTarget } from '../../api/commands';
import AgentProgress from './AgentProgress';
import ConsultPanel, { readableAnalysisText } from './ConsultPanel';
import type { Inference } from '../../types/api';
import ResultFlow from './ResultFlow';
import { RightDock } from './rightSide/RightDock';
import { AdjustDiffPanel } from './rightSide/AdjustDiffPanel';
import { RiskConfirmDialog } from './rightSide/RiskConfirmDialog';
import { useConfirmIntent } from './rightSide/useConfirmIntent';
import { useDraftActions } from './rightSide/useDraftActions';

// 右栏：核心辨证/治法/方名优先；药味克重；剂数 rationale；审核四态与异议；
// 证据与上下文折叠；第四阶段四动作（交流 / 草稿 / 归档 / 弃用）。
// hard_stop 时不显示可执行方剂与确认按钮。
export default function RightSide() {
  const recommendationGeneratedAt = useWorkbenchStore((s) => s.recommendationGeneratedAt);
  const isRestoredDraft = useWorkbenchStore((s) => s.isRestoredDraft);
  const {
    workflowId,
    profileId,
    episodeId,
    result: activeResult,
    review: activeReview,
    decision: activeDecision,
    phase: activePhase,
    agents,
    reviewRetryContext,
    thinking,
    confirmMeta,
    lowAckChecked,
    archivedWithRisk,
    generationId,
    backendDraft,
    draftOp,
    draftNotice,
    error,
    setLowAck,
    setError,
    finishArchive,
    setConfirmMeta,
    setBackendDraft,
    setDraftOp,
    setDraftNotice,
    setDraftVerification,
    applyDiscardSuccess,
    rightPanelTab,
    setRightPanelTab,
    adjustDiff,
    ensureEncounterScope,
    riskAckChecked,
    setRiskAckChecked,
    encounterContext,
    recordSelection,
    step,
    viewStep,
    viewRoundIndex, viewedRoundData, roundViewStatus, roundViewError, episodeRounds, markRoundSealed,
    artifactCollapsed,
    profileDeletionPending, rightFocused, toggleRightFocus, navigationEpoch,
  } = useWorkbenchStore();
  const railIconBarPx = useWorkbenchStore((s) => s.layoutConfig.railIconBarPx);
  const recordWaiting = !!recordSelection && (recordSelection.profileId !== profileId || (!!recordSelection.workflowId && recordSelection.workflowId !== workflowId) || (!!recordSelection.episodeId && recordSelection.episodeId !== episodeId));
  const recordReadOnly = recordSelection !== null && activePhase === 'closed';
  const bodyDisabled = profileDeletionPending || recordReadOnly || recordWaiting;
  const historical = viewRoundIndex !== null;
  const result = historical ? viewedRoundData?.result ?? null : activeResult;
  const review = historical ? viewedRoundData?.review ?? viewedRoundData?.result?.review ?? null : activeReview;
  const decision = historical ? viewedRoundData?.decision ?? null : activeDecision;
  const phase = historical ? 'closed' : activePhase;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [sealedWorkflow, setSealedWorkflow] = useState<string | null>(null);
  const inf: Inference | undefined = result?.inference;
  const reviewStatus = historical
    ? '未记录审核结果'
    : phase === 'running' && agents.review === 'run' && !error ? '审核中'
    : error && (reviewRetryContext || inf || agents.review === 'run') ? '审核未完成'
    : '待审核';
  const isFollowUp = encounterContext?.kind === 'follow_up';
  const isLow = decision === 'low_confidence';
  const runState = useWorkbenchStore(s => s.analysisRun);
  const run = runState.activeRun;
  const projection = projectAnalysisRun(runState);
  const stage2 = !recordWaiting && !!run && run.workflow_id === workflowId && !historical && viewStep === null && activePhase !== 'closed';
  const stagePack = projection.effective?.final_pack;
  const stageInference: Inference | undefined = stagePack?.inference ?? (projection.preview?.reasoning?.inference as Inference | undefined);
  const stageReview = stagePack?.review ?? projection.preview?.review;
  const stageEvidence = stagePack?.evidence ?? projection.preview?.evidence;
  const blocked = run?.state === 'blocked' || stageReview?.decision === 'hard_stop';
  const stageKey = stage2 ? JSON.stringify([runState.epoch, run.run_id, run.generation, profileId, episodeId]) : '';
  const targetKey = stage2 && projection.effective ? JSON.stringify(runConfirmTarget(projection.effective)) : '';
  const [riskTarget, setRiskTarget] = useState<string | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [retryError, setRetryError] = useState(false);
  useEffect(() => { setRiskTarget(null); }, [targetKey, stageKey, artifactCollapsed, rightPanelTab, runState.interrupted]);
  const needsRiskAck = stage2 ? !!projection.effective?.confirm.risk_ack_required : isLow || review?.band === 'amber' || review?.band === 'red';
  const sealed = historical || sealedWorkflow === workflowId || episodeRounds.some(r => r.workflow_id === workflowId && r.sealed);
  const latestSealedWorkflowId = [...episodeRounds]
    .filter((r) => r.sealed)
    .sort((a, b) => (b.round_index ?? -1) - (a.round_index ?? -1))[0]?.workflow_id ?? null;
  const canConfirm = !sealed && viewRoundIndex === null && (decision === 'pass' || isLow) && phase === 'awaiting' && !!confirmMeta && viewStep === null;
  const showHard = phase === 'hard_stop' || decision === 'hard_stop' || review?.decision === 'hard_stop';

  // R3-5 §6.2：研析入口仅在已有推演结论时可用；未推演时置灰并提示，不展示空壳对话。
  const discussionScope = stage2 && !blocked && !sealed && !bodyDisabled && profileId && episodeId ? roundDiscussionScope(runState) : null;
  const consultEnabled = stage2 ? !!discussionScope : !bodyDisabled && phase !== 'closed' && !!inf && !showHard && !sealed && viewStep === null;
  const stageCanArchive = stage2 && projection.canArchive && !useWorkbenchStore.getState().pendingRun && !blocked && !sealed && !bodyDisabled && !!confirmMeta;

  const historyWorkflow = historical ? viewedRoundData?.workflowId : activePhase === 'closed' ? workflowId : null;
  const historyIdentity = !recordWaiting && !profileDeletionPending && profileId && episodeId && historyWorkflow
    ? { profileId, episodeId, workflowId: historyWorkflow } : null;
  const historyTarget = historyIdentity && !historical && run && run.workflow_id === historyWorkflow && run.state === 'ready' && !run.restore
    ? { ...historyIdentity, runId: run.run_id, generation: run.generation } : historyIdentity;
  const canReadHistory = Boolean(historyTarget);
  const historyHasReferences = Boolean(inf?.knowledge_refs?.length || inf?.derivation?.basis_refs?.length);
  const historyEvidenceKey = historyIdentity && historyHasReferences && !result?.evidence?.items?.length && !showHard && !artifactCollapsed
    ? JSON.stringify([historyIdentity.profileId, historyIdentity.episodeId, historyIdentity.workflowId, navigationEpoch, recordSelection?.selectionId, viewRoundIndex]) : null;
  const [historyEvidence, setHistoryEvidence] = useState<{ key: string; evidence: EvidenceView } | null>(null);
  useEffect(() => {
    if (!historyEvidenceKey || !profileId || !episodeId || !historyWorkflow) return;
    let current = true;
    void listAnalysisRuns({ profile_id: profileId, episode_id: episodeId, workflow_id: historyWorkflow }).then(snapshot => {
      const evidence = snapshot?.ready?.final_pack.evidence ?? snapshot?.evidence;
      if (!current || snapshot?.workflow_id !== historyWorkflow || snapshot.state !== 'ready' || !evidence?.items.length) return;
      const references = [...(inf?.knowledge_refs ?? []), ...(inf?.derivation?.basis_refs ?? [])];
      const items = evidence.items.filter(item => references.some(ref => ref === item.id || ref === item.locator || ref === item.title));
      if (items.length) setHistoryEvidence({ key: historyEvidenceKey, evidence: { ...evidence, items } });
    }).catch(() => {});
    return () => { current = false; };
  }, [historyEvidenceKey, profileId, episodeId, historyWorkflow, inf]);
  useEffect(() => {
    if (rightPanelTab === 'consult' && !consultEnabled && !canReadHistory) setRightPanelTab('prescription');
  }, [rightPanelTab, consultEnabled, canReadHistory, setRightPanelTab]);

  const { pendingIntent, onConfirm } = useConfirmIntent({
    profileId, episodeId, workflowId, ensureEncounterScope, setError, confirmMeta,
    riskAckChecked, lowAckChecked, generationId, finishArchive, setDraftNotice,
    activePhase, historical, result, review, inf, isFollowUp, isLow, needsRiskAck,
    stage2, runState, projection, targetKey, setRiskTarget, isSubmitting, setIsSubmitting,
  });
  const { onSaveDraft, onDiscard } = useDraftActions({
    profileId, episodeId, workflowId, ensureEncounterScope, draftOp, confirmMeta,
    backendDraft, generationId, setDraftOp, setDraftNotice, markRoundSealed, setError,
    setDraftVerification, setBackendDraft, setConfirmMeta, applyDiscardSuccess,
    result, setSealedWorkflow, isSubmitting, setIsSubmitting,
  });

  // 第四步「肆·复诊」：仅采集阶段右栏保持清空；复诊受理中或已进入推演，
  // 右栏立即沿用首次分析的三席进度与方剂建议卡，避免操作者误判程序故障。

  const readOnly = historical || phase === 'closed' || sealed;
  const showHistoryFooter = readOnly || recordWaiting;
  const decisionStatus = sealed ? '历史分析 · 只读参考' : viewStep !== null
    ? '只读回看'
    : showHard
      ? '需要先处理安全提醒'
    : phase === 'closed'
      ? '已归档 · 只读参考'
      : phase === 'running'
        ? '正在分析'
        : canConfirm
          ? '待确认建议'
          : inf
            ? '建议已生成'
            : isFollowUp
              ? error ? '本次复诊推演未完成' : '本次复诊准备中'
              : '尚无当前建议';

  const errorGuide = error ? (() => {
    const preSubmitBlocked = /未提交归档/.test(error);
    const ambiguous = !preSubmitBlocked && /归档|保存|待核验|回执|超时|网络|未知|冲突/.test(error);
    return {
      title: preSubmitBlocked ? '归档前核验未通过' : ambiguous ? '保存结果需要核验' : '本次操作暂时没有完成',
      body: operatorMessage(error),
      input: '当前建议、风险确认与已填内容仍保留在本次分析中。',
      next: ambiguous
        ? '只执行保存结果核验，不要再次提交相同保存命令。'
        : '请按提示核对后再重试归档。',
      maybeDone: preSubmitBlocked ? '尚未提交归档请求，当前分析未完成保存。' : ambiguous ? '可能已完成，核验前不能当作成功或失败。' : '未获得成功回执。',
    };
  })() : null;

  const pureEmpty = !recordSelection && !stage2 && !inf && !showHard && !error && phase === 'idle' && viewRoundIndex === null && !(isFollowUp && step === 4);
  const focusToggle = isResultPanel({ phase: activePhase, recordSelection, viewRoundIndex, viewStep }) && <button type="button" className="btn" data-testid="right-focus-toggle" aria-pressed={rightFocused} onClick={toggleRightFocus}>{rightFocused ? '恢复对照' : '全宽聚焦'}</button>;
  const selected = rightPanelTab === 'consult' && (consultEnabled || canReadHistory) ? 'consult' : 'prescription';
  const select = setRightPanelTab;
  const panelHeader = (
      <div className="col-head side-decision-head rs-panel-head">
        <div className="seg-panel" role="tablist" aria-label="研析工作面" data-testid="seg-right-panel"
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + tabs.length + (event.key === 'ArrowLeft' ? -1 : 1)) % tabs.length;
            tabs[next]?.focus(); tabs[next]?.click();
          }}>
          {(['prescription', 'consult'] as const).map(tab => <button key={tab} type="button" role="tab" id={`p2-tab-${tab}`} aria-controls={`p2-panel-${tab}`} aria-selected={selected === tab} tabIndex={selected === tab ? 0 : -1} disabled={tab === 'consult' && !consultEnabled && !canReadHistory}
            data-testid={`panel-tab-${tab}`} title={tab === 'consult' && !consultEnabled && !canReadHistory ? '推演完成后可与 AI 研析化裁' : undefined} className={`seg-panel-item${selected === tab ? ' on' : ''}`} onClick={() => select(tab)}>
            {tab === 'consult' ? <><MessageCircle size={16} aria-hidden="true" />AI 讨论</> : <><Leaf size={16} aria-hidden="true" />研析结果</>}
          </button>)}
        </div>
        {!showHistoryFooter && <span className="side-decision-status" data-testid="side-decision-status" title={recommendationGeneratedAt === null ? (isRestoredDraft ? '原分析生成时间未知' : undefined) : (() => { const d = new Date(recommendationGeneratedAt < 1e12 ? recommendationGeneratedAt * 1000 : recommendationGeneratedAt); return `原建议生成于 ${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`; })()}>{decisionStatus}</span>}
        {focusToggle}
        <button type="button" className="btn" aria-label="收起右栏" data-testid="right-collapse-btn" onClick={() => useWorkbenchStore.getState().setRightPanelOpen(false)}>收起</button>
      </div>
  );
  if (artifactCollapsed) {
    return <RightDock railIconBarPx={railIconBarPx} rightPanelTab={rightPanelTab} hasInference={!!inf} phase={phase}
      setRightPanelTab={setRightPanelTab} canReadHistory={canReadHistory} consultEnabled={consultEnabled} showHard={showHard} decisionStatus={decisionStatus} />;
  }
  if (!recordSelection && !historical && isFollowUp && step === 4 && phase !== 'running' && phase !== 'awaiting' && phase !== 'hard_stop' && phase !== 'closed') {
    return (
      <aside className="col col-side side-decision-panel" data-testid="followup-right-empty">
        {panelHeader}
        <fieldset disabled={bodyDisabled} aria-label="当前档案分析现场" data-record-readonly={recordReadOnly ? 'true' : 'false'} style={{ display: 'contents' }}>
          <div className="scroll side-decision-body empty-hint">{error ? <div role="alert">{operatorMessage(error)} 请在本次采集区域点击“重新尝试”。</div> : '本次复诊生成的新建议将在此显示。'}</div>
        </fieldset>
      </aside>
    );
  }

  if (pureEmpty) return (
    <aside className="col col-side side-decision-panel" data-testid="right-pure-empty">
      {panelHeader}
      <fieldset disabled={bodyDisabled} aria-label="当前档案分析现场" data-record-readonly={recordReadOnly ? 'true' : 'false'} style={{ display: 'contents' }}>
        <div className="scroll side-decision-body empty-hint">完成采集并发起分析后，AI 方剂建议将在此显示。可随时收起右栏，继续整理信息。</div>
      </fieldset>
    </aside>
  );
  const retry = stage2 && !readOnly ? projection.retryRequest : null;
  const matchingPack = activeResult?.generation_id === stagePack?.generation_id && stagePack?.generation_id ? activeResult : stagePack;
  const displayPack = stage2 ? { ...matchingPack, inference: matchingPack?.inference ?? stageInference, evidence: matchingPack?.evidence ?? stageEvidence ?? undefined }
    : result && historyEvidence && historyEvidence.key === historyEvidenceKey ? { ...result, evidence: historyEvidence.evidence } : result;
  const hardBlocked = showHard || (stage2 && blocked);
  const riskDialogOpen = stageCanArchive && !!riskTarget && riskTarget === targetKey;
  const panelKey = JSON.stringify([workflowId, navigationEpoch, recordSelection?.selectionId, viewRoundIndex, viewStep, stageKey]);
  const openRisk = () => {
    if (!stageCanArchive) return;
    if (needsRiskAck) setRiskTarget(targetKey); else void onConfirm();
  };
  const resolveRetry = async (choice: 'regenerate' | 'keep_current') => {
    setRetryBusy(true); setRetryError(false);
    try { await useWorkbenchStore.getState().resolveReviewRetry(choice); }
    catch { setRetryError(true); } finally { setRetryBusy(false); }
  };
  const followUpSource = historical ? latestSealedWorkflowId || viewedRoundData?.workflowId : phase === 'closed' ? workflowId : null;
  const followUpFromFirst = !isFollowUp && !historical;
  return (
    <aside className="col col-side side-decision-panel p2-right" data-testid={isFollowUp && step === 4 ? 'followup-right-analysis' : undefined}>
      {panelHeader}
      {(discussionScope || (selected === 'consult' && (historyTarget || consultEnabled))) && <div role="tabpanel" hidden={selected !== 'consult'} className="p2-discussion-tab" id="p2-panel-consult" aria-labelledby="p2-tab-consult">
        {historyTarget ? <ConsultPanel mode="history" target={historyTarget} /> : discussionScope ? <ConsultPanel mode="round-readonly" scope={discussionScope} /> : <><ConsultPanel /><div className="rs-consult-return"><button type="button" className="btn btn-primary" onClick={() => select('prescription')}>返回 AI 方剂建议</button></div></>}
      </div>}
      <section role="tabpanel" hidden={selected !== 'prescription'} id="p2-panel-prescription" aria-labelledby="p2-tab-prescription" className="p2-result-panel">
      <div className="p2-result-content side-decision-body" aria-label="当前档案分析现场" data-record-readonly={recordReadOnly ? 'true' : 'false'}>
        <div className="rs-result-inner">
        {stage2 ? <AgentProgress key={stageKey} /> : phase === 'running' && !recordWaiting && <div className="side-progress-live is-ai-thinking"><div className="t-label">分析进度</div><AgentProgress /></div>}
        {errorGuide && !recordWaiting && (
          <div className="notice notice-error side-error-guide" role="alert" data-testid="workbench-error">
            <div className="side-error-title">{errorGuide.title}</div>
            <div>{errorGuide.body}</div>
            <div className="side-error-row"><span>输入是否保留</span><b>{errorGuide.input}</b></div>
            <div className="side-error-row"><span>下一步</span><b>{errorGuide.next}</b></div>
            <div className="side-error-row"><span>是否可能已完成</span><b>{errorGuide.maybeDone}</b></div>
          </div>
        )}

        {!stage2 && !recordWaiting && thinking.length > 0 && phase === 'running' && (
          <div>
            <div className="t-label" style={{ marginBottom: 'var(--s-2)' }}>推演过程</div>
            <div className="thinking">
              {thinking.map((t, i) => (
                <div key={i}>
                  <span className="t">· </span>
                  {t}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* hard_stop：不出方、不确认 */}
        {hardBlocked && !recordWaiting && (
          <div className="alert alert-danger hardstop-banner">
            <ShieldAlert className="ic a-icon" />
            <div>
              <div className="a-title">发现高风险 · 已暂停生成方剂建议</div>
              <div className="a-body">
                {result?.violations?.length
                  ? '命中现实急症红旗或绝对配伍禁忌，系统不出具任何方剂。'
                  : '命中安全硬红线，系统终止出方。请按警示线下处置后再行推演。'}
              </div>
            </div>
          </div>
        )}

        {recordWaiting || (historical && !displayPack?.inference && !review && !hardBlocked) ? <div>{recordWaiting || roundViewStatus === 'loading' ? '正在读取历史分析…' : roundViewError || '历史分析结果暂不可读取'}</div> : selected === 'prescription' && (!stage2 || run.state !== 'cancelled' || !!projection.effective) && <ResultFlow key={panelKey} pack={displayPack} review={stage2 ? stageReview : review} blocked={hardBlocked} historical={readOnly}
          reviewStatus={stage2 ? hardBlocked ? '有安全风险，当前建议不能归档' : run.state === 'failed_review' ? '审核未完成' : '待复核' : reviewStatus}
          pendingReview={stage2 && !!stageInference && !stageReview && run.state !== 'failed_review'} retry={retry} riskDialogOpen={riskDialogOpen}
          retryActions={<>
{retry && !blocked && <section className="p2-retry" data-testid="p2-review-retry" aria-label="复核建议重新生成">
            <h4 aria-live="polite">复核建议重新生成</h4>
            {!retry.retry_available && <p>本轮已重新生成一次，请查看复核意见。</p>}
            <div className="p2-action-pair">
              {retry.retry_available && <button className="btn" disabled={retryBusy || runState.interrupted || bodyDisabled} onClick={() => void resolveRetry('regenerate')}>按复核意见重新生成</button>}
              <button className="btn" disabled={retryBusy || runState.interrupted || bodyDisabled} onClick={() => void resolveRetry('keep_current')}>暂不重推，保留当前方案</button>
            </div>{retryError && <p role="alert">本次选择暂未确认，请核对当前进度。</p>}
          </section>}
          </>} supplementary={!readOnly && !hardBlocked && adjustDiff ? <AdjustDiffPanel diff={adjustDiff} /> : undefined} />}
        </div>
      </div>
      {showHistoryFooter ? <div className="col-foot side-fixed-action">
        <div className="rs-history-footer">
          <span className={`badge ${archivedWithRisk ? 'badge-warning' : 'badge-neutral'}`} data-testid="closed-readonly-badge">历史分析 · 只读参考</span>
          <div className="rs-title-meta">
            <button type="button" className="btn" disabled={!canReadHistory || recordWaiting} onClick={() => select('consult')}>回看本轮 AI 讨论</button>
            <button type="button" className="btn" onClick={() => {
              const state = useWorkbenchStore.getState();
              select('prescription');
              if (historical) state.returnToActiveRound();
              else if (recordSelection) state.closeProfileRecord();
              else if (viewStep !== null) state.leaveStageView();
              else document.getElementById('p2-tab-prescription')?.focus();
            }}>返回当前分析</button>
            {!hardBlocked && !recordWaiting && followUpSource && (!historical || viewedRoundData?.sealed) && <button type="button" className="btn btn-primary"
              data-testid={followUpFromFirst ? 'enter-followup-after-confirm-btn' : 'action-continue-analysis'}
              disabled={!profileId || !episodeId || isSubmitting || profileDeletionPending}
              onClick={() => { if (profileId && episodeId) void useWorkbenchStore.getState().requestEncounter({ kind: 'start_follow_up', profileId, sourceEpisodeId: episodeId, sourceWorkflowId: followUpSource, profileInput: useWorkbenchStore.getState().profileInput }); }}>
              <History className="ic-14" /> <span data-testid={followUpFromFirst ? 'action-continue-analysis' : undefined}>开始下一次复诊</span>
            </button>}
          </div>
        </div>
        {archivedWithRisk && <p className="t-meta">已低置信度知情归档（异议永久保留）</p>}
      </div> : stage2 ? (
        <div className="col-foot side-fixed-action rs-stage-actions">
          <div className="p2-action-pair">
            <button className="btn p2-primary-action p2-action-consult" data-testid="action-open-consult" disabled={!discussionScope} onClick={() => select('consult')}><span>与 AI 研析化裁</span><small>围绕本次建议讨论</small></button>
            <button className="btn p2-primary-action p2-action-archive" data-testid={pendingIntent ? undefined : "action-confirm"} disabled={!stageCanArchive || isSubmitting || !!pendingIntent} onClick={openRisk}><span>采纳建议并保存</span><small>确认分析并归档</small></button>
          </div>
          {!stageCanArchive && <p className="section-muted">{blocked ? '当前建议不能归档，请查看风险提示' : retry ? '请先处理复核意见' : '独立复核完成后方可归档'}</p>}
          {stageCanArchive && !pendingIntent && <div className="clinical-secondary-actions"><button className="btn btn-ghost" data-testid="action-save-draft" disabled={isSubmitting || draftOp === 'saving'} onClick={onSaveDraft}>暂存草稿</button><button className="btn btn-danger" data-testid="action-discard" title="仅放弃本次 AI 建议，保留档案与四诊事实" disabled={isSubmitting || draftOp === 'saving'} onClick={onDiscard}>放弃建议</button></div>}
          {draftNotice && <p role="status">{readableAnalysisText(draftNotice)}</p>}
          {pendingIntent && <div data-testid="action-retry-confirm"><button className="btn" data-testid="action-confirm" disabled={isSubmitting || runState.interrupted || bodyDisabled} onClick={() => void onConfirm(true)}>核对保存结果</button></div>}
        </div>
      ) : !bodyDisabled && (
      <div className="col-foot clinical-action-zone side-fixed-action">
        {pendingIntent && viewStep === null && (
          <div className="alert alert-warning side-verify-guide">
            <div>
              <b>保存结果还没核验</b>
              <div className="t-meta">当前建议与风险确认仍保留。先核验上次保存是否完成，不要重复归档。</div>
            </div>
            <div data-testid="action-retry-confirm">
              <button type="button" className="btn btn-primary btn-sm" data-testid="action-confirm" disabled={isSubmitting} onClick={() => void onConfirm(true)}>
                核验保存结果
              </button>
            </div>
          </div>
        )}
        {!pendingIntent && (showHard ? (
          <div className="row">
            <span className="t-meta grow">安全提醒：暂不能采纳建议。{backendDraft ? '已保存的草稿仍保留。' : '当前分析内容仍保留。'}</span>
            <Ban className="ic-14" style={{ color: 'var(--danger)' }} />
          </div>
        ) : !inf && isFollowUp ? (
          <div className="row" style={{ alignItems: 'center' }}>
            <span className="t-meta grow">
              {step === 4 ? '本次复诊三席推演中，新建议生成后在此呈现' : '本次复诊采集与核对中，完成后在中栏发起复诊分析'}
            </span>
            <span className="badge badge-warning">{step === 4 ? '复诊推演' : '复诊采集'}</span>
          </div>
        ) : canConfirm ? (
          <div className="side-confirm-zone">
            <div className="clinical-action-summary">
              <div>
                <div className="t-sub">当前建议待确认</div>
                <div className="t-meta">
                  {draftNotice
                    ? `${draftNotice} · 可确认归档，也可继续研析化裁`
                    : draftOp === 'saving'
                    ? '正在同步档案草稿…'
                    : draftOp === 'failed'
                    ? '尚未确认保存（档案同步待重试）· 不影响现在确认归档'
                    : '尚未确认保存 · 采纳后写入本次分析并存档'}
                </div>
              </div>
              {draftNotice && <span className="badge badge-success" data-testid="draft-saved-notice"><Check className="ic-14" /> 已保存</span>}
            </div>
            {needsRiskAck && (
              <label className="ack-row clinical-risk-ack" style={{ marginTop: 'var(--s-3)', marginBottom: 'var(--s-2)' }}>
                <input
                  type="checkbox"
                  data-testid="risk-ack-checkbox"
                  checked={riskAckChecked || lowAckChecked}
                  onChange={(e) => {
                    setRiskAckChecked(e.target.checked);
                    setLowAck(e.target.checked);
                  }}
                />
                我已阅读并理解经方思维与现代约束意见，选择知情确认保存
              </label>
            )}
            <div className="equal-actions">
              <button className="btn p2-primary-action p2-action-consult" data-testid="action-open-consult" onClick={() => setRightPanelTab('consult')}><span><MessageCircle className="ic-14" /> 与 AI 研析化裁</span><small>探讨方义与调量思路，不直接归档</small></button>
              <button className="btn p2-primary-action p2-action-archive" data-testid="action-confirm" onClick={() => void onConfirm()} disabled={isSubmitting || draftOp === 'saving' || (needsRiskAck && !riskAckChecked && !lowAckChecked)}><span><Archive className="ic-14" /> {isSubmitting ? '正在保存…' : '采纳建议并保存'}</span><small>确认当前建议并记入健康档案</small></button>
            </div>
            <div className="clinical-secondary-actions"><button className="btn btn-ghost btn-sm" data-testid="action-save-draft" onClick={onSaveDraft} disabled={draftOp === 'saving' || isSubmitting}><Save className="ic-14" /> 暂存草稿</button><button type="button" className="btn btn-danger btn-sm" data-testid="action-discard" title="仅放弃本次 AI 建议，保留档案与四诊事实" onClick={onDiscard} disabled={isSubmitting || draftOp === 'saving'}><Ban className="ic-14" /> 放弃建议</button></div>
          </div>
        ) : (
          <span className="t-meta">终审权归操作者 · 系统不做机器断症</span>
        ))}
      </div>
      )}
      </section>
      {riskDialogOpen && <RiskConfirmDialog stageReview={stageReview} kept={run?.retry_resolution === 'kept'} isSubmitting={isSubmitting}
        onClose={() => setRiskTarget(null)} onAccept={() => { setRiskTarget(null); void onConfirm(false, riskTarget ?? undefined); }} />}
    </aside>
  );
}
