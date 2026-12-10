import { startDemo } from '../onboarding/demoCase';
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle, ChevronDown, Globe, History, Leaf,
  Moon, RefreshCw, Settings, Sun, Type, User, X,
} from 'lucide-react';
import { useWorkbenchStore, isPlaceholderProfileIdentity, listRecoverableEncounters, inspectRecoverableEncounter, continueLocalEncounter, type FontScale } from '../../store/useWorkbenchStore';
import ModeSegment from '../../components/ModeSegment';
import TemporalCapsule from './TemporalCapsule';
import { profileAge } from './followupSource';
import { inspectDraft, restoreDraftExplicit, discardCommand, type InspectDraftResponse } from '../../api/drafts';
import { decideRestoreOutcome, isReceiptVerifiable } from './draftRestore';
import { genCommandId } from '../../lib/id';
import type { PatientProfileInput } from './types';

const hasSuggestion = (inference: Record<string, unknown> | undefined) => !!inference &&
  ['syndrome', 'prescription_name', 'herbs', 'cpm_alternatives'].some((key) => {
    const value = inference[key];
    return Array.isArray(value) ? value.length > 0 : typeof value === 'string' && !!value.trim();
  });

type PendingSuggestion = {
  profileId: string;
  episodeId: string;
  profileInput: Partial<PatientProfileInput> | undefined;
  inspected: InspectDraftResponse;
};

const DRAFT_READ_ERROR = '待确认建议读取失败，请重试';

function hasRestorableSuggestion(inspected: InspectDraftResponse, profileId: string, episodeId: string) {
  if (inspected.result !== 'inspected' || (inspected.status !== 'absent' && inspected.status !== 'present')) {
    throw new Error(DRAFT_READ_ERROR);
  }
  const { receipt, draft } = inspected;
  if (inspected.status !== 'present' || !inspected.restorable || !hasSuggestion(draft?.inference)) return false;
  if (!isReceiptVerifiable(receipt) || receipt.scope?.profile_id !== profileId || receipt.scope.episode_id !== episodeId || !receipt.scope.workflow_id ||
      draft?.profile_id !== profileId || draft?.episode_id !== episodeId || draft?.workflow_id !== receipt.scope.workflow_id) {
    throw new Error(DRAFT_READ_ERROR);
  }
  return true;
}

const suggestionDate = (value: number | null | undefined) => {
  if (value == null) return '原分析生成时间未知';
  const date = new Date(value < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? '原分析生成时间未知' : `原分析生成于 ${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

const FONT_LABEL: Record<FontScale, string> = { sm: '小', md: '中', lg: '大' };
const genderLabel = (gender: string | null | undefined) => gender === 'male' ? '男' : gender === 'female' ? '女' : '性别待补充';

// 顶栏三段：当前上下文 / 核心诉求 / 全局工具。
// 常规视口不靠横向滚动收纳工具；低频项进入可键盘关闭的溢出菜单。
// 数据源契约保持不变：画像只取已安装 profileInput，诉求只取 chiefComplaint/anchor。
export default function Topbar() {
  const profileId = useWorkbenchStore((s) => s.profileId);
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  const workflowId = useWorkbenchStore((s) => s.workflowId);
  const episodeId = useWorkbenchStore((s) => s.episodeId);
  const phase = useWorkbenchStore((s) => s.phase);
  const viewRoundIndex = useWorkbenchStore((s) => s.viewRoundIndex);
  const viewedRoundData = useWorkbenchStore((s) => s.viewedRoundData);
  const navigationEpoch = useWorkbenchStore((s) => s.navigationEpoch);
  const fontScale = useWorkbenchStore((s) => s.fontScale);
  const setFontScale = useWorkbenchStore((s) => s.setFontScale);
  const theme = useWorkbenchStore((s) => s.theme);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const openLeftSection = useWorkbenchStore((s) => s.openLeftSection);
  const episodeRounds = useWorkbenchStore((s) => s.episodeRounds);
  const requestEncounter = useWorkbenchStore((s) => s.requestEncounter);
  const [pending, setPending] = useState<(PendingSuggestion & { navigationEpoch: number }) | null>(null);
  const [notice, setNotice] = useState('');
  const age = profileAge(profileInput);
  const isHistoricalArchived = phase === 'closed' || (viewRoundIndex !== null && !!viewedRoundData?.sealed);
  const badge: { label: string; tone: 'history' | 'awaiting' | 'loading' | 'danger' | 'collecting' | 'idle' } =
    isHistoricalArchived ? { label: '历史分析 · 只读参考', tone: 'history' }
    : phase === 'awaiting' ? { label: '分析中 · 待确认建议', tone: 'awaiting' }
    : phase === 'running' ? { label: '正在载入分析', tone: 'loading' }
    : phase === 'hard_stop' ? { label: '危急提醒', tone: 'danger' }
    : !profileId ? { label: '请选择健康档案', tone: 'idle' }
    : workflowId ? { label: '分析中 · 信息采集', tone: 'collecting' }
    : { label: '健康档案已选', tone: 'idle' };

  // 建档占位身份不属于真实档案：已填姓名也不得据此发起复诊或读取病程。
  const isPlaceholderProfile = isPlaceholderProfileIdentity(profileId, workflowId);
  const hasProfile = !!profileId && !isPlaceholderProfile;
  const displayName = hasProfile
    ? [profileInput.name || '未命名健康档案', genderLabel(profileInput.gender), age === '' ? '年龄待补充' : age + '岁'].join(' · ')
    : '新分析（未归档）';
  const hasArchived = hasProfile && (isHistoricalArchived || episodeRounds.some((round) => round.sealed));

  const showAnalysisState = phase !== 'idle' || (viewRoundIndex !== null && !!viewedRoundData?.sealed);
  const openFollowUp = async () => {
    setNotice('');
    setPending(null);
    if (!hasProfile || !profileId || !episodeId) return;
    const needsInitialAnalysis = '复诊需确认首次分析结果：请先在右栏完成“确认分析并归档”，再进入复诊。';
    const current = useWorkbenchStore.getState();
    const isCurrentRound = () => {
      const latest = useWorkbenchStore.getState();
      return latest.navigationEpoch === current.navigationEpoch &&
        latest.profileId === profileId && latest.episodeId === episodeId && latest.workflowId === workflowId &&
        latest.phase === current.phase;
    };
    if (current.encounterContext.kind === 'follow_up' && current.phase !== 'closed') {
      current.returnToActiveRound(); current.leaveStageView();
      if (current.encounterContext.stage === 'entry') window.dispatchEvent(new CustomEvent('tcm:followup-retry-reference'));
      return;
    }
    if (current.phase !== 'closed' && (current.phase === 'awaiting' || hasSuggestion(current.result?.inference as Record<string, unknown> | undefined))) {
      current.returnToActiveRound();
      current.leaveStageView();
      current.setStep(3);
      setNotice('请先查看并确认当前建议，保存后即可进入复诊。');
      return;
    }
    let hasLocalIndex = false;
    try { hasLocalIndex = Boolean(localStorage.getItem('tcm-next.recoverableIndex.v1')); } catch { hasLocalIndex = true; }
    if (hasLocalIndex) {
      const local = await listRecoverableEncounters(profileId, episodeId);
      if (!isCurrentRound()) return;
      if (local.warning) { setNotice('已有分析暂无法核验，请稍后重试。'); return; }
      for (const entry of local.entries) {
        const detail = await inspectRecoverableEncounter(entry.workflowId);
        if (!isCurrentRound()) return;
        if (detail.status === 'ok' && (detail.snapshot.encounterKind === 'follow_up' || detail.snapshot.encounterContext?.kind === 'follow_up')) {
          const opened = await continueLocalEncounter(entry.workflowId, profileId!);
          if (opened.status === 'blocked') setNotice('已有复诊暂无法恢复，请稍后重试。');
          return;
        }
      }
    }
    if (current.viewRoundIndex !== null && current.viewedRoundData?.sealed && current.viewedRoundData.workflowId) {
      const latestSealed = [...current.episodeRounds]
        .filter((r) => r.sealed)
        .sort((a, b) => (b.round_index ?? -1) - (a.round_index ?? -1))[0];
      const sourceWorkflowId = latestSealed?.workflow_id || current.viewedRoundData.workflowId;
      void requestEncounter({
        kind: 'start_follow_up',
        profileId: profileId!,
        sourceEpisodeId: episodeId,
        sourceWorkflowId,
        profileInput,
      });
      return;
    }
    if (current.phase !== 'closed' || !workflowId) {
      try {
        const inspected = await inspectDraft(profileId, episodeId);
        if (!isCurrentRound()) return;
        if (hasRestorableSuggestion(inspected, profileId, episodeId)) {
          setPending({ profileId, episodeId, profileInput, inspected, navigationEpoch: current.navigationEpoch });
          return;
        }
      } catch {
        if (isCurrentRound()) setNotice(`${DRAFT_READ_ERROR}。`);
        return;
      }
      setNotice(needsInitialAnalysis);
      return;
    }
    void requestEncounter({
      kind: 'start_follow_up', profileId: profileId!, sourceEpisodeId: episodeId,
      sourceWorkflowId: workflowId, profileInput,
    });
  };

  const fontButtons = (
    <div className="topbar-font-options" role="group" aria-label="字号">
      {(['sm', 'md', 'lg'] as FontScale[]).map((scale) => {
        const active = fontScale === scale;
        return (
          <button
            key={scale}
            type="button"
            aria-label={`字号：${FONT_LABEL[scale]}`}
            aria-pressed={active}
            onClick={() => setFontScale(scale)}
            className={`topbar-font-button${active ? ' is-active' : ''}`}
          >
            {FONT_LABEL[scale]}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
    <header className="topbar" data-testid="workbench-topbar">
      <div className="topbar-brand">
        <div className="brand" aria-label="TCM-Next">
          <span className="mark"><Leaf className="ic-20" /></span>
          <span className="brand-name">TCM-Next</span>
        </div>
        <ModeSegment mode="workbench" />
      </div>

      <div className="topbar-context">
        <button
          type="button"
          className={`topbar-profile${hasProfile ? ' is-selected' : ''}`}
          data-testid="profile-capsule"
          aria-label="切换健康档案"
          title={displayName}
          onClick={() => {
            openLeftSection('profile');
            requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="patient-popover-trigger"]')?.focus());
          }}
        >
          <User size={13} />
          <span className="topbar-profile-name">{displayName}</span>
          <ChevronDown size={12} />
        </button>

        {hasArchived && <button
          type="button"
          className="topbar-control"
          data-testid="topbar-followup-btn"
          aria-label="复诊"
          title={phase === 'closed' ? '以上次已归档分析为基准，进入复诊' : '确认首次分析并归档后，可进入复诊'}
          onClick={() => void openFollowUp()}
        >
          <RefreshCw size={13} />
          <span>复诊</span>
        </button>}

        {showAnalysisState && <span
          className={`topbar-state topbar-state-${badge.tone}`}
          data-testid="analysis-state-badge"
          role="status"
        >
          {badge.tone === 'history' && <History size={12} />}
          {badge.tone === 'danger' && <AlertTriangle size={12} />}
          {badge.label}
        </span>}
      </div>

      <div className="topbar-positioning topbar-center-plaque">
        <span className="topbar-center-title">
          <Leaf size={13} color="var(--accent)" aria-hidden="true" />
          <span>传统中医 · AI 辨证研习工作台</span>
        </span>
        <a
          href="https://tcm.prismos.org/"
          target="_blank"
          rel="noopener noreferrer"
          title="访问 TCM-Next 官方网站（更新动态、使用文档与交流渠道）"
          data-testid="topbar-official-site-link"
          className="topbar-center-site"
        >
          <Globe size={11} aria-hidden="true" />
          <span>tcm.prismos.org ↗</span>
        </a>
      </div>
      <div className="topbar-tools">
        <button type="button" className="btn btn-sm" data-testid="topbar-tour-btn" onClick={startDemo}>新手体验</button>
        <TemporalCapsule />
        <div className="topbar-font">
          <Type size={13} aria-hidden="true" />
          {fontButtons}
        </div>

        <button
          type="button"
          className="btn btn-icon btn-sm"
          aria-label={theme === 'light' ? '切换至深色墨阶模式' : '切换至浅色宣纸模式'}
          title={theme === 'light' ? '切换至深色墨阶模式' : '切换至浅色宣纸模式'}
          data-testid="workbench-theme-toggle-btn"
          onClick={toggleTheme}
        >
          {theme === 'light' ? <Moon className="ic-14" /> : <Sun className="ic-14" />}
        </button>

        <a
          className="btn btn-icon btn-sm"
          href="https://github.com/AIOS-Lab/TCM-Next-Community"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="访问 GitHub 开源仓库"
          title="访问 GitHub 开源仓库 (AIOS-Lab/TCM-Next-Community)"
          data-testid="workbench-github-link"
        >
          <svg className="ic-14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.1.78-.25.78-.55v-2.16c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.05 0 0 .96-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.2-1.49 3.16-1.18 3.16-1.18.62 1.59.23 2.76.11 3.05.73.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.39-5.26 5.67.41.36.78 1.06.78 2.14v3.18c0 .31.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
          </svg>
        </a>

        <button
          type="button"
          className="btn btn-icon btn-sm"
          aria-label="系统设置"
          title="系统设置"
          data-testid="workbench-settings-btn" data-tour-target="topbar-settings"
          onClick={openSettings}
        >
          <Settings className="ic-14" />
        </button>

      </div>

      {notice && createPortal(
        <div
          data-testid="followup-notice"
          role="alert"
          className="topbar-notice"
        >
          <AlertTriangle size={16} className="topbar-notice-icon" />
          <span className="topbar-notice-text">{notice}</span>
          <button
            type="button"
            aria-label="关闭复诊提示"
            onClick={() => setNotice('')}
            className="topbar-notice-close"
          >
            <X size={14} />
          </button>
        </div>,
        document.body,
      )}

      {pending && (
        <PendingSuggestionDialog
          pending={pending}
          onClose={() => setPending(null)}
          active={pending.navigationEpoch === navigationEpoch && pending.profileId === profileId && pending.episodeId === episodeId && phase !== 'closed' && phase !== 'awaiting'}
        />
      )}
    </header>
    </>
  );
}

function PendingSuggestionDialog({ pending, onClose, active = true }: {
  pending: PendingSuggestion;
  onClose: () => void;
  active?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [restoringEpoch, setRestoringEpoch] = useState<number | null>(null);
  const navigationEpoch = useWorkbenchStore((s) => s.navigationEpoch);
  const { profileId, episodeId, profileInput, inspected: { receipt, draft } } = pending;
  const available = active || restoringEpoch === navigationEpoch;

  useEffect(() => {
    if (!available || busy) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [available, busy, onClose]);

  const resolvePending = async (discard: boolean) => {
    if (!available || !receipt?.scope.workflow_id || busy) return;
    setBusy(true);
    setError('');
    try {
      const target = { kind: 'resume_draft' as const, workflowId: receipt.scope.workflow_id, profileId, episodeId, draftId: receipt.draft_id, stateVersion: receipt.state_version, generationId: receipt.generation_id };
      const nav = await useWorkbenchStore.getState().requestEncounter(target);
      if (nav.status !== 'opened') throw new Error('当前分析尚未切换，请处理后重试');
      const opened = useWorkbenchStore.getState();
      if (opened.profileId !== profileId || opened.episodeId !== episodeId || opened.workflowId !== target.workflowId) return;
      const epoch = opened.navigationEpoch;
      setRestoringEpoch(epoch);
      useWorkbenchStore.setState({ draftRestoreRequested: false });
      const out = await restoreDraftExplicit({ commandId: genCommandId(), workflowId: target.workflowId, profileId, episodeId, expectedDraftId: receipt.draft_id, expectedStateVersion: receipt.state_version, expectedGenerationId: receipt.generation_id });
      const current = useWorkbenchStore.getState();
      if (current.navigationEpoch !== epoch || current.profileId !== profileId || current.episodeId !== episodeId || current.workflowId !== target.workflowId) return;
      if (!decideRestoreOutcome(out, receipt, Date.now()).applied || !out.draft || out.draft.workflow_id !== target.workflowId || out.draft.profile_id !== profileId || out.draft.episode_id !== episodeId) throw new Error('历史待确认建议恢复失败，请重试');
      current.applyBackendDraft({ ...out.draft, recommendation_generated_at: out.receipt?.recommendation_generated_at ?? out.draft.recommendation_generated_at ?? receipt.recommendation_generated_at ?? null });
      current.setProfileInput(profileInput ?? {});
      if (discard) {
        const response = await discardCommand({ workflowId: target.workflowId, profileId, episodeId, expectedState: receipt.awaiting_state, expectedVersion: receipt.state_version, expectedDraftId: receipt.draft_id, generationId: receipt.generation_id });
        const after = useWorkbenchStore.getState();
        if (after.navigationEpoch !== epoch || after.workflowId !== target.workflowId || after.profileId !== profileId || after.episodeId !== episodeId) return;
        if (response.result !== 'discarded' && response.result !== 'idempotent_replay') throw new Error('旧建议未能放弃，请重试');
        after.applyDiscardSuccess();
        const next = await after.requestEncounter({ kind: 'new_encounter', profileId, profileInput });
        if (next.status !== 'opened') throw new Error('旧建议已放弃，新分析未能打开，请重试');
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作未完成，请重试');
    } finally {
      setBusy(false);
    }
  };

  if (!available) return null;
  return (
    <div className="topbar-modal-scrim" onClick={busy ? undefined : onClose}>
      <div className="topbar-picker" role="dialog" aria-modal="true" aria-label="待确认的历史建议" onClick={(event) => event.stopPropagation()}>
        <div className="topbar-picker-head">
          <div className="topbar-picker-title">发现待确认的历史建议</div>
          <button type="button" className="btn btn-sm" onClick={onClose} disabled={busy} aria-label="关闭"><X size={14} /></button>
        </div>
        {error && <div className="topbar-picker-error" role="alert">{error}</div>}
        <div className="col" style={{ gap: 'var(--s-3)' }}>
          <div>{suggestionDate(receipt?.recommendation_generated_at ?? draft?.recommendation_generated_at)}</div>
          <div>证候：{String(draft?.inference?.syndrome || '未形成结构化记录')}</div>
          <div>方剂：{String(draft?.inference?.prescription_name || '未形成结构化记录')}</div>
          <button type="button" className="btn btn-primary" data-testid="followup-confirm-pending-draft-btn" disabled={busy} onClick={() => void resolvePending(false)}>查看并补确认该次建议</button>
          <button type="button" className="btn" data-testid="followup-discard-pending-draft-btn" disabled={busy} onClick={() => void resolvePending(true)}>放弃旧建议，开启新的初次分析</button>
        </div>
      </div>
    </div>
  );
}
