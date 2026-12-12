import ProfileCenterDetails from './ProfileCenterDetails';
import React, { useState, useRef, useEffect, useMemo } from 'react';
import { PanelLeftClose } from 'lucide-react';
import {
  ENTRY_GROUPS,
  LIFESTYLE_GROUPS,
  SAFETY_GROUP_ID,
} from './diseaseCatalog';
import { useWorkbenchStore, closeEncounterSafely, continueLocalEncounter, listProfileEncounterRecords, prefetchEncounterRecoveryAdmission, listRecoverableEncounters, isPlaceholderProfileIdentity, type RecoverableEncounterSummary } from '../../store/useWorkbenchStore';
import { useProfiles } from '../../api/queries';
import { apiGetChecked } from '../../lib/client';
import { getEpisodeHistorySummary } from '../../api/feedback';
import { inspectDraft } from '../../api/drafts';
import { captureAsyncScope, isCurrentNavScope } from '../../store/useWorkbenchStore';
import { decideInspectOutcome } from './draftRestore';
import type { Episode, EpisodeHistorySummaryResponse } from '../../types/api';
import SecondaryDrawer from './SecondaryDrawer';
import ProfileDrawer, { type ProfileDrawerDraft } from './ProfileDrawer';
import FollowupSourceDialog from './FollowupSourceDialog';
import ProfileDeleteDialog from './ProfileDeleteDialog';
import { pendingProfileDeletes, useProfileDeletionRevision, type DeletionTarget } from './profileDeletionRun';
import { profileIsDeleted } from '../../lib/profileDeletionLocal';
import {
  beginFollowupSelection,
  closedSelection,
  currentFollowupSelection,
  genderLabel,
  type FollowupSourceSelection,
} from './followupSource';
import { readInitialEntryTab, TRACK_STORAGE_KEY, type EntryTab } from './railLeft/entryTab';
import { formatDraftDate, profileLocalTime, resolveAge, profileInputFromRecord } from './railLeft/formatting';
import { RailDock } from './railLeft/RailDock';
import { useDraftRecovery } from './railLeft/useDraftRecovery';
import { useEpisodeDeletion } from './railLeft/useEpisodeDeletion';
import { ProfileSection, ProfileStatusBanners, EpisodeDeleteDialog } from './railLeft/ProfileSection';
import { CatalogSection } from './railLeft/CatalogSection';

export { readInitialEntryTab, TRACK_STORAGE_KEY, type EntryTab } from './railLeft/entryTab';

export default function RailLeft() {
  const profileId = useWorkbenchStore((s) => s.profileId);
  const workflowId = useWorkbenchStore((s) => s.workflowId);
  const recordSelection = useWorkbenchStore((s) => s.recordSelection);
  const openProfileRecord = useWorkbenchStore((s) => s.openProfileRecord);
  const closeProfileRecord = useWorkbenchStore((s) => s.closeProfileRecord);
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  // 建档阶段 ensureEncounterScope 会回填 prof-<workflowId> 占位 id；它不属于已安装档案，
  // 无论姓名是否已填写都不得拿它请求病程列表。真实档案 id 由服务端生成，不会等于该组合。
  const isPlaceholderProfile = isPlaceholderProfileIdentity(profileId, workflowId);
  const viewedProfileId = recordSelection?.profileId ?? (isPlaceholderProfile ? null : profileId);
  const temporaryDrafts = useWorkbenchStore((s) => s.temporaryDrafts);
  const restoreDraft = useWorkbenchStore((s) => s.restoreDraft);
  const removeDraft = useWorkbenchStore((s) => s.removeDraft);

  // R3-1：待决断推演草稿（与已归档病程区完全隔离）
  const encounterContext = useWorkbenchStore(s => s.encounterContext);
  const preserveRecoverableEncounter = useWorkbenchStore(s => s.preserveRecoverableEncounter);
  const encounterNavBusy = useWorkbenchStore(s => s.encounterNavBusy);
  const [preservedEncounters, setPreservedEncounters] = useState<RecoverableEncounterSummary[]>([]);
  const [preservedNotice, setPreservedNotice] = useState('');
  const [recoveryAvailable, setRecoveryAvailable] = useState(false);
  const recoveryNavigationEpoch = useWorkbenchStore(s => s.navigationEpoch);
  const recoveryEncounterEpoch = useWorkbenchStore(s => s.encounterEpoch);
  const recoveryWorkflowId = useWorkbenchStore(s => s.workflowId);
  const recoveryEpisodeId = useWorkbenchStore(s => s.episodeId);
  useEffect(() => {
    let cancelled = false;
    setRecoveryAvailable(false);
    void prefetchEncounterRecoveryAdmission().then(admission => {
      if (!cancelled) setRecoveryAvailable(admission !== null);
    });
    return () => { cancelled = true; };
  }, [profileId, recoveryEpisodeId, recoveryWorkflowId, recoveryNavigationEpoch, recoveryEncounterEpoch]);
  const refreshPreserved = async () => {
    const scope = captureAsyncScope();
    const source = encounterContext.kind === 'follow_up' ? encounterContext.sourceEpisodeId : null;
    const result = await listRecoverableEncounters(profileId, source);
    if (!isCurrentNavScope(scope)) return;
    setPreservedEncounters(previous => previous.length === 0 && result.entries.length === 0 ? previous : result.entries);
    if (result.warning) setPreservedNotice(result.warning);
  };
  useEffect(() => {
    void refreshPreserved();
  }, [profileId, encounterContext]);
  const [localDrafts, setLocalDrafts] = useState<Awaited<ReturnType<typeof listProfileEncounterRecords>>['records']>([]);
  useEffect(() => {
    let active = true;
    void listProfileEncounterRecords(viewedProfileId).then(({ records }) => {
      if (active) setLocalDrafts(records.filter(record => record.source === 'local' && !record.closed));
    });
    return () => { active = false; };
  }, [viewedProfileId, recoveryWorkflowId]);

  const continueDraft = async (workflowId: string, owner: string | null) => {
    const result = await continueLocalEncounter(workflowId, owner);
    if (result.status === 'blocked') {
      setPreservedNotice(useWorkbenchStore.getState().recordSelectionNotice || '暂时无法载入草稿，请重试。');
    } else {
      setPreservedNotice('');
      setExpandedDraftProfileId(null);
    }
  };
  const pendingDrafts = useWorkbenchStore((s) => s.pendingDrafts);

  // R3-2：折叠态与宽度（宽度唯一真源为 store，不再消费 --rail-w）
  const railCollapsed = useWorkbenchStore((s) => s.railCollapsed);
  const setRailCollapsed = useWorkbenchStore((s) => s.setRailCollapsed);
  const railWidth = useWorkbenchStore((s) => s.railWidth);
  const railIconBarPx = useWorkbenchStore((s) => s.layoutConfig.railIconBarPx);
  const step = useWorkbenchStore((s) => s.step);
  const phase = useWorkbenchStore((s) => s.phase);
  const anchor = useWorkbenchStore((s) => s.anchor);
  const chiefComplaint = useWorkbenchStore((s) => s.chiefComplaint);
  const captureCurrent = useWorkbenchStore((s) => s.captureCurrent);
  const blankHome = !profileId && !chiefComplaint.trim() && !anchor && captureCurrent.length === 0;
  const requestEncounter = useWorkbenchStore((s) => s.requestEncounter);
  const abandonAndSwitch = useWorkbenchStore((s) => s.abandonAndSwitch);
  const encounterNavError = useWorkbenchStore((s) => s.encounterNavError);
  const lastNavTarget = useWorkbenchStore((s) => s.lastNavTarget);
  const draftVerification = useWorkbenchStore((s) => s.draftVerification);
  const setDraftVerification = useWorkbenchStore((s) => s.setDraftVerification);
  const [abandonArmed, setAbandonArmed] = useState(false);
  useEffect(() => { setAbandonArmed(false); }, [lastNavTarget]);
  const roundOpenSeqRef = useRef(0);
  const episodeId = useWorkbenchStore((s) => s.episodeId);
  const viewRoundIndex = useWorkbenchStore((s) => s.viewRoundIndex);
  // 以 store 失败状态为唯一真源：仅「保存失败类」呈现重试/放弃；busy 与专项未准入另行处理
  const navFailure = encounterNavError && lastNavTarget && (
    encounterNavError.reason === 'save_failed' ||
    encounterNavError.reason === 'save_readback_mismatch' ||
    encounterNavError.reason === 'save_exception'
  )
    ? { error: encounterNavError, target: lastNavTarget }
    : null;

  const { data: profiles, refetch: refetchProfiles, isError: profilesError, isLoading: profilesLoading } = useProfiles();
  const [profileRefreshError, setProfileRefreshError] = useState(false);
  const [highlightedProfileId, setHighlightedProfileId] = useState<string | null>(null);
  const deletionRevision = useProfileDeletionRevision();
  const [pendingDeletionReadFailed, setPendingDeletionReadFailed] = useState(false);
  const [pendingProfileDeletions, setPendingProfileDeletions] = useState<DeletionTarget[]>([]);
  useEffect(() => {
    try { setPendingProfileDeletions(pendingProfileDeletes()); setPendingDeletionReadFailed(false); }
    catch { setPendingDeletionReadFailed(true); }
  }, [deletionRevision]);
  const profileList = (Array.isArray(profiles) ? profiles : []).filter(profile => !profileIsDeleted(profile.profile_id));
  // 查看引用可能来自刷新前的历史记录；标题必须显示所指档案，而不是永久“读取中”。
  const recordProfile = recordSelection
    ? profileList.find((item) => item.profile_id === recordSelection.profileId) ?? null
    : null;
  const recordProfileName = recordProfile?.name || recordSelection?.profileInput?.name || '';

  // 刷新恢复的查看引用若指向已不存在的档案，继续保留只会让标题停在“读取中”、
  // 且整条专科目录不可用；档案列表成功读取后立即退出该失效引用。
  useEffect(() => {
    if (!recordSelection || !Array.isArray(profiles) || profilesError) return;
    if (profileList.some((item) => item.profile_id === recordSelection.profileId)) return;
    useWorkbenchStore.getState().closeProfileRecord();
    setPreservedNotice('原查看记录已不存在或已被删除，已返回当前工作面。');
  }, [recordSelection?.selectionId, profiles, profilesError]);

  // 新建档案后列表重新加载：滚动到新行并短暂高亮，帮助操作者在长列表中定位。
  useEffect(() => {
    if (!highlightedProfileId || !profileScrollRef.current) return;
    const row = profileScrollRef.current.querySelector<HTMLElement>(
      `[data-profile-id="${highlightedProfileId}"]`,
    );
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    const clear = window.setTimeout(() => setHighlightedProfileId(null), 1600);
    return () => window.clearTimeout(clear);
  }, [highlightedProfileId, profileList.length]);


  // 当前档案本人的病程列表与整病程删除（SPEC §6.5 第三行）
  const {
    episodeList, refetchEpisodes, episodesLoading, episodesError,
    deleteTarget, setDeleteTarget, deleteConfirmed, setDeleteConfirmed,
    deleteBusy, deleteNotice, setDeleteNotice, handleConfirmDelete,
  } = useEpisodeDeletion(viewedProfileId, refetchProfiles);

  const [profileDrawerMode, setProfileDrawerMode] = useState<'profile' | 'unfiled' | null>(null);
  const [drawerProfileId, setDrawerProfileId] = useState<string | null>(null);
  const activeDrawerProfileId = drawerProfileId ?? viewedProfileId;
  const [drawerScanRevision, setDrawerScanRevision] = useState(0);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [deleteProfileTarget, setDeleteProfileTarget] = useState<DeletionTarget | null>(null);
  // 健康档案中心是常驻一级区块，不再作为下拉菜单开合。
  const patientPopoverOpen = useWorkbenchStore(s => s.leftSections.profileOpen);
  const toggleLeftSection = useWorkbenchStore(s => s.toggleLeftSection);
  const openLeftSection = useWorkbenchStore(s => s.openLeftSection);
  // 波次三：专科目录默认展开，健康档案收起后由专科目录承接全部释放空间。
  const catalogOpen = useWorkbenchStore(s => s.leftSections.catalogOpen);
  // 草稿下拉栏只属于展开它的那个档案行，不进入全局区域。
  const [expandedDraftProfileId, setExpandedDraftProfileId] = useState<string | null>(null);

  const startNewProfile = async () => {
    openLeftSection('profile');
    setRailCollapsed(false);
    const result = await requestEncounter({ kind: 'first_visit', profileId: null });
    if (result.status === 'blocked') {
      setPreservedNotice('新建档案尚未开始；请先处理当前现场的保存问题或在途操作。');
      return;
    }
    if (result.status === 'opened' || result.status === 'unchanged') {
      setPreservedNotice('');
      setExpandedDraftProfileId(null);
    }
  };

  useEffect(() => {
    const openCreate = () => { void startNewProfile(); };
    window.addEventListener('tcm-profile-create-requested', openCreate);
    return () => window.removeEventListener('tcm-profile-create-requested', openCreate);
  }, [setRailCollapsed, requestEncounter, openLeftSection]);
  // P5：历史行复诊与查看记录复诊共用同一来源选择事务；确认前零导航、零请求。
  // A5/A6：左栏不再提供“当前档案复诊”第三入口——该概念只保留顶栏主动作
  // （自带真实档案、病程与已归档门禁）和历史行来源预选两种形态。
  const [sourceSelection, setSourceSelection] = useState<FollowupSourceSelection>(closedSelection);
  useEffect(() => {
    setSourceSelection(closedSelection);
    setActiveGroupId(null);
  }, [recordSelection?.selectionId]);
  useEffect(() => {
    const choose = (event: Event) => {
      const detail = (event as CustomEvent<{ profileId: string; selectionId: number }>).detail;
      const selected = useWorkbenchStore.getState().recordSelection;
      if (!selected || selected.profileId !== detail?.profileId || selected.selectionId !== detail.selectionId) return;
            setRailCollapsed(false);
      beginFollowupSelection();
      setSourceSelection({ open: true, preselectedEid: null });
    };
    window.addEventListener('tcm-profile-record-followup', choose);
    return () => window.removeEventListener('tcm-profile-record-followup', choose);
  }, [setRailCollapsed]);

  const popoverRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const profileScrollRef = useRef<HTMLDivElement>(null);
  const historyPanelRef = useRef<HTMLDivElement>(null);

  // 健康档案中心与专科辨证分类是同级区块；健康档案默认展开，可像专科目录一样完全收起。

  /**
   * 折叠交互纪律（R3-2 §3.3.1）：只允许**点击**触发，禁止悬停触发。
   * - 展开：点击图标栏中的展开按钮；
   * - 折叠：点击左栏内的收起按钮；Step > 1 的「临时展开浏览」态下点击左栏之外亦收起。
   * Step 1 不参与「点击其他区域折叠」——该步左栏是主录入面，误收起会直接阻断建档。
   */

  // 选择引用不承载档案本人正文；载入成功后左栏与中栏/右栏统一使用 store 快照画像。
  const viewedProfileInput = profileInput;

  // 草稿严格按 profileId 归属到档案行；未绑定档案的旧条目不再设全局兜底区域。

  const {
    episodeScanKey, restorableDrafts, setRestorableDrafts, draftsScanning, applyRestoreOutcome,
    resumeDraftEntry, handleRecallPendingDraft, handleDiscardRestorableDraft, reinspectCurrentDraft,
  } = useDraftRecovery({
    viewedProfileId, episodeList, drawerScanRevision, recoveryNavigationEpoch,
    requestEncounter, setDraftVerification, setExpandedDraftProfileId, setPreservedNotice,
  });

  /** 将已归档摘要载入工作台多页签只读视图（默认最新复诊轮次，否则初诊「3. 核对与推演」）。 */
  const loadArchivedSummaryIntoWorkbench = async (
    pid: string,
    eid: string,
    summary: EpisodeHistorySummaryResponse,
    scope: ReturnType<typeof captureAsyncScope>,
    seq: number,
  ): Promise<boolean> => {
    if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return false;
    if (summary.profile_id !== pid || summary.episode_id !== eid) return false;
    if (summary.reference_status !== 'archived' || !Array.isArray(summary.entries) || summary.entries.length === 0) {
      return false;
    }
    const rounds = summary.entries.map((e) => ({
      workflow_id: e.workflow_id,
      round_index: e.round_index ?? null,
      encounter_type: e.round_index ? 'follow_up' : 'first_visit',
      sealed: e.sealed === true,
      archived_state: e.archived_state,
    }));
    const followUps = summary.entries
      .filter((e) => typeof e.round_index === 'number' && e.round_index > 0)
      .sort((a, b) => (b.round_index ?? 0) - (a.round_index ?? 0));
    const targetRound = followUps.length > 0 ? followUps[0].round_index! : 0;
    const targetStep = followUps.length > 0 ? undefined : (3 as const);
    useWorkbenchStore.setState({ episodeId: eid, episodeRounds: rounds });
    return await useWorkbenchStore.getState().selectRoundView(targetRound, async () => summary, targetStep);
  };

  /** 打开「历史分析记录（当前档案）」中的指定病程。 */
  const handleOpenEpisode = async (pid: string, eid: string): Promise<void> => {
    const scope = captureAsyncScope();
    const seq = ++roundOpenSeqRef.current;
    setPreservedNotice('');
    try {
      const summary = await getEpisodeHistorySummary(pid, eid);
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
      if (summary?.reference_status === 'archived' && Array.isArray(summary.entries) && summary.entries.length > 0) {
        await loadArchivedSummaryIntoWorkbench(pid, eid, summary, scope, seq);
        return;
      }
    } catch {
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
    }

    const matchedRestorable = restorableDrafts.find((item) => item.profileId === pid && item.episodeId === eid);
    if (matchedRestorable) {
      await resumeDraftEntry(pid, eid, matchedRestorable.receipt);
      return;
    }
    try {
      const resp = await inspectDraft(pid, eid);
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
      const decision = decideInspectOutcome(resp, Date.now());
      if (decision.proceed && decision.receipt) {
        await resumeDraftEntry(pid, eid, decision.receipt);
        return;
      }
      if (decision.verification) {
        setDraftVerification(decision.verification);
        return;
      }
    } catch {
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
    }

    const matchedPending = pendingDrafts.find((d) => d.profileId === pid && d.episodeId === eid);
    if (matchedPending) {
      await handleRecallPendingDraft(matchedPending);
      return;
    }
    setPreservedNotice('该分析记录暂未形成已归档或可继续的草稿内容。');
  };

  /**
   * P1 统一导航：不再用 setProfile 绕行，也不调用会清空现场的 freezeCurrentDraft。
   * 当前现场由 requestEncounter 严格保存；失败保持原工作区并给出重试/明确放弃入口。
   */
  const handleSwitchPatient = async (targetId: string) => {
    const p = profileList.find((item) => item.profile_id === targetId) ?? null;
    if (targetId !== viewedProfileId) setRestorableDrafts([]);
    const beforeState = useWorkbenchStore.getState();
    openLeftSection('profile');
    setActiveGroupId(null);
    setDrawerProfileId(targetId);
    setProfileDrawerMode('profile');
    const result = await requestEncounter({ kind: 'select_profile', profileId: targetId, profileInput: p ? profileInputFromRecord(p) : undefined });
    if (result.status === 'blocked') {
      setPreservedNotice('档案尚未切换；请先处理当前现场的保存问题或在途操作。');
      setAbandonArmed(false);
      return;
    }
    setPreservedNotice('');
    setExpandedDraftProfileId(null);
    setAbandonArmed(false);
    setActiveGroupId(null);
    setProfileDrawerMode('profile');
    setDrawerScanRevision(value => value + 1);

    const st = useWorkbenchStore.getState();
    const shouldCheckArchived =
      result.status === 'opened' ||
      (result.status === 'unchanged' &&
        st.profileId === targetId &&
        st.viewRoundIndex === null &&
        st.phase === 'idle' &&
        !st.episodeId &&
        !st.chiefComplaint.trim() &&
        !st.anchor &&
        Object.keys(st.confirmedFacts).length === 0 &&
        beforeState.viewRoundIndex === null);
    if (!shouldCheckArchived) return;

    const hasLocalPendingOrTemp =
      st.pendingDrafts.some((d) => d.profileId === targetId) ||
      st.temporaryDrafts.some((d) => d.profileId === targetId);
    if (hasLocalPendingOrTemp) return;

    const scope = captureAsyncScope();
    const seq = ++roundOpenSeqRef.current;
    try {
      const recoverable = await listRecoverableEncounters(targetId, null);
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
      if (recoverable.entries.length > 0) return;

      const episodes = await apiGetChecked<Episode[]>(`/profiles/${encodeURIComponent(targetId)}/episodes`);
      if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
      if (!Array.isArray(episodes) || episodes.length === 0) return;

      const sortedEpisodes = [...episodes].sort((a, b) => {
        const ta = typeof a.created_at === 'number' ? a.created_at : 0;
        const tb = typeof b.created_at === 'number' ? b.created_at : 0;
        return tb - ta;
      });
      for (const ep of sortedEpisodes) {
        const eid = ep.episode_id || ep.id;
        if (!eid) continue;
        try {
          const summary = await getEpisodeHistorySummary(targetId, eid);
          if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
          if (summary?.reference_status === 'archived' && Array.isArray(summary.entries) && summary.entries.length > 0) {
            await loadArchivedSummaryIntoWorkbench(targetId, eid, summary, scope, seq);
            return;
          }
        } catch {
          if (seq !== roundOpenSeqRef.current || !isCurrentNavScope(scope)) return;
        }
      }
    } catch {
      // 病程读取失败不阻断档案切换，保持在 Step 1 工作面
    }
  };

  const [entryTab, setEntryTabState] = useState<EntryTab>(readInitialEntryTab);

  const handleSwitchTab = (tab: EntryTab) => {
    if (tab === entryTab) return;
    setEntryTabState(tab);
    setActiveGroupId(null);
    try {
      localStorage.setItem(TRACK_STORAGE_KEY, tab);
    } catch {
      // 写入异常不阻断切换
    }
  };

  const normalGroups = useMemo(() => {
    if (entryTab === 'lifestyle') {
      return LIFESTYLE_GROUPS;
    }
    return ENTRY_GROUPS.filter((g) => g.groupId !== SAFETY_GROUP_ID);
  }, [entryTab]);

  const safetyGroup = useMemo(() => {
    return ENTRY_GROUPS.find((g) => g.groupId === SAFETY_GROUP_ID);
  }, []);

  // 图标坞槽位点击：展开左栏并定位到对应手风琴卡片（零遮挡，自然文档流）
  const expandDockTo = (card: 'profile' | 'catalog' | 'safety') => {
    openLeftSection(card === 'profile' ? 'profile' : 'catalog');
    if (card === 'safety') {
      handleSwitchTab('classic');

      if (safetyGroup) { setProfileDrawerMode(null); setActiveGroupId(safetyGroup.groupId); }
    }
  };

  /**
   * 折叠态（重构计划 §3.2 模式 A / §9.2）：48px 垂直紧凑功能坞（Icon Dock）。
   * 宽度取自配置 rail_icon_bar_px（禁止写死）；五槽位 = 展开 / 新建健康档案 / 健康档案 / 专科目录 / 危急提醒。
   * 新建健康档案在收起态也保留快捷入口，点击后展开左栏并打开新建弹窗。
   * 待确认建议与历史分析属于健康档案内部内容，不占收起态一级槽位；系统设置只在顶栏。
   * 每槽 SVG + Tooltip(与 aria-label 同源) + 键盘可达 + 选中态(aria-current)。
   * 另保留双轨切换入口与上下文微标识（既有测试契约）。
   */
  const unfiledDrafts = localDrafts.filter(({ snapshot }) => snapshot.profileId === null || isPlaceholderProfileIdentity(snapshot.profileId, snapshot.workflowId));
  const drawerProfile = profileList.find(p => p.profile_id === activeDrawerProfileId);
  useEffect(() => {
    if (!viewedProfileId || (profileDrawerMode !== 'profile' && phase !== 'closed')) return;
    void refetchEpisodes();
  }, [viewedProfileId, profileDrawerMode, drawerScanRevision, phase]);
  const [drawerArchives, setDrawerArchives] = useState<Array<{ eid: string; summary: EpisodeHistorySummaryResponse }>>([]);
  const [archivesLoading, setArchivesLoading] = useState(false);
  useEffect(() => {
    if (profileDrawerMode !== 'profile' || !activeDrawerProfileId) return;
    let active = true;
    setDrawerArchives([]);
    setArchivesLoading(true);
    void Promise.all(episodeList.map(async ep => {
      const eid = ep.episode_id || ep.id;
      if (!eid) return null;
      try { const summary = await getEpisodeHistorySummary(activeDrawerProfileId, eid); return summary.reference_status === 'archived' ? { eid, summary } : null; }
      catch { return null; }
    })).then(items => { if (active) { setDrawerArchives(items.filter((item): item is { eid: string; summary: EpisodeHistorySummaryResponse } => item !== null)); setArchivesLoading(false); } });
    return () => { active = false; };
  }, [profileDrawerMode, activeDrawerProfileId, episodeScanKey, drawerScanRevision, phase, JSON.stringify(episodeList)]);
  const drawerDrafts: ProfileDrawerDraft[] = [];
  const seen = new Set<string>();
  if (profileDrawerMode === 'profile') {
    for (const item of restorableDrafts.filter(d => d.profileId === activeDrawerProfileId)) {
      const id = item.receipt.scope?.workflow_id || item.receipt.draft_id;
      seen.add(id);
      drawerDrafts.push({ id, status: '待确认建议', summary: [item.prescriptionName, item.chiefComplaint].filter(Boolean).join(' · ') || '待确认建议', time: formatDraftDate(item.receipt.saved_at, true), onContinue: () => resumeDraftEntry(item.profileId, item.episodeId, item.receipt), onDelete: () => handleDiscardRestorableDraft(item), continueTestId: 'restore-draft-entry', deleteTestId: 'restorable-draft-drop' });
    }
    for (const item of pendingDrafts.filter(d => d.profileId === activeDrawerProfileId)) {
      if (seen.has(item.workflowId)) continue;
      seen.add(item.workflowId);
      drawerDrafts.push({ id: item.workflowId, status: '待确认建议', summary: item.chiefComplaint || item.prescriptionName || '未填写诉求', time: formatDraftDate(item.updatedAt, true), onContinue: () => handleRecallPendingDraft(item), onDelete: async () => { await closeEncounterSafely('drop', item.workflowId); }, continueTestId: 'pending-draft-recall', deleteTestId: 'pending-draft-drop' });
    }
    for (const item of (activeDrawerProfileId === profileId ? preservedEncounters : [])) {
      if (seen.has(item.workflowId)) continue;
      seen.add(item.workflowId);
      drawerDrafts.push({ id: item.workflowId, status: '录入中', summary: item.chiefComplaint || '未填写诉求', time: formatDraftDate(item.savedAt, true), disabled: !recoveryAvailable || item.status === 'pending_operation', onContinue: async () => { await useWorkbenchStore.getState().recoverEncounter(item.workflowId); }, onDelete: async () => { if (await closeEncounterSafely('drop', item.workflowId)) await refreshPreserved(); }, deleteTestId: 'preserved-encounter-drop' });
    }
  }
  for (const { workflowId: wf, snapshot } of (profileDrawerMode === 'unfiled' ? unfiledDrafts : localDrafts.filter(d => d.snapshot.profileId === activeDrawerProfileId))) {
    if (seen.has(wf)) continue;
    seen.add(wf);
    drawerDrafts.push({ id: wf, status: '录入中', summary: snapshot.chiefComplaint || snapshot.profileInput?.name || '未填写诉求', time: formatDraftDate(snapshot.savedAt, true), onContinue: () => continueDraft(wf, snapshot.profileId), onDelete: async () => {
      try { const result = await useWorkbenchStore.getState().deleteLocalDraft(wf); if (result.ok) setLocalDrafts(items => items.filter(item => item.workflowId !== wf)); else setPreservedNotice(result.error || '删除未完成，草稿已保留。'); } catch { setPreservedNotice('删除未完成，草稿已保留。'); }
    } });
  }

  if (railCollapsed) {
    return (
    <RailDock
      railRef={railRef}
      railIconBarPx={railIconBarPx}
      setRailCollapsed={setRailCollapsed}
      patientPopoverOpen={patientPopoverOpen}
      catalogOpen={catalogOpen}
      phase={phase}
      expandDockTo={expandDockTo}
    />
    );
  }

  return (
    <div
      ref={railRef}
      data-testid="rail-left"
      style={{
        // 宽度唯一真源：store.railWidth（与栅格轨道同源）；不再消费 --rail-w（R3-2 §3.2 根因）
        width: `${railWidth}px`,
        height: '100%',
        backgroundColor: 'var(--bg-panel)',
        borderRight: '0.5px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        overflow: 'hidden',
        minHeight: 0,
        userSelect: 'none',
      }}
    >
      {deleteProfileTarget && <ProfileDeleteDialog target={deleteProfileTarget} onClose={() => setDeleteProfileTarget(null)} onAccepted={() => {
        const name = deleteProfileTarget.name;
        setDeleteProfileTarget(null);
        useWorkbenchStore.setState({ profileDeletionNotice: `正在后台删除「${name}」；完成后该档案不会重新出现在列表中。` });
      }} onDeleted={async () => {
        // 兜底路径（本机清理）仍需刷新后收起；后台主路径由持久屏障即时隐藏。
        try { await refetchProfiles(); } catch { /* 删除结果已由服务端确认，列表刷新失败不移除已清理事实 */ }
        setDeleteProfileTarget(null);
        window.dispatchEvent(new Event('tcm-profile-list-changed'));
      }} />}
      <ProfileStatusBanners
        draftVerification={draftVerification}
        reinspectCurrentDraft={reinspectCurrentDraft}
        encounterNavError={encounterNavError}
        recordSelection={recordSelection}
        lastNavTarget={lastNavTarget}
        navFailure={navFailure}
        setAbandonArmed={setAbandonArmed}
        setSourceSelection={setSourceSelection}
        requestEncounter={requestEncounter}
        abandonArmed={abandonArmed}
        abandonAndSwitch={abandonAndSwitch}
      />

      {/* 左栏独立控制条：收起不属于任何业务区块 */}
      <div
        data-testid="rail-header"
        style={{
          flexShrink: 0,
          height: 'var(--panel-header-h)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 var(--s-3)',
          borderBottom: '0.5px solid var(--border)',
          backgroundColor: 'var(--bg-panel)',
        }}
      >
        <span className="rail-title">健康档案与目录</span>
        <button
          type="button"
          data-testid="rail-collapse"
          onClick={() => setRailCollapsed(true)}
          title="收起左栏为图标栏"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '3px',
            fontSize: 'var(--fs-11)',
            color: 'var(--text-secondary)',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '2px 4px',
            whiteSpace: 'nowrap',
          }}
        >
          <PanelLeftClose size={12} /> 收起
        </button>
      </div>

      {/* 一级区块：健康档案中心，与专科辨证分类同级常驻 */}
      <ProfileSection
        popoverRef={popoverRef}
        patientPopoverOpen={patientPopoverOpen}
        catalogOpen={catalogOpen}
        toggleLeftSection={toggleLeftSection}
        viewedProfileInput={viewedProfileInput}
        recordProfileName={recordProfileName}
        recordSelection={recordSelection}
        profilesError={profilesError}
        profileRefreshError={profileRefreshError}
        closeProfileRecord={closeProfileRecord}
        encounterNavBusy={encounterNavBusy}
        startNewProfile={startNewProfile}
        blankHome={blankHome}
        recoveryAvailable={recoveryAvailable}
        preserveRecoverableEncounter={preserveRecoverableEncounter}
        setPreservedNotice={setPreservedNotice}
        refreshPreserved={refreshPreserved}
        unfiledDrafts={unfiledDrafts}
        setActiveGroupId={setActiveGroupId}
        setDrawerProfileId={setDrawerProfileId}
        setProfileDrawerMode={setProfileDrawerMode}
        preservedNotice={preservedNotice}
        profileScrollRef={profileScrollRef}
        profilesLoading={profilesLoading}
        profileList={profileList}
        viewedProfileId={viewedProfileId}
        pendingDrafts={pendingDrafts}
        restorableDrafts={restorableDrafts}
        localDrafts={localDrafts}
        handleSwitchPatient={handleSwitchPatient}
        pendingDeletionReadFailed={pendingDeletionReadFailed}
        pendingProfileDeletions={pendingProfileDeletions}
        setDeleteProfileTarget={setDeleteProfileTarget}
        historyPanelRef={historyPanelRef}
        episodesLoading={episodesLoading}
        episodesError={episodesError}
        refetchEpisodes={refetchEpisodes}
        episodeList={episodeList}
        episodeId={episodeId}
        viewRoundIndex={viewRoundIndex}
        phase={phase}
        handleOpenEpisode={handleOpenEpisode}
        setSourceSelection={setSourceSelection}
        setDeleteNotice={setDeleteNotice}
        setDeleteConfirmed={setDeleteConfirmed}
        setDeleteTarget={setDeleteTarget}
      />

      <CatalogSection
        catalogOpen={catalogOpen}
        toggleLeftSection={toggleLeftSection}
        entryTab={entryTab}
        handleSwitchTab={handleSwitchTab}
        normalGroups={normalGroups}
        activeGroupId={activeGroupId}
        setProfileDrawerMode={setProfileDrawerMode}
        openLeftSection={openLeftSection}
        setActiveGroupId={setActiveGroupId}
        safetyGroup={safetyGroup}
      />

      {/* 向右悬浮二级抽屉 */}
      {/* 专科目录在任何时候都可浏览；查看历史记录时由抽屉内部锁定“改写病症”，
          不让点击整类入口静默失效。 */}
      {profileDrawerMode && <ProfileDrawer key={`${profileDrawerMode}:${activeDrawerProfileId}`} mode={profileDrawerMode} anchorRef={railRef} onClose={() => { setProfileDrawerMode(null); setDrawerProfileId(null); }} busy={encounterNavBusy} notice={preservedNotice} drafts={drawerDrafts} draftsLoading={draftsScanning}
        profile={drawerProfile ? { name: drawerProfile.name || '未命名健康档案', meta: `${genderLabel(drawerProfile.gender)} · ${resolveAge(drawerProfile) || '未填写'}岁`, created: profileLocalTime(drawerProfile.created_at), updated: profileLocalTime(drawerProfile.updated_at) } : undefined}
        history={drawerArchives.flatMap(({ eid, summary }) => summary.entries.map(entry => ({ entry, eid, summary }))).sort((a, b) => b.entry.recorded_at - a.entry.recorded_at).map(({ entry, eid, summary }) => ({ id: `${eid}:${entry.round_index ?? 0}`, label: entry.round_index ? `第 ${entry.round_index} 轮复诊` : '初次分析', summary: summary.chief_complaint || '历史分析', time: formatDraftDate(entry.recorded_at, true), onOpen: async () => { const scope = captureAsyncScope(); const seq = ++roundOpenSeqRef.current; const loaded = await loadArchivedSummaryIntoWorkbench(viewedProfileId!, eid, summary, scope, seq); if (loaded) await useWorkbenchStore.getState().selectRoundView(entry.round_index ?? 0, async () => summary); } }))}
        historyLoading={episodesLoading || archivesLoading}
        onNew={async () => { if (drawerProfile) await requestEncounter({ kind: 'new_encounter', profileId: drawerProfile.profile_id, profileInput: profileInputFromRecord(drawerProfile) }); }}
        onFollowup={() => { beginFollowupSelection(); setSourceSelection({ open: true, preselectedEid: null }); }}
        onDeleteProfile={() => { if (drawerProfile) { setProfileDrawerMode(null); setDeleteProfileTarget({ ...drawerProfile, name: drawerProfile.name || '未命名', version: typeof drawerProfile.version === 'number' ? drawerProfile.version : undefined }); } }}
        details={drawerProfile && typeof drawerProfile.version === 'number' ? <ProfileCenterDetails profile={{ ...drawerProfile, name: drawerProfile.name ?? '', gender: drawerProfile.gender === 'male' || drawerProfile.gender === 'female' ? drawerProfile.gender : 'unknown', version: drawerProfile.version, birth_year: typeof drawerProfile.birth_year === 'number' ? drawerProfile.birth_year : null }} onSaved={() => void refetchProfiles()} /> : <p>档案资料暂不可编辑，请刷新后重试。</p>}
      />}
      <SecondaryDrawer groupId={catalogOpen ? activeGroupId : null} anchorRef={railRef} onClose={() => setActiveGroupId(null)} />

      <EpisodeDeleteDialog
        deleteTarget={deleteTarget}
        deleteConfirmed={deleteConfirmed}
        setDeleteConfirmed={setDeleteConfirmed}
        deleteNotice={deleteNotice}
        setDeleteTarget={setDeleteTarget}
        setDeleteNotice={setDeleteNotice}
        deleteBusy={deleteBusy}
        handleConfirmDelete={handleConfirmDelete}
      />

      {/* P5：来源选择对话框挂在 Popover 之外，避免收起卡片时被一并卸载。 */}
      {sourceSelection.open && viewedProfileId && (
        <FollowupSourceDialog
          key={`${currentFollowupSelection()}:${recordSelection?.selectionId ?? 'active'}`}
          profileId={viewedProfileId!}
          profileInputOverride={viewedProfileInput}
          recordSelectionId={recordSelection?.selectionId}
          preselectedEid={sourceSelection.preselectedEid}
          onClose={() => setSourceSelection(closedSelection)}
        />
      )}
    </div>
  );
}
