import React from 'react';
import { AlertTriangle, ChevronDown, History, Plus, Save, Trash2, User } from 'lucide-react';
import type { useProfiles } from '../../../api/queries';
import { listProfileEncounterRecords, useWorkbenchStore, type WorkbenchState } from '../../../store/useWorkbenchStore';
import { VERIFICATION_TIPS, shouldShowReinspect } from '../draftRestore';
import { beginFollowupSelection, genderLabel, type FollowupSourceSelection } from '../followupSource';
import { profileDeletionJob, type DeletionTarget } from '../profileDeletionRun';
import type { RestorableDraftEntry } from './entryTab';
import { resolveAge } from './formatting';
import type { useEpisodeDeletion } from './useEpisodeDeletion';

type EpisodeDeletion = ReturnType<typeof useEpisodeDeletion>;
type LocalDrafts = Awaited<ReturnType<typeof listProfileEncounterRecords>>['records'];

export function ProfileStatusBanners({
  draftVerification,
  reinspectCurrentDraft,
  encounterNavError,
  recordSelection,
  lastNavTarget,
  navFailure,
  setAbandonArmed,
  setSourceSelection,
  requestEncounter,
  abandonArmed,
  abandonAndSwitch,
}: {
  draftVerification: WorkbenchState['draftVerification'];
  reinspectCurrentDraft: () => Promise<void>;
  encounterNavError: WorkbenchState['encounterNavError'];
  recordSelection: WorkbenchState['recordSelection'];
  lastNavTarget: WorkbenchState['lastNavTarget'];
  navFailure: { target: NonNullable<WorkbenchState['lastNavTarget']> } | null;
  setAbandonArmed: React.Dispatch<React.SetStateAction<boolean>>;
  setSourceSelection: (selection: FollowupSourceSelection) => void;
  requestEncounter: WorkbenchState['requestEncounter'];
  abandonArmed: boolean;
  abandonAndSwitch: WorkbenchState['abandonAndSwitch'];
}) {
  return (
    <>
      {/* P3 待核验：草稿恢复结果不可证明时如实呈现，绝不伪造恢复工作面（§3.4/§6.4） */}
      {draftVerification && (
        <div
          data-testid="draft-verification"
          role="status"
          style={{
            padding: 'var(--s-2) var(--s-3)',
            borderBottom: '0.5px solid var(--border)',
            backgroundColor: 'var(--bg-panel)',
            fontSize: 'var(--fs-12)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 'var(--s-2)',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ color: 'var(--text)' }}>
            {VERIFICATION_TIPS[draftVerification.code] ?? '结果暂不可核验'} · 待核验
          </span>
          {/* 按钮显示唯一判据：shouldShowReinspect(code)；点击只重跑纯读，不重发恢复 */}
          {shouldShowReinspect(draftVerification.code) && (
            <button
              type="button"
              data-testid="draft-reinspect"
              onClick={() => {
                void reinspectCurrentDraft();
              }}
              style={{
                fontSize: 'var(--fs-11)',
                color: 'var(--accent)',
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                padding: 0,
                whiteSpace: 'nowrap',
              }}
            >
              重新查看
            </button>
          )}
        </div>
      )}

      {encounterNavError?.reason === 'pending_operation' && (
        <div role="alert" data-testid="nav-operation-blocked" style={{ padding: 'var(--s-3)', color: 'var(--text)', backgroundColor: 'var(--warning-soft)' }}>
          {encounterNavError.detail}
          {recordSelection && <button type="button" className="btn btn-sm" onClick={() => useWorkbenchStore.getState().closeProfileRecord()}>返回当前分析</button>}
        </div>
      )}
      {/* 原目标失效后仍保留未保存警告，不能重放旧目标。 */}
      {encounterNavError && !lastNavTarget && (
        <div role="alert" data-testid="nav-unsaved-warning">当前分析现场尚未可靠保存，刷新可能导致未保存内容丢失。</div>
      )}
      {/* P1 导航保存失败：保持原现场，提供重试与二次确认放弃，绝不自动丢弃 */}
      {navFailure && (
        <div
          data-testid="nav-save-failure"
          role="alert"
          style={{
            padding: 'var(--s-3)',
            borderBottom: '0.5px solid var(--border)',
            backgroundColor: 'var(--bg-panel)',
            fontSize: 'var(--fs-12)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-2)',
          }}
        >
          <div style={{ color: 'var(--text)' }}>
            当前分析现场尚未可靠保存，已停留在原工作面。刷新可能导致本次未保存内容丢失。
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--s-2)' }}>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="nav-retry"
              onClick={() => {
                if (navFailure.target.kind === 'follow_up' || navFailure.target.kind === 'start_follow_up') {
                  useWorkbenchStore.setState({ lastNavTarget: null });
                  setAbandonArmed(false);
                  beginFollowupSelection();
                  setSourceSelection({ open: true, preselectedEid: null });
                  return;
                }
                void requestEncounter(navFailure.target).then((r) => {
                  if (r.status !== 'blocked') setAbandonArmed(false);
                });
              }}
            >
              重试保存并切换
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="nav-abandon-toggle"
              onClick={() => {
                if (navFailure.target.kind === 'follow_up' || navFailure.target.kind === 'start_follow_up') {
                  useWorkbenchStore.setState({ lastNavTarget: null });
                  setAbandonArmed(false);
                  beginFollowupSelection();
                  setSourceSelection({ open: true, preselectedEid: null });
                  return;
                }
                setAbandonArmed((v) => !v);
              }}
            >
              {abandonArmed ? '取消放弃' : '放弃并离开'}
            </button>
            {abandonArmed && (
              <button
                type="button"
                className="btn btn-sm"
                data-testid="nav-abandon-confirm"
                onClick={() => {
                  const target = useWorkbenchStore.getState().lastNavTarget;
                  if (!target) return;
                  if (target.kind === 'follow_up' || target.kind === 'start_follow_up') {
                    useWorkbenchStore.setState({ lastNavTarget: null });
                    setAbandonArmed(false);
                    beginFollowupSelection();
                    setSourceSelection({ open: true, preselectedEid: null });
                    return;
                  }
                  void abandonAndSwitch(target, { confirmed: true }).then((r) => {
                    if (r.status !== 'blocked') setAbandonArmed(false);
                  });
                }}
              >
                确认放弃（不可恢复）
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function ProfileSection({
  popoverRef,
  patientPopoverOpen,
  catalogOpen,
  toggleLeftSection,
  viewedProfileInput,
  recordProfileName,
  recordSelection,
  profilesError,
  profileRefreshError,
  closeProfileRecord,
  encounterNavBusy,
  startNewProfile,
  blankHome,
  recoveryAvailable,
  preserveRecoverableEncounter,
  setPreservedNotice,
  refreshPreserved,
  unfiledDrafts,
  setActiveGroupId,
  setDrawerProfileId,
  setProfileDrawerMode,
  preservedNotice,
  profileScrollRef,
  profilesLoading,
  profileList,
  viewedProfileId,
  pendingDrafts,
  restorableDrafts,
  localDrafts,
  handleSwitchPatient,
  pendingDeletionReadFailed,
  pendingProfileDeletions,
  setDeleteProfileTarget,
  historyPanelRef,
  episodesLoading,
  episodesError,
  refetchEpisodes,
  episodeList,
  episodeId,
  viewRoundIndex,
  phase,
  handleOpenEpisode,
  setSourceSelection,
  setDeleteNotice,
  setDeleteConfirmed,
  setDeleteTarget,
}: {
  popoverRef: React.Ref<HTMLDivElement>;
  patientPopoverOpen: boolean;
  catalogOpen: boolean;
  toggleLeftSection: WorkbenchState['toggleLeftSection'];
  viewedProfileInput: WorkbenchState['profileInput'];
  recordProfileName: string;
  recordSelection: WorkbenchState['recordSelection'];
  profilesError: boolean;
  profileRefreshError: boolean;
  closeProfileRecord: WorkbenchState['closeProfileRecord'];
  encounterNavBusy: WorkbenchState['encounterNavBusy'];
  startNewProfile: () => Promise<void>;
  blankHome: boolean;
  recoveryAvailable: boolean;
  preserveRecoverableEncounter: WorkbenchState['preserveRecoverableEncounter'];
  setPreservedNotice: (notice: string) => void;
  refreshPreserved: () => Promise<void>;
  unfiledDrafts: LocalDrafts;
  setActiveGroupId: (id: null) => void;
  setDrawerProfileId: (id: null) => void;
  setProfileDrawerMode: (mode: 'unfiled') => void;
  preservedNotice: string;
  profileScrollRef: React.Ref<HTMLDivElement>;
  profilesLoading: boolean;
  profileList: NonNullable<ReturnType<typeof useProfiles>['data']>;
  viewedProfileId: string | null;
  pendingDrafts: WorkbenchState['pendingDrafts'];
  restorableDrafts: RestorableDraftEntry[];
  localDrafts: LocalDrafts;
  handleSwitchPatient: (id: string) => Promise<void>;
  pendingDeletionReadFailed: boolean;
  pendingProfileDeletions: DeletionTarget[];
  setDeleteProfileTarget: (target: DeletionTarget) => void;
  historyPanelRef: React.Ref<HTMLDivElement>;
  episodesLoading: boolean;
  episodesError: boolean;
  refetchEpisodes: EpisodeDeletion['refetchEpisodes'];
  episodeList: EpisodeDeletion['episodeList'];
  episodeId: WorkbenchState['episodeId'];
  viewRoundIndex: WorkbenchState['viewRoundIndex'];
  phase: WorkbenchState['phase'];
  handleOpenEpisode: (pid: string, eid: string) => Promise<void>;
  setSourceSelection: (selection: FollowupSourceSelection) => void;
  setDeleteNotice: EpisodeDeletion['setDeleteNotice'];
  setDeleteConfirmed: EpisodeDeletion['setDeleteConfirmed'];
  setDeleteTarget: EpisodeDeletion['setDeleteTarget'];
}) {
  return (
    <div
      ref={popoverRef}
      data-testid="profile-section"
      style={{
        // 左栏可用高度中，健康档案中心展开时最多占 42%，保障下方辨证目录主体视野与呼吸感。
        flex: patientPopoverOpen ? (catalogOpen ? '0 1 42%' : '1 1 auto') : '0 0 auto',
        maxHeight: patientPopoverOpen && catalogOpen ? '42%' : undefined,
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        borderBottom: '1px solid var(--border)',
      }}
    >
      <button
        type="button"
        data-testid="patient-popover-trigger"
        aria-expanded={patientPopoverOpen}
        aria-controls="profile-accordion-panel"
        title={patientPopoverOpen ? '收起健康档案中心' : '展开健康档案中心'}
        onClick={() => toggleLeftSection('profile')}
        className="wb-rail-section-btn"
        style={{ color: viewedProfileInput.name ? 'var(--accent)' : undefined }}
      >
        <User size={15} style={{ flexShrink: 0 }} />
        <span className="rail-section-title">健康档案中心</span>
        <span className="wb-rail-profile-summary">
          {viewedProfileInput.name || recordProfileName || (recordSelection ? '记录不可用' : '未选择')}
        </span>
        <ChevronDown size={14} style={{ flexShrink: 0, transform: patientPopoverOpen ? 'rotate(180deg)' : 'none', transition: 'var(--t)' }} />
      </button>

      {(profilesError || profileRefreshError) && (
        <div role="alert">{profileRefreshError ? '档案已创建，但列表刷新失败；请勿重复建档，稍后重试读取。' : '档案列表读取失败，显示的列表可能不完整。'}</div>
      )}

      {/* 查看历史记录是显式模式：目录仍可浏览，但不得改写本次分析；
          这里提供始终可见的退出路径，避免“读取中 + 目录点不开”的无出边状态。 */}
      {recordSelection && (
        <div
          data-testid="record-view-bar"
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 'var(--s-2)',
            padding: '3px var(--s-3)',
            borderBottom: '0.5px solid var(--border-subtle)',
            backgroundColor: 'var(--warning-soft)',
            color: 'var(--text-secondary)',
            fontSize: 'var(--fs-10)',
          }}
        >
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            正在查看历史记录{recordProfileName ? `：${recordProfileName}` : ''}
          </span>
          <button
            type="button"
            data-testid="record-view-exit"
            onClick={() => closeProfileRecord()}
            style={{
              flexShrink: 0,
              padding: '1px 6px',
              borderRadius: 'var(--r-xs)',
              border: '0.5px solid var(--border)',
              backgroundColor: 'var(--bg-panel)',
              color: 'var(--text)',
              fontSize: 'var(--fs-10)',
              cursor: 'pointer',
            }}
          >
            返回原现场
          </button>
        </div>
      )}

      {patientPopoverOpen && (
        <div
          id="profile-accordion-panel"
          data-testid="profile-accordion-panel"
          style={{
            flex: 1,
            minHeight: 0,
            padding: 'var(--s-3)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            overscrollBehavior: 'contain',
          }}
        >
          {/* 顶部统一操作条：只保留「新建档案 / 保存当前分析」两个动作，始终并排一行。 */}
          <div
            data-testid="profile-action-bar"
            style={{
              flexShrink: 0,
              display: 'flex',
              flexWrap: 'nowrap',
              alignItems: 'center',
              gap: '4px',
              paddingBottom: 'var(--s-2)',
              marginBottom: 'var(--s-2)',
              borderBottom: '0.5px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              data-testid="rail-new-profile"
              aria-label="新建健康档案"
              title="清空当前输入并进入初次分析页"
              disabled={encounterNavBusy}
              onClick={() => void startNewProfile()}
              className="wb-rail-action wb-rail-action-primary"
            >
              <Plus size={12} /> 新建健康档案
            </button>
            {!blankHome && <button
              type="button"
              data-testid="rail-save-current"
              disabled={encounterNavBusy || blankHome}
              title={blankHome ? '请先选择健康档案或填写分析内容' : recoveryAvailable ? '保存为本档案的一条可恢复分析，之后可在该档案草稿中继续' : '保存为本档案的一条可恢复分析；安全校验暂不可用，暂不能载入'}
              onClick={async () => {
                const outcome = await preserveRecoverableEncounter();
                setPreservedNotice(outcome.status === 'blocked'
                  ? '保存未完成；当前内容未切换，请保留页面并重试。'
                  : recoveryAvailable ? '已保存为本档案的一条可恢复分析，可在该档案草稿中继续；载入时仍将自动核对。' : '当前分析已保存；安全校验暂不可用，暂不能载入，请保留页面。');
                await refreshPreserved();
              }}
              className="wb-rail-action"
            >
              <Save size={12} /> 保存当前分析
            </button>}
          </div>

          {/* 波次二：移除「新建空白首次分析」多头入口；建档统一走上方操作条的「新建档案」，
              分析发起统一由中栏采集与右栏连续分析承接（重构计划 §3.2 / §7.2）。 */}

          {unfiledDrafts.length > 0 && <button type="button" className="btn btn-sm profile-drawer-unfiled" onClick={() => { setActiveGroupId(null); setDrawerProfileId(null); setProfileDrawerMode('unfiled'); }}>未建档暂存 ({unfiledDrafts.length})</button>}
          {/* 全部档案：建立时间升序；草稿下拉栏只属于展开它的档案行。
              标题与操作条固定，列表及当前档案详情在独立滚动区内。 */}
          <div style={{ flexShrink: 0, fontSize: 'var(--fs-11)', color: 'var(--text-muted)', fontWeight: 600, marginBottom: '2px' }}>
            全部档案
          </div>
          {preservedNotice && (
            <p role="status" style={{ flexShrink: 0, margin: '0 0 var(--s-2)', fontSize: 'var(--fs-11)', color: 'var(--text-secondary)' }}>
              {preservedNotice}
            </p>
          )}
          <div
            ref={profileScrollRef}
            data-testid="profile-scroll"
            style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', display: 'flex', flexDirection: 'column' }}
          >
          <div data-testid="profile-list" className="rail-profile-list">
            {profilesLoading ? <p role="status">健康档案加载中…</p> : profileList.length === 0 && !profilesError ? <p className="profile-drawer-empty">暂无档案</p> : null}
            {profileList.map(p => {
              const selected = viewedProfileId === p.profile_id;
              const age = resolveAge(p);
              const pending = pendingDrafts.filter(d => d.profileId === p.profile_id);
              const server = selected ? restorableDrafts.filter(d => d.profileId === p.profile_id) : [];
              const ids = new Set([...pending.map(d => d.workflowId), ...server.map(d => d.receipt.scope?.workflow_id)]);
              const count = ids.size + localDrafts.filter(d => d.snapshot.profileId === p.profile_id && !ids.has(d.workflowId)).length;
              return <button type="button" key={p.profile_id} data-profile-id={p.profile_id} aria-pressed={selected} className="rail-profile-card profile-drawer-index-row" data-selected={selected || undefined} onClick={() => void handleSwitchPatient(p.profile_id)}>
                <strong>{p.name || p.relationship_tag || '未命名健康档案'}</strong><span data-testid="profile-meta">{genderLabel(p.gender)}{age ? ` · ${age}岁` : ''}</span>
                {(count > 0 || p.archive_state === 'archived') && <span className="profile-drawer-badge">{server.length || pending.length ? `待确认 ${Math.max(server.length, pending.length)}` : count ? `草稿 ${count}` : '历史'}</span>}
              </button>;
            })}
            {pendingDeletionReadFailed && <div className="field-warning" role="alert">删除记录读取失败，删除结果待核验，请重新读取后核对。</div>}
            {pendingProfileDeletions.map(target => {
              const job = profileDeletionJob(target.profile_id);
              const running = job?.state === 'running';
              return (
                <button
                  key={`pending-delete:${target.profile_id}`}
                  type="button"
                  data-testid="pending-profile-delete"
                  className="btn btn-sm"
                  disabled={running}
                  title={running ? '服务端正在后台核验并删除，完成后本机自动清理' : '打开原命令核验，不会生成新的删除命令'}
                  onClick={() => setDeleteProfileTarget(target)}
                  style={{ marginTop: '2px', justifyContent: 'flex-start', textAlign: 'left', color: running ? 'var(--text-muted)' : 'var(--danger, #b42318)' }}
                >
                  <Trash2 size={12} />
                  {running ? '后台删除处理中' : '核验并续办删除'}「{target.name}」
                </button>
              );
            })}
          </div>
          {/* 当前档案本人的病程记录与整病程删除入口（SPEC §6.5 第三行） */}
          {viewedProfileId && (
            <div data-testid="episode-list" ref={historyPanelRef} style={{ marginTop: 'var(--s-3)', display: 'flex', flexDirection: 'column', gap: '2px' }}>
              <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)', fontWeight: 600, marginBottom: '2px' }}>
                历史分析记录（当前档案）
              </div>
              {episodesLoading && <div>历史分析记录加载中…</div>}
              {episodesError && <div role="alert">历史分析记录读取失败 <button type="button" onClick={() => void refetchEpisodes()}>重试</button></div>}
              {!episodesLoading && !episodesError && episodeList.length === 0 && (
                <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)', fontStyle: 'italic', padding: '4px 8px' }}>
                  暂无历史分析记录
                </div>
              )}
              {episodeList.map((ep) => {
                const eid = ep.episode_id || ep.id;
                if (!eid) return null;
                const isEpisodeViewing = episodeId === eid && (viewRoundIndex !== null || phase === 'closed');
                const hasPendingBackendDraft = restorableDrafts.some((r) => r.episodeId === eid);
                return (
                  <div
                    key={eid}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isEpisodeViewing}
                    data-testid="episode-item"
                    data-episode-id={eid}
                    onClick={() => void handleOpenEpisode(viewedProfileId, eid)}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        void handleOpenEpisode(viewedProfileId, eid);
                      }
                    }}
                    title={hasPendingBackendDraft ? '点击恢复该待确认分析' : '点击载入该已归档分析（只读查看）'}
                    style={{
                      padding: '4px 8px',
                      borderRadius: 'var(--r-xs)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '6px',
                      fontSize: 'var(--fs-11)',
                      color: isEpisodeViewing ? 'var(--accent)' : 'var(--text)',
                      backgroundColor: isEpisodeViewing ? 'var(--accent-soft)' : 'var(--bg-sunken)',
                      border: isEpisodeViewing ? '0.5px solid var(--accent-border)' : '0.5px solid transparent',
                      cursor: 'pointer',
                      marginBottom: '2px',
                    }}
                  >
                    <div
                      style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      title={ep.chief_complaint || '未命名分析'}
                    >
                      {ep.chief_complaint || '未命名分析'}
                    </div>
                    <span style={{ fontSize: 'var(--fs-12)', color: hasPendingBackendDraft ? 'var(--gold)' : 'var(--accent)', flexShrink: 0 }}>
                      {hasPendingBackendDraft ? '待确认' : '已归档'}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-accent"
                        data-testid="episode-followup"
                        style={{ padding: '2px 6px', fontSize: 'var(--fs-11)', height: '20px' }}
                        title="基于该历史分析选择复诊来源"
                        onClick={(e) => {
                          e.stopPropagation();
                                                      // 病程行只预选来源，仍须在统一选择器中核验并确认。
                          beginFollowupSelection();
                          setSourceSelection({ open: true, preselectedEid: eid });
                        }}
                      >
                        <History size={11} style={{ marginRight: '2px' }} /> 复诊
                      </button>
                      <button
                        type="button"
                        data-testid="episode-delete"
                        title="删除该历史分析记录（需确认短语）"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteNotice(null);
                          setDeleteConfirmed(false);
                          setDeleteTarget({ profile_id: viewedProfileId, episode_id: eid, label: ep.chief_complaint || '未命名分析' });
                        }}
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--text-muted)',
                          display: 'flex',
                          alignItems: 'center',
                          padding: '2px',
                        }}
                      >
                        <Trash2 size={12} color="var(--text-muted)" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  );
}

export function EpisodeDeleteDialog({
  deleteTarget,
  deleteConfirmed,
  setDeleteConfirmed,
  deleteNotice,
  setDeleteTarget,
  setDeleteNotice,
  deleteBusy,
  handleConfirmDelete,
}: {
  deleteTarget: EpisodeDeletion['deleteTarget'];
  deleteConfirmed: boolean;
  setDeleteConfirmed: EpisodeDeletion['setDeleteConfirmed'];
  deleteNotice: EpisodeDeletion['deleteNotice'];
  setDeleteTarget: EpisodeDeletion['setDeleteTarget'];
  setDeleteNotice: EpisodeDeletion['setDeleteNotice'];
  deleteBusy: boolean;
  handleConfirmDelete: EpisodeDeletion['handleConfirmDelete'];
}) {
  return (
    <>
      {/* 整病程删除确认 Modal（SPEC §6.5）：确认短语逐字输入，不确认不发送 */}
      {deleteTarget && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'var(--overlay)',
            zIndex: 95,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            backdropFilter: 'blur(8px)',
          }}
        >
          <div
            style={{
              width: '400px',
              backgroundColor: 'var(--bg-panel)',
              border: '0.5px solid var(--border-strong)',
              borderRadius: 'var(--r-lg)',
              boxShadow: 'var(--shadow-lg)',
              padding: 'var(--s-6)',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--s-4)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', fontWeight: 600, color: 'var(--danger)' }}>
              <AlertTriangle size={18} />
              <span>删除历史分析记录</span>
            </div>
            <div style={{ fontSize: 'var(--fs-13)', lineHeight: 1.6, color: 'var(--text-secondary)' }}>
              将删除分析「{deleteTarget.label}」的建议、记录、事实与关联产物，删除不可恢复；
              同一档案的其他分析不受影响。
            </div>
            <label>
              <input type="checkbox" checked={deleteConfirmed} onChange={(e) => setDeleteConfirmed(e.target.checked)} autoFocus />
              我确认删除此分析记录
            </label>
            {deleteNotice && (
              <div
                role="alert"
                data-testid="delete-notice"
                style={{
                  padding: 'var(--s-2) var(--s-3)',
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: 'var(--warning-soft)',
                  border: '0.5px solid var(--warning-border)',
                  color: 'var(--warning)',
                  fontSize: 'var(--fs-12)',
                  lineHeight: 1.6,
                }}
              >
                {deleteNotice}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--s-3)' }}>
              <button
                type="button"
                data-testid="delete-cancel"
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteConfirmed(false);
                  setDeleteNotice(null);
                }}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--r-sm)',
                  border: '0.5px solid var(--border)',
                  backgroundColor: 'transparent',
                  color: 'var(--text)',
                  cursor: 'pointer',
                  fontSize: 'var(--fs-12)',
                }}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="delete-confirm"
                disabled={!deleteConfirmed || deleteBusy}
                onClick={() => void handleConfirmDelete()}
                style={{
                  padding: '6px 14px',
                  borderRadius: 'var(--r-sm)',
                  border: 'none',
                  backgroundColor: !deleteConfirmed || deleteBusy ? 'var(--text-muted)' : 'var(--danger)',
                  color: 'var(--text-inverse)',
                  fontWeight: 600,
                  cursor: !deleteConfirmed || deleteBusy ? 'not-allowed' : 'pointer',
                  fontSize: 'var(--fs-12)',
                }}
              >
                {deleteBusy ? '删除中...' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
