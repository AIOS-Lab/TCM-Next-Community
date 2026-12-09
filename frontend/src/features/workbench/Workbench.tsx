import { demoCase, useDemoOnboarding, exitDemo } from '../onboarding/demoCase';
import DemoResultPanel from '../onboarding/DemoResultPanel';
import SpotlightTour from '../onboarding/SpotlightTour';
import CloudNoticeBanner from '../onboarding/CloudNoticeBanner';
import { operatorMessage } from '../../lib/operatorMessage';
import React, { useEffect, useRef, useState } from 'react';
import { WorkbenchStream, streamAnalysisRun } from '../../lib/sse';
import { ANALYSIS_RUN_EVENTS, type RunEvent } from '../../types/api';
import { applyAsyncResult, applyRecordSelectionSnapshot, captureAsyncScope, isCurrentScope, getPanelStageGroup, isResultPanel, resultPanelWidth, useWorkbenchStore } from '../../store/useWorkbenchStore';
import { withIntentNavigationLock } from '../../lib/intentNavigationLock';
import { guardStreamScope } from './sseScope';
import { useClinicalRuntime, toLayoutConfig } from '../../api/queries';
import { inspectDraft, restoreDraftExplicit } from '../../api/drafts';
import { genCommandId } from '../../lib/id';
import { decideInspectOutcome, decideRestoreOutcome } from './draftRestore';
import Topbar from './Topbar';
import Statusbar from './Statusbar';
import RailLeft from './RailLeft';
import CenterMain from './CenterMain';
import RightSide from './RightSide';
import { useProfileRecordView } from './ProfileRecordView';


// 顶层工作台：组合三栏与两条拖拽手柄，并挂载 /workbench/stream 的 SSE 订阅。
//

function LiveWorkbench() {
  const workflowId = useWorkbenchStore((s) => s.workflowId);
  const recordSelection = useWorkbenchStore((s) => s.recordSelection);
  const recordView = useProfileRecordView(recordSelection);
  const appliedRecordRef = useRef<string | null>(null);
  const navigationEpoch = useWorkbenchStore((s) => s.navigationEpoch);
  const deletionPending = useWorkbenchStore((s) => s.profileDeletionPending);
  const phase = useWorkbenchStore((s) => s.phase);
  const recordReadOnly = recordSelection !== null && phase === 'closed';
  const streamActive = useWorkbenchStore(s => (s.profileId !== null || s.phase === 'running') && s.recordSelection === null);
  const railWidth = useWorkbenchStore((s) => s.railWidth);
  const artifactWidth = useWorkbenchStore((s) => s.artifactWidth);
  const artifactCollapsed = useWorkbenchStore(s => s.artifactCollapsed);
  const panelGroup = useWorkbenchStore(getPanelStageGroup);
  const resultPanel = useWorkbenchStore(isResultPanel);
  const rightFocused = useWorkbenchStore(s => s.rightFocused) && resultPanel && !artifactCollapsed;
  const resultWidth = useWorkbenchStore(resultPanelWidth);
  useEffect(() => {
    const state = useWorkbenchStore.getState();
    const pref = state.panelPreferences[panelGroup];
    const enteringReview = state.phase === 'idle' && (state.viewStep ?? state.step) === 3;
    useWorkbenchStore.setState({
      rightFocused: false,
      railCollapsed: resultPanel || panelGroup === 'capture' || !pref.leftOpen,
      artifactCollapsed: !resultPanel && (panelGroup === 'capture' || (!enteringReview && !pref.rightOpen)),
    });
    state.convergeLayout();
  }, [panelGroup, resultPanel, recordSelection?.selectionId]);
  const setRailWidth = useWorkbenchStore((s) => s.setRailWidth);
  const setArtifactWidth = useWorkbenchStore((s) => s.setArtifactWidth);
  const minCenter = useWorkbenchStore((s) => s.minCenterForStep());
  const setViewportWidth = useWorkbenchStore((s) => s.setViewportWidth);
  const setLayoutConfig = useWorkbenchStore((s) => s.setLayoutConfig);
  // 首屏快照恢复会把待确认现场置为“需与后端草稿对账”；链 B 必须跟随这个开关启动，
  // 否则刷新时快照已装回，但恢复 effect 因依赖未变化而永不执行。
  const draftRestoreRequested = useWorkbenchStore((s) => s.draftRestoreRequested);

  // 记录选择是当前工作台的载入动作：等待可核验快照后直接安装到统一 store。
  // 这里不调用 requestEncounter、模型、确认或显式恢复端点；读取失败继续保留原现场。
  useEffect(() => {
    if (!recordSelection) {
      appliedRecordRef.current = null;
      return;
    }
    // 本机已核验快照可立即进入原工作面；后端补充读取继续在后台进行。
    if (!recordView || !recordView.selected || recordView.selected.kind !== 'saved') return;
    if (recordView.selection.selectionId !== recordSelection.selectionId) return;
    const record = recordView.selected;
    const key = `${recordSelection.selectionId}:${record.key}`;
    if (appliedRecordRef.current === key) return;
    if (applyRecordSelectionSnapshot(record.snapshot, recordSelection, record.closed)) {
      appliedRecordRef.current = key;
    }
  }, [recordSelection?.selectionId, recordView?.selectionId, recordView?.loading,
    recordView?.selected?.key, recordView?.selected?.kind]);

  // 开诊心流归零（Master 定案）：
  // 挂载时绝不强行自动灌入旧推演草稿，默认始终保持纯净的新建建档工作台态。
  // 历史待确认草稿仅在操作者显式召回时才加载。

  // R3-2：折叠态双栏（fr 权重 6:4，宽高一律取配置）
  const railCollapsed = useWorkbenchStore((s) => s.railCollapsed);
  const railIconBarPx = useWorkbenchStore((s) => s.layoutConfig.railIconBarPx);

  const setConnection = useWorkbenchStore((s) => s.setConnection);
  const pushThinking = useWorkbenchStore((s) => s.pushThinking);
  const applyInference = useWorkbenchStore((s) => s.applyInference);
  const applyReview = useWorkbenchStore((s) => s.applyReview);
  const applyFinal = useWorkbenchStore((s) => s.applyFinal);
  const setHardStop = useWorkbenchStore((s) => s.setHardStop);
  const setClarify = useWorkbenchStore((s) => s.setClarify);
  const setError = useWorkbenchStore((s) => s.setError);

  const [draggingLeft, setDraggingLeft] = useState(false);
  const [draggingRight, setDraggingRight] = useState(false);
  // 布局配置：唯一事实源为 config/clinical/genui-runtime.json（经后端下发）
  const { data: runtime } = useClinicalRuntime();
  useEffect(() => {
    if (runtime?.layout) {
      try {
        setLayoutConfig(toLayoutConfig(runtime));
      } catch {
        // 配置缺字段时保留兜底值，不做静默兜底为「无约束」
      }
    }
  }, [runtime, setLayoutConfig]);

  // 2026-09-21 SPEC §4.5/§7.3 + P3 §3.4 链 B：刷新后本地快照处于待确认态时与后端草稿对账。
  // 顺序固定：纯读 inspect（零水合）→ 判定 → POST 前捕获 scope → 显式恢复 → A10 判定。
  // 失败一律落 draftVerification（待核验），保持本地快照，不伪造恢复工作面。
  useEffect(() => {
    const st = useWorkbenchStore.getState();
    if (!st.draftRestoreRequested || st.phase !== 'awaiting' || !st.profileId || !st.episodeId) return;
    const pid = st.profileId as string;
    const eid = st.episodeId as string;
    let cancelled = false;
    // 链 B 无导航，纯读结果的状态写入也在守卫内（§5.4）
    const inspectScope = captureAsyncScope();
    void (async () => {
      // A1：纯读，不建会话、不水合
      const resp = await inspectDraft(pid, eid);
      if (cancelled) return;
      const inspectDecision = decideInspectOutcome(resp, Date.now());
      if (!inspectDecision.proceed || !inspectDecision.receipt) {
        // A2：absent（正常无草稿）显式清空，不让旧提示条残留；其余形态写待核验。
        // 复诊例外：服务端已无草稿时，本机 awaiting 复诊快照不能继续冒充可恢复现场
        // （ENG-OP-024）。清除快照并回到来源首诊只读查看，不新建会话、不写 L3。
        const local = useWorkbenchStore.getState();
        const absent = inspectDecision.verification === null;
        if (absent && local.encounterContext.kind === 'follow_up' && local.phase === 'awaiting') {
          applyAsyncResult(inspectScope, () => {
            useWorkbenchStore.getState().discardStaleFollowUpSurface();
          });
          return;
        }
        applyAsyncResult(inspectScope, () =>
          useWorkbenchStore.getState().setDraftVerification(inspectDecision.verification),
        );
        return; // 正常无草稿：保持本地快照，不做假成功提示
      }
      const receipt = inspectDecision.receipt;
      const commandId = genCommandId();
      // 复诊草稿有独立 workflow_id；必须以回执范围为准，不能拿来源首诊 workflow 去恢复。
      const wf = receipt.scope.workflow_id ?? useWorkbenchStore.getState().workflowId;
      // A8：链 B 无导航，POST 之前捕获作用域
      const scope = captureAsyncScope();
      const out = await restoreDraftExplicit({
        commandId,
        workflowId: wf,
        profileId: pid,
        episodeId: eid,
        expectedDraftId: receipt.draft_id,
        expectedStateVersion: receipt.state_version,
        expectedGenerationId: receipt.generation_id,
      });
      if (cancelled) return;
      const restoreDecision = decideRestoreOutcome(out, receipt, Date.now());
      if (restoreDecision.applied) {
        // P1：切人/切分析后到达的迟到对账结果整体丢弃
        applyAsyncResult(scope, () => {
          const store = useWorkbenchStore.getState();
          store.setDraftVerification(null);
          store.setEpisode(eid);
          store.applyBackendDraft({ ...out.draft!, recommendation_generated_at: out.draft?.recommendation_generated_at ?? out.receipt?.recommendation_generated_at ?? receipt.recommendation_generated_at ?? resp.recommendation_generated_at ?? null });
          useWorkbenchStore.setState({ draftRestoreRequested: false });
        });
      } else {
        applyAsyncResult(scope, () =>
          useWorkbenchStore.getState().setDraftVerification(restoreDecision.verification),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // A recalled draft is explicit navigation after this component mounted.
    // Ordinary result/receipt changes must not start another restore request.
  }, [workflowId, navigationEpoch, draftRestoreRequested]);

  // 首屏恢复：刷新页面后从本机活跃快照回到原分析现场（不发请求、不重跑推演）。
  // store 初始化会生成新的 workflowId/profileId，不能据此判断“是否纯净”；
  // 只要当前没有按记录选择进入，就以快照为准，避免刷新后丢失在途分析。
  // 视口变化：由 store 按总宽约束自动收敛（SPEC §5.2.4）
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [setViewportWidth]);

  const activeRunId = useWorkbenchStore(s => s.activeRun?.run_id);
  const profileId = useWorkbenchStore(s => s.profileId);
  const episodeId = useWorkbenchStore(s => s.episodeId);
  useEffect(() => {
    const st = useWorkbenchStore.getState();
    if (streamActive && !activeRunId && (st.phase === 'running' || st.phase === 'awaiting' || st.isRestoredDraft || st.analysisRun.interrupted)) {
      void st.recoverRun();
    }
  }, [streamActive, workflowId, navigationEpoch, profileId, episodeId, activeRunId, phase]);
  useEffect(() => {
    if (!streamActive || !activeRunId || !profileId || !episodeId) return;
    const controller = new AbortController();
    void streamAnalysisRun({ scope: { profile_id: profileId, episode_id: episodeId, workflow_id: workflowId },
      runId: activeRunId, signal: controller.signal,
      cursor: () => useWorkbenchStore.getState().activeRun?.seq ?? 0,
      onEvent: event => useWorkbenchStore.getState().applyRunEvent(event, navigationEpoch),
      onStatus: status => {
        const live = useWorkbenchStore.getState();
        if (live.activeRun?.run_id !== activeRunId || live.navigationEpoch !== navigationEpoch) return;
        if (status === 'interrupted') live.interruptRun();
        if (status === 'live' && live.analysisRun.interrupted) void live.recoverRun();
      },
    });
    return () => controller.abort();
  }, [streamActive, activeRunId, workflowId, navigationEpoch, profileId, episodeId]);

  // SSE 流连接管理
  // P1：effect 建立时捕获作用域，统一在注册层守卫全部事件；切人/切分析后到达的
  // 迟到结果（含 archived_and_closed 的 finishArchive）一律整体丢弃。
  useEffect(() => {
    if (!streamActive) return;
    const scope = captureAsyncScope();
    const stream = new WorkbenchStream(workflowId);
    // 注册层统一守卫：新增事件默认受保护，迟到事件在作用域失配时整体丢弃（§3.6/T08）
    guardStreamScope(stream, scope, setConnection);
    for (const type of ANALYSIS_RUN_EVENTS) {
      stream.on(type, data => {
        const event = data as unknown as RunEvent;
        if (event.event === type) useWorkbenchStore.getState().applyRunEvent(event, navigationEpoch);
      });
    }
    stream.on('thinking_token', (d) => {
      if (typeof d.message === 'string') pushThinking(d.message);
    });
    stream.on('intermediate_result', (d) => {
      if (d.inference) applyInference(d.inference as never);
    });
    stream.on('review_verdict', (d) => {
      const rev = d.review || d.final_review;
      if (rev) applyReview(rev as never);
    });
    stream.on('review_challenge_requested', (d) => {
      useWorkbenchStore.getState().setChallengeRequested({
        challenge: typeof d.challenge === 'string' ? d.challenge : '',
        band: d.band as never,
        review_version: typeof d.review_version === 'number' ? d.review_version : undefined,
      });
    });
    stream.on('review_challenge_replied', (d) => {
      useWorkbenchStore.getState().setChallengeReplied({
        challenge_reply: d.challenge_reply as never,
        challenge_status: d.challenge_status as never,
        challenge_result: d.challenge_result as never,
        challenge_result_reason:
          typeof d.challenge_result_reason === 'string' ? d.challenge_result_reason : undefined,
      });
    });
    stream.on('final_prescription', (d) => {
      if (d.status === 'archived_and_closed') {
        const finalScope = captureAsyncScope();
        void withIntentNavigationLock(() => {
          if (!isCurrentScope(finalScope)) return;
          if (!useWorkbenchStore.getState().finishArchive(Boolean(d.archived_with_risk))) {
            useWorkbenchStore.setState({ error: '服务端已归档，本机关闭记录未保存，请保留原分析现场并重试核验' });
            return;
          }
          // 后端档案状态已转为已存档；失效列表查询，让左栏图标与排序保持一致。
          window.dispatchEvent(new Event('tcm-profile-list-changed'));
        }).catch(() => { useWorkbenchStore.setState({ error: '服务端已归档，本机收尾待核验，请保留原分析现场' }); });
        return;
      }
      if (useWorkbenchStore.getState().phase !== 'closed') {
        applyFinal(d);
        // 调整链 SSE 先于 HTTP 返回时，先收到方案也应立即解除“生成中”。
        if (d.operation_kind === 'adjustment') {
          useWorkbenchStore.setState({ adjustState: 'idle' });
        }
      }
    });
    stream.on('security_gate', (d) => {
      if (d.decision === 'hard_stop') setHardStop(d);
      else if (d.decision === 'clarify') setClarify(d);
    });
    stream.on('cpm_alternatives_ready', (d) => {
      const alts = Array.isArray(d.cpm_alternatives) ? d.cpm_alternatives : [];
      useWorkbenchStore.getState().applyCpmAlternatives(
        alts,
        typeof d.generation_id === 'string' ? d.generation_id : undefined,
        {
          cpm_status: typeof d.status === 'string' ? d.status : (typeof d.cpm_status === 'string' ? d.cpm_status : undefined),
          cpm_blocked_reason: typeof d.cpm_blocked_reason === 'string' ? d.cpm_blocked_reason : undefined,
        }
      );
    });
    stream.on('error', (d) => {
      if (typeof d.message === 'string') setError(operatorMessage(d.message));
    });
    stream.connect();
    return () => stream.close();
  }, [streamActive, workflowId, navigationEpoch, setConnection, pushThinking, applyInference, applyReview, applyFinal, setHardStop, setClarify, setError]);

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const beginDrag = (
    setFlag: React.Dispatch<React.SetStateAction<boolean>>,
    onMove: (e: MouseEvent) => void,
  ) => {
    dragCleanupRef.current?.();
    setFlag(true);
    const onUp = () => {
      setFlag(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = () => {
      setFlag(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 左手柄鼠标拖拽：写入值由 store 做绝对区间 ∩ 总宽约束
  const startLeftDrag = () => beginDrag(setDraggingLeft, (e) => setRailWidth(e.clientX));

  // 右手柄鼠标拖拽：宽度 = 视口 - clientX，再由 store 扣减左栏与中栏最小需求
  const startRightDrag = () => beginDrag(setDraggingRight, (e) => setArtifactWidth(window.innerWidth - e.clientX));

  const handlePx = useWorkbenchStore((s) => s.layoutConfig.handlePx);

  const leftTrack = railCollapsed ? `${railIconBarPx}px` : `${railWidth}px`;
  const leftHandleTrack = railCollapsed ? '' : ` ${handlePx}px`;
  const rightTracks = artifactCollapsed ? ` ${railIconBarPx}px` : ` ${handlePx}px ${resultPanel ? resultWidth : artifactWidth}px`;
  const gridTemplate = rightFocused ? `${railIconBarPx}px minmax(0, 1fr)` : `${leftTrack}${leftHandleTrack} minmax(min(${minCenter}px, max(0px, 100% - ${(railCollapsed ? railIconBarPx : railWidth + handlePx) + (artifactCollapsed ? railIconBarPx : handlePx + (resultPanel ? resultWidth : artifactWidth))}px)), 1fr)${rightTracks}`;

  return (
    <div className="app workbench-app">
      <Topbar />
      <CloudNoticeBanner />
      <div
        className="app-body workbench"
        data-testid="workbench-grid"
        data-result-panel={resultPanel || undefined}
        data-right-focused={rightFocused || undefined}
        style={{
          display: 'grid',
          gridTemplateColumns: gridTemplate,
          position: 'relative',
          height: '100%',
          minHeight: 0,
          // 三栏最小宽度不足时允许横滚，但主区域自身绝不纵向溢出到底栏。
          overflowX: 'auto',
          overflowY: 'hidden',
        }}
      >
        <div data-tour-target="left-rail" style={{ minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}><RailLeft /></div>

        {/* 左 Splitter 手柄：折叠态下图标栏宽由配置固定，拖拽无意义故禁用（不做虚假可拖） */}
        {!railCollapsed && (
        <div
          onMouseDown={() => {
            if (railCollapsed) return;
            startLeftDrag();
          }}
          onDoubleClick={() => {
            if (railCollapsed) return;
            setRailWidth(useWorkbenchStore.getState().layoutConfig.railDefaultPx);
          }}
          title={railCollapsed ? '左栏已折叠，宽度取自配置' : '拖拽调节左栏宽度，双击复位默认值'}
          data-testid="handle-left"
          style={{
            width: `${handlePx}px`,
            cursor: railCollapsed ? 'default' : 'col-resize',
            backgroundColor: draggingLeft ? 'var(--accent)' : 'transparent',
            zIndex: 10,
            transition: 'background-color var(--t)',
          }}
        />
        )}

        <div data-tour-target="center-intake" className="wb-main-reading" hidden={rightFocused}>
          <div className="wb-center-content" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', height: '100%' }}><fieldset disabled={deletionPending || recordReadOnly} aria-label="当前档案信息采集现场" data-record-readonly={recordReadOnly ? 'true' : 'false'} style={{ display: 'contents' }}><CenterMain /></fieldset></div>
        </div>

        {/* 右手柄统一调整持久化像素宽度 */}
        {!artifactCollapsed && !rightFocused && (
          <div
            onMouseDown={() => {
              startRightDrag();
            }}
            title="拖拽调节右栏宽度"
            data-testid="handle-right"
            style={{
              width: `${handlePx}px`,
              cursor: 'col-resize',
              backgroundColor: draggingRight ? 'var(--accent)' : 'transparent',
              zIndex: 10,
              transition: 'background-color var(--t)',
            }}
          />
        )}

        <div data-tour-target="right-results" style={{ minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}><RightSide /></div>
      </div>

      <Statusbar />
    </div>
  );
}

export default function Workbench() {
  const demo = useDemoOnboarding();
  if (!demo.active) return <LiveWorkbench />;
  return <div className="app workbench-app">
    <Topbar /><CloudNoticeBanner />
    <aside className="tcm-demo-banner"><span>内置案例 · 离线只读演示，不占档案配额</span><button type="button" className="btn btn-sm" onClick={exitDemo}>退出演示，开始我的研析</button></aside>
    <div className="tcm-demo-grid">
      <aside data-tour-target="left-rail"><h2>健康档案与专科目录</h2><p>最多 8 份档案 · 演示不占配额</p><h3>经典方证研习</h3><p>{demoCase.title}</p><p>太阳病 · 经方研习</p></aside>
      <main data-tour-target="center-intake"><h2>{demoCase.title}</h2><p>1 主诉 → 2 四诊 → 3 核对</p><label>主诉<textarea readOnly value={demoCase.chiefComplaint} /></label>{demoCase.observations.map(([label, value]) => <label key={label}>{label}<input readOnly value={value} /></label>)}<p>{demoCase.source}</p></main>
      <div data-tour-target="right-results" style={{ padding: 0 }}><DemoResultPanel /></div>
    </div>
    {demo.tour && <SpotlightTour key={demo.revision} />}
  </div>;
}
