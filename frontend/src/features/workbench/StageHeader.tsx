import { useEffect } from 'react';
import { getEpisodeHistorySummary } from '../../api/feedback';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

type StageMeta = {
  title: string;
  state: string;
  tone: 'neutral' | 'running' | 'awaiting' | 'done' | 'danger';
};

const isNarrowStatus = (width: number) => width > 0 && width < 1280;

/**
 * 中栏仅显示“当前阶段 + 一个紧凑状态”，不承载三席进度条。
 * 完整三席进度只在右栏出现一次，避免阶段头高度抖动与信息重复。
 */
export default function StageHeader() {
  const step = useWorkbenchStore((s) => s.step);
  const viewStep = useWorkbenchStore((s) => s.viewStep);
  const maxReachedStep = useWorkbenchStore((s) => s.maxReachedStep);
  const viewStage = useWorkbenchStore((s) => s.viewStage);
  const { episodeRounds, roundIndex, viewRoundIndex, viewRoundStep, selectRoundView, returnToActiveRound, leaveStageView } = useWorkbenchStore();
  const workflowId = useWorkbenchStore(s => s.workflowId);
  const profileId = useWorkbenchStore(s => s.profileId);
  const episodeId = useWorkbenchStore(s => s.episodeId);
  const phase = useWorkbenchStore((s) => s.phase);
  const recordSelection = useWorkbenchStore(s => s.recordSelection);
  const hasHistory = phase === 'closed' || (roundIndex != null && roundIndex > 0) || episodeRounds.length > 0 || viewRoundIndex !== null || !!recordSelection;
  const setEpisodeRounds = useWorkbenchStore(s => s.setEpisodeRounds);
  useEffect(() => {
    if (!profileId || !episodeId || !hasHistory) return;
    let cancelled = false;
    void getEpisodeHistorySummary(profileId, episodeId).then(summary => {
      const cur = useWorkbenchStore.getState();
      if (!cancelled && cur.profileId === profileId && cur.episodeId === episodeId && summary.profile_id === profileId && summary.episode_id === episodeId) {
        setEpisodeRounds(summary.entries.map(e => ({ workflow_id: e.workflow_id, round_index: e.round_index ?? null, encounter_type: e.round_index ? 'follow_up' : 'first_visit', sealed: e.sealed === true, archived_state: e.archived_state })));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [profileId, episodeId, hasHistory, setEpisodeRounds]);
  const archivedRounds = Array.from(new Set([...episodeRounds.map(r => r.round_index).filter((n): n is number => n != null && n > 0), ...(roundIndex != null && roundIndex > 0 ? [roundIndex] : [])])).sort((a, b) => a - b);
  const result = useWorkbenchStore((s) => s.result);
  const encounterContext = useWorkbenchStore((s) => s.encounterContext);
  const viewportWidth = useWorkbenchStore((s) => s.viewportWidth);

  const isFollowUp = encounterContext.kind === 'follow_up';
  const activeDraftRound = isFollowUp && (roundIndex == null || roundIndex <= 0) ? (archivedRounds[archivedRounds.length - 1] ?? 0) + 1 : null;
  const rounds = activeDraftRound !== null && !archivedRounds.includes(activeDraftRound) ? [...archivedRounds, activeDraftRound] : archivedRounds;
  const followUp = isFollowUp ? encounterContext : null;

  const firstVisitStages: Record<1 | 2 | 3, string> = {
    1: '诉求与特征',
    2: '四诊采集',
    3: '核对与推演',
  };

  const displayStep = viewStep ?? step;
  let stage = firstVisitStages[displayStep as 1 | 2 | 3] ?? firstVisitStages[1];
  if (isFollowUp) {
    if (followUp?.stage === 'analyze' || (step === 4 && (phase === 'running' || phase === 'awaiting' || phase === 'hard_stop'))) {
      stage = '本次核对与推演';
    } else if (step === 4 && (followUp?.feedbackSessionId || result)) {
      stage = result ? '本次建议确认' : '本次采集';
    } else {
      stage = '前次核对';
    }
  }

  const state: StageMeta = viewRoundIndex !== null || episodeRounds.some(r => r.workflow_id === workflowId && r.sealed)
    ? { title: stage, state: '历史分析 · 只读参考', tone: 'done' }
    : viewStep !== null
    ? { title: stage, state: '只读回看', tone: 'done' }
    : phase === 'hard_stop'
    ? { title: stage, state: '需要先处理安全提醒', tone: 'danger' }
    : phase === 'running'
      ? { title: stage, state: isFollowUp ? '正在生成本次建议' : '正在分析', tone: 'running' }
      : phase === 'awaiting'
        ? { title: stage, state: '', tone: 'awaiting' }
        : phase === 'closed'
          ? { title: stage, state: '历史分析 · 只读参考', tone: 'done' }
          : { title: stage, state: '当前任务', tone: 'neutral' };

  return (
    <div className={`stage-header stage-header-${state.tone}`} data-testid="stage-header" style={{ height: 'var(--panel-header-h)', minHeight: 'var(--panel-header-h)' }} aria-label="当前分析阶段">
        <nav className="stage-header-nav" aria-label="已到达阶段">
          {([1, 2, 3] as const).map((stageNumber) => (
            <button
              type="button"
              key={stageNumber}
              disabled={!hasHistory && stageNumber > Math.max(step, maxReachedStep)}
              aria-current={(viewRoundIndex === 0 ? (viewRoundStep ?? 3) === stageNumber : !isFollowUp && viewRoundIndex === null && displayStep === stageNumber) ? 'page' : undefined}
              onClick={() => { if (viewRoundIndex !== null || isFollowUp || (roundIndex != null && roundIndex > 0) || phase === 'closed') { leaveStageView(); void selectRoundView(0, stageNumber); } else if (stageNumber === step) leaveStageView(); else viewStage(stageNumber); }}
            >
              {stageNumber}. {firstVisitStages[stageNumber]}
            </button>
          ))}
          {rounds.map(n => <button type="button" key={`round-${n}`} aria-current={viewRoundIndex === n || (viewRoundIndex === null && viewStep === null && (roundIndex === n || (activeDraftRound === n && isFollowUp))) ? 'page' : undefined} onClick={() => { leaveStageView(); if (n === roundIndex || n === activeDraftRound) returnToActiveRound(); else void selectRoundView(n); }}>复诊 {n}</button>)}
        </nav>
      {state.state && <span
        className={`stage-header-state${state.tone === 'running' ? ' is-ai-thinking' : ''}`}
        data-testid="stage-header-state"
        data-tone={state.tone}
        role="status"
        title={isNarrowStatus(viewportWidth) ? state.state : undefined}
      >
        <i aria-hidden="true" />
        {state.state}
      </span>}
    </div>
  );
}
