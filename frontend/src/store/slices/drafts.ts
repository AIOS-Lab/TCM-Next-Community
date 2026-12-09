import { assertLocalValueWritable, profileIsDeleted } from '../../lib/profileDeletionLocal';
import { IntentNavigationLockError, withIntentNavigationLock } from '../../lib/intentNavigationLock';
import { genId } from '../../lib/id';
import { asDecision } from '../../types/api';
import type { FinalPack, Review } from '../../types/api';
import type { ActiveEncounterSnapshot, DiseaseAnchor, PendingDraftRecord, PendingDraftSummary, SwitchResult, TemporaryDraft } from '../../features/workbench/types';
import { readJson, safeRemoveItem, safeSetItem } from '../persistence/preferences';
import type { ActiveSaveOutcome, DraftsSaveOutcome, RecoverableEntry, WorkbenchState } from '../types';
import { ACTIVE_ENCOUNTER_KEY, PENDING_DRAFTS_KEY, PENDING_DRAFT_LIMIT, readActiveEncounter, readExactScopedEncounter, readPendingDraftRecords, readPendingDrafts, scopedEncounterKey } from '../persistence/encounterStorage';
import { RECOVERABLE_CLOSED_PREFIX, RECOVERABLE_INDEX_KEY, readRecoverableIndex, revokeRecoverableEncounter, scopedDigest } from '../persistence/recoveryRegistry';
import { backendDraftToSnapshot, defaultProfileInput, isPlainObject, resolveDraftChiefComplaint, snapshotFromState, snapshotHasContent, snapshotToStatePatch } from '../projections/snapshots';
import type { StateCreator } from 'zustand';
import { nextNavigationEpoch, seedNavigationEpoch, captureAsyncScope, isCurrentScope } from '../runtime/asyncScope';
import { pureStatePatch, localIntentGateAllows, saveCurrentEncounterUnderLock, cancelPendingEncounterWrite, recoverEncounterTransaction, recallPendingDraftSafely, prefetchEncounterRecoveryAdmission } from '../runtime/encounterTransactions';

export const createDraftsSlice = ((set, get) => ({
  isRestoredDraft: false,
  temporaryDrafts: [],
  pendingDrafts: readPendingDrafts(),
  backendDraft: null,
  encounterEpoch: 0,
  draftOp: 'idle',
  draftNotice: null,
  intakeDraftStatus: null,
  draft: { chief: '', extra: '', facts: {}, severity: 6, duration: 3 },
  entryChips: [],

  freezeCurrentDraft: () => {
    const s = get();
    if (!s.profileInput.name && !s.chiefComplaint && !s.anchor && Object.keys(s.confirmedFacts).length === 0) {
      return;
    }
    const draft: TemporaryDraft = {
      draftId: genId('draft'),
      timestamp: Date.now(),
      profileInput: { ...s.profileInput, phone: '' },
      anchor: s.anchor ? { ...s.anchor } : null,
      chiefComplaint: s.chiefComplaint,
      step: s.step,
      confirmedFacts: { ...s.confirmedFacts },
      // §3.3：逐条带 scope，防止把 A 的临时录入灌进 B 的工作面。
      // 注意本 action 会把现场重置为纯净态（profileId/episodeId 置 null），
      // 因此草稿 scope 必须记录「冻结后的工作面身份」，否则紧随其后的正常召回
      // 会被判为跨 scope 而误伤；workflowId 保持不变，足以区分不同分析。
      profileId: null,
      episodeId: null,
      workflowId: s.workflowId,
    };
    set((prev) => ({
      temporaryDrafts: [draft, ...prev.temporaryDrafts.slice(0, 9)],
      // 重置当前工作区为初始纯净状态
      profileInput: { ...defaultProfileInput },
      anchor: null,
      chiefComplaint: '',
      step: 1,
      viewStep: null,
      maxReachedStep: 1,
      candidateFacts: [],
      confirmedFacts: {},
      captureCurrent: [],
      captureHistory: [],
      intakeRef: null,
      supplementState: 'idle',
      supplementQuestions: [],
      supplementError: null,
      supplementRound: null,
      supplementExcluded: new Set<string>(),
      profileId: null,
      episodeId: null,
      // 换人即作废工作面与装配结果（SPEC §6 作用域）
      workSurfaceStatus: 'stale',
      generationId: null,
      assemblyToken: null,
      assemblyRequestHash: null,
      assemblyInputRevision: null,
      assemblyState: 'idle',
      assemblyError: null,
      anchorRelation: null,
      currentClinicalContext: null,
      assemblyPath: null,
      assemblyArchetypes: [],
      assemblyQuestions: [],
      inputRevision: 1,
      frozenRevision: null,
    }));
  },

  restoreDraft: (draftId) => {
    const s = get();
    const target = s.temporaryDrafts.find((d) => d.draftId === draftId);
    if (!target) return;
    // §3.3：只恢复与当前 scope 一致的条目；不同 scope 的条目保留但不自动应用。
    // 旧数据无 scope 字段时，只在当前同样是纯净态（未选人）才允许恢复。
    const legacy = target.profileId === undefined && target.workflowId === undefined;
    const legacyAllowed = legacy && (s.profileId ?? null) === null;
    const scopeMatches =
      (target.profileId ?? null) === (s.profileId ?? null) &&
      (target.episodeId ?? null) === (s.episodeId ?? null) &&
      (target.workflowId ?? null) === (s.workflowId ?? null);
    if (!scopeMatches && !legacyAllowed) return;
    set({
      profileInput: { ...target.profileInput },
      anchor: target.anchor ? { ...target.anchor } : null,
      chiefComplaint: target.chiefComplaint,
      step: target.step,
      confirmedFacts: { ...target.confirmedFacts },
      temporaryDrafts: s.temporaryDrafts.filter((d) => d.draftId !== draftId),
    });
  },

  removeDraft: (draftId) =>
    set((s) => ({
      temporaryDrafts: s.temporaryDrafts.filter((d) => d.draftId !== draftId),
    })),

  // ---------------- R3-1：活跃分析草稿持久化与草稿架 ----------------

  /**
   * 保存活跃分析快照（只写白名单字段，禁止整库序列化）。
   * 无任何非空数据时不写盘，保持「就绪待录入」纯净态。
   */
  /**
   * P1 严格保存（合同 §3.5）：临床现场可靠写入，不吞异常、写后回读校验。
   * 顺序固定「先全局键后 scoped 键」，两键写同一份完整 JSON；失败不回滚、不假成功。
   */
  strictSaveActiveEncounter: (snap: ActiveEncounterSnapshot): ActiveSaveOutcome => {
    let jsonStr: string;
    try {
      assertLocalValueWritable(snap);
      jsonStr = JSON.stringify(snap);
    } catch {
      return { ok: false, reason: 'serialization_failed' };
    }
    const keys = [ACTIVE_ENCOUNTER_KEY, scopedEncounterKey(snap.workflowId)];
    try {
      // 原生 setItem：QuotaExceededError 等异常必须向上冒泡到导航事务
      localStorage.setItem(keys[0], jsonStr);
      localStorage.setItem(keys[1], jsonStr);
    } catch (e) {
      return { ok: false, reason: 'write_failed', detail: e instanceof Error ? e.name : 'unknown' };
    }
    for (const key of keys) {
      try {
        const back = localStorage.getItem(key);
        if (back !== jsonStr) return { ok: false, reason: 'readback_mismatch', detail: key };
        const parsed = JSON.parse(back) as ActiveEncounterSnapshot;
        if (
          parsed.schemaVersion !== snap.schemaVersion ||
          parsed.workflowId !== snap.workflowId ||
          parsed.profileId !== snap.profileId ||
          parsed.episodeId !== snap.episodeId ||
          parsed.navigationEpoch !== snap.navigationEpoch
        ) {
          return { ok: false, reason: 'readback_mismatch', detail: key };
        }
      } catch {
        return { ok: false, reason: 'readback_mismatch', detail: key };
      }
    }
    return { ok: true, snapshot: snap, keys };
  },

  strictSavePendingDrafts: (records: PendingDraftRecord[]): DraftsSaveOutcome => {
    let jsonStr: string;
    try {
      assertLocalValueWritable(records);
      jsonStr = JSON.stringify(records);
    } catch {
      return { ok: false, reason: 'serialization_failed' };
    }
    try {
      localStorage.setItem(PENDING_DRAFTS_KEY, jsonStr);
    } catch (e) {
      return { ok: false, reason: 'write_failed', detail: e instanceof Error ? e.name : 'unknown' };
    }
    try {
      const back = localStorage.getItem(PENDING_DRAFTS_KEY);
      if (back !== jsonStr) return { ok: false, reason: 'readback_mismatch' };
      const parsed = JSON.parse(back) as PendingDraftRecord[];
      if (!Array.isArray(parsed) || parsed.length !== records.length ||
        parsed.some((r, i) => r.workflowId !== records[i].workflowId)) {
        return { ok: false, reason: 'readback_mismatch' };
      }
    } catch {
      return { ok: false, reason: 'readback_mismatch' };
    }
    return { ok: true, records, keys: [PENDING_DRAFTS_KEY] };
  },

  preserveRecoverableEncounter: async () => {
    if (get().encounterNavBusy || get().phase === 'running') return { status: 'blocked', reason: 'busy' };
    const scope = captureAsyncScope();
    set({ encounterNavBusy: true });
    try {
      return await withIntentNavigationLock(async (): Promise<SwitchResult> => {
        if (!isCurrentScope(scope)) return { status: 'blocked', reason: 'busy' };
        const snap = snapshotFromState(get());
        if (snap.phase === 'closed' || snap.pendingOperation || !snapshotHasContent(snap)) {
          return { status: 'blocked', reason: 'scope_unavailable' };
        }
        const closedKey = RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(snap.workflowId);
        if (localStorage.getItem(closedKey) !== null) return { status: 'blocked', reason: 'scope_unavailable' };
        const index = readRecoverableIndex();
        const saved = get().strictSaveActiveEncounter(snap);
        if (!saved.ok) return { status: 'blocked', reason: 'save_failed' };
        const exact = readExactScopedEncounter(snap.workflowId);
        if (exact.status !== 'ok') return { status: 'blocked', reason: 'save_failed' };
        const digest = await scopedDigest(exact.raw);
        if (!isCurrentScope(scope) || JSON.stringify(snapshotFromState(get()), (key, value) => key === 'savedAt' ? undefined : value) !==
            JSON.stringify(snap, (key, value) => key === 'savedAt' ? undefined : value)) return { status: 'blocked', reason: 'save_failed' };
        if (localStorage.getItem(scopedEncounterKey(snap.workflowId)) !== exact.raw || localStorage.getItem(closedKey) !== null) {
          return { status: 'blocked', reason: 'save_failed' };
        }
        const entry: RecoverableEntry = { workflowId: snap.workflowId, profileId: snap.profileId,
          episodeId: snap.episodeId, sourceEpisodeId: snap.encounterContext?.kind === 'follow_up' ? snap.encounterContext.sourceEpisodeId : null,
          navigationEpoch: snap.navigationEpoch ?? 0, scopedDigest: digest };
        const raw = JSON.stringify({ version: 1, entries: [...index.entries.filter(e => e.workflowId !== snap.workflowId), entry] });
        localStorage.setItem(RECOVERABLE_INDEX_KEY, raw);
        if (localStorage.getItem(RECOVERABLE_INDEX_KEY) !== raw) return { status: 'blocked', reason: 'save_failed' };
        return { status: 'unchanged', reason: 'none' };
      });
    } catch (error) {
      return { status: 'blocked', reason: error instanceof IntentNavigationLockError ? 'busy' : 'save_failed' };
    } finally {
      set({ encounterNavBusy: false });
    }
  },

  // 合同 §3.1.1：旧页代际拒绝与全部持久 intent 门禁未闭合前，不得开放编辑恢复。
  // 显式入口仍返回可识别失败，不退回全局快照，不清理或覆盖当前现场。
  recoverEncounter: async (workflowId) => {
    const admission = await prefetchEncounterRecoveryAdmission();
    return admission ? recoverEncounterTransaction(workflowId, admission) : { status: 'blocked', reason: 'scope_unavailable' };
  },

  saveActiveEncounter: async () => {
    const scope = captureAsyncScope();
    try { return await withIntentNavigationLock(() => isCurrentScope(scope) ? saveCurrentEncounterUnderLock() : false); }
    catch { return false; }
  },

  /**
   * 恢复活跃分析快照（R3-1 §2.3.5 硬约束）：
   * **不发任何网络请求**，尤其不重放命令、不重跑推演。
   */
  restoreActiveEncounter: () => {
    const snap = readActiveEncounter(get().workflowId);
    if (!snap || !snapshotHasContent(snap)) return false;
    // 快照代次只用于播种序列，不作恢复准入判据
    seedNavigationEpoch(snap.navigationEpoch ?? 0);
    set({ ...snapshotToStatePatch(snap), pendingDrafts: readPendingDrafts() });
    return true;
  },

  /**
   * 一键召回（R3-1 §2.4）：把指定草稿回到 Step 3 待终审态。
   * 若当前活跃分析尚未归档，先冻结进草稿索引（禁止隐式丢弃）。
   */
  recallPendingDraft: (workflowId) => recallPendingDraftSafely(workflowId),

  /** 「放弃草稿」：清空活跃快照与对应草稿索引条目，回到纯净态 */
  discardActiveEncounter: () => {
    const s = get();
    const wid = s.workflowId;
    revokeRecoverableEncounter(wid);
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (wid) safeRemoveItem(scopedEncounterKey(wid));
    const remaining = readPendingDraftRecords().filter((d) => d.workflowId !== wid);
    if (remaining.length) safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(remaining));
    else safeRemoveItem(PENDING_DRAFTS_KEY);
    set({
      ...pureStatePatch(),
      pendingDrafts: readPendingDrafts(),
    });
  },

  /**
   * 服务端草稿为 absent 时清除过期的复诊活跃现场（ENG-OP-024）。
   *
   * 复诊快照不能替代服务端会话：会话不存在时继续展示「待确认/核对摘要」会把
   * 复诊摘要冒充首诊主诉，并把 `历史就诊基准` 内部引用当事实。
   * 清除后回到来源首诊的只读查看（由既有记录选择链路加载已归档内容），
   * 不新建会话、不写 L3、不伪造恢复。
   */
  discardStaleFollowUpSurface: () => {
    const s = get();
    if (s.encounterContext.kind !== 'follow_up' || s.phase !== 'awaiting') return false;
    const wid = s.workflowId;
    const sourceWorkflowId = s.encounterContext.sourceWorkflowId;
    const sourceEpisodeId = s.encounterContext.sourceEpisodeId;
    const profileId = s.profileId;
    const profileInput = { ...s.profileInput };
    revokeRecoverableEncounter(wid);
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (wid) safeRemoveItem(scopedEncounterKey(wid));
    const remaining = readPendingDraftRecords().filter((d) => d.workflowId !== wid);
    if (remaining.length) safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(remaining));
    else safeRemoveItem(PENDING_DRAFTS_KEY);
    set({
      ...pureStatePatch(),
      pendingDrafts: readPendingDrafts(),
      draftVerification: null,
    });
    if (profileId && sourceWorkflowId) {
      get().openProfileRecord(profileId, profileInput, {
        workflowId: sourceWorkflowId,
        ...(sourceEpisodeId ? { episodeId: sourceEpisodeId } : {}),
      });
    }
    return true;
  },

  deleteLocalDraft: async (workflowId) => {
    const running = () => {
      const state = get();
      return state.workflowId === workflowId && (state.phase === 'running' || state.encounterNavBusy ||
        state.pendingRun != null || ['preflight', 'retrieval', 'reasoning', 'reasoning_visible', 'reviewing', 'publishing'].includes(state.analysisRun.activeRun?.state ?? ''));
    };
    if (running()) return { ok: false, error: '当前分析正在运行，暂不可删除' };
    try {
      return await withIntentNavigationLock(async () => {
        if (running()) return { ok: false, error: '当前分析正在运行，暂不可删除' };
        if (!await localIntentGateAllows()) return { ok: false, error: '请先完成当前待确认操作' };
        const active = readJson(ACTIVE_ENCOUNTER_KEY);
        const activeMatches = isPlainObject(active) && active.workflowId === workflowId;
        if (!revokeRecoverableEncounter(workflowId)) return { ok: false, error: '暂未删除，请重试' };
        localStorage.removeItem(scopedEncounterKey(workflowId));
        const remaining = readPendingDraftRecords().filter(record => record.workflowId !== workflowId);
        if (remaining.length) localStorage.setItem(PENDING_DRAFTS_KEY, JSON.stringify(remaining));
        else localStorage.removeItem(PENDING_DRAFTS_KEY);
        if (activeMatches) localStorage.removeItem(ACTIVE_ENCOUNTER_KEY);
        if (get().workflowId === workflowId) {
          cancelPendingEncounterWrite();
          set({ ...pureStatePatch(), navigationEpoch: nextNavigationEpoch(), pendingDrafts: readPendingDrafts() });
        } else set({ pendingDrafts: readPendingDrafts() });
        return { ok: true };
      });
    } catch { return { ok: false, error: '暂未删除，请重试' }; }
  },

  listPendingDrafts: () => readPendingDrafts(),

  /**
   * 落索引（R3-1 §2.3.4）：phase 变为 awaiting 时追加或更新一条记录；
   * 已归档（closed）或显式放弃时由 dropPendingDraft 移除。
   */
  upsertPendingDraft: (entry) => {
    const s = get();
    if (profileIsDeleted(entry?.profileId ?? s.profileId)) return;
    const snap = snapshotFromState(s);
    const summary: PendingDraftSummary = {
      workflowId: entry?.workflowId ?? s.workflowId,
      profileId: entry?.profileId ?? s.profileId,
      episodeId: entry?.episodeId ?? s.episodeId,
      patientName: entry?.patientName ?? (s.profileInput.name || '未命名'),
      chiefComplaint: entry?.chiefComplaint ?? s.chiefComplaint,
      anchorLabel: entry?.anchorLabel ?? (s.anchor?.plainLabel ?? ''),
      prescriptionName: entry?.prescriptionName ?? (s.result?.inference?.prescription_name ?? ''),
      suggestedDoses: entry?.suggestedDoses ?? (s.result?.inference?.suggested_doses ?? null),
      // 复诊待确认草稿属于第四步；摘要步次必须与实际现场一致（ENG-OP-011），
      // 不能一律回退成第三步。
      step: entry?.step ?? snap.step,
      updatedAt: entry?.updatedAt ?? Date.now(),
    };
    const others = readPendingDraftRecords().filter((d) => d.workflowId !== summary.workflowId);
    const next: PendingDraftRecord[] = [
      { ...summary, snapshot: { ...snap, workflowId: summary.workflowId } },
      ...others,
    ].slice(0, PENDING_DRAFT_LIMIT);
    safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(next));
    set({ pendingDrafts: readPendingDrafts() });
  },

  dropPendingDraft: (workflowId) => {
    const next = readPendingDraftRecords().filter((d) => d.workflowId !== workflowId);
    if (next.length) safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(next));
    else safeRemoveItem(PENDING_DRAFTS_KEY);
    set({ pendingDrafts: readPendingDrafts() });
  },

  // ---------------- 2026-09-21 SPEC：后端草稿与调整 ----------------

  setBackendDraft: (backendDraft) => set({ backendDraft }),

  // P3 待核验落点：只写内存态，不落盘、不进快照；pureStatePatch 会重置为 null
  setDraftVerification: (draftVerification) => set({ draftVerification }),
  bumpEncounterEpoch: () => set((st) => ({ encounterEpoch: st.encounterEpoch + 1 })),
  setDraftOp: (draftOp) => set({ draftOp }),
  setDraftNotice: (draftNotice) => set({ draftNotice }),
  applyBackendDraft: (draft) => {
    const current = get();
    if (current.phase === 'closed' || current.episodeRounds.some(round => round.workflow_id === draft.workflow_id && round.sealed)) return;
    const isFollowUp = draft.encounter_type === 'follow_up';
    const sameScope =
      draft.workflow_id === current.workflowId &&
      draft.profile_id === current.profileId &&
      draft.episode_id === current.episodeId;
    if (sameScope && draft.round_index != null && current.roundIndex != null && draft.round_index !== current.roundIndex) {
      set({ draftVerification: { code: 'draft_scope_mismatch', draftId: draft.draft_id ?? null, at: Date.now() } });
      return;
    }
    // 复诊草稿归属于本次复诊的新 workflow，但仍作用于同一档案与同一病程来源；
    // 首诊草稿仍必须 workflow 完全一致，不能借复诊放宽跨现场覆盖。
    const followUpSameSource =
      isFollowUp &&
      !!current.profileId && draft.profile_id === current.profileId &&
      !!current.episodeId && draft.episode_id === current.episodeId;
    if (!sameScope && !followUpSameSource) {
      set({ draftVerification: { code: 'draft_scope_mismatch', draftId: draft.draft_id ?? null, at: Date.now() } });
      return;
    }
    let projected: ActiveEncounterSnapshot;
    try {
      const context = current.encounterContext;
      const sameFollowUpSession = context.kind === 'follow_up'
        && context.workflowId === draft.workflow_id;
      const currentSessionId = sameFollowUpSession
        ? context.feedbackSessionId ?? null : null;
      projected = backendDraftToSnapshot(draft, current.profileInput, current.workflowId, currentSessionId, current.chiefComplaint);
    }
    catch {
      set({ draftVerification: { code: 'draft_shape_invalid', draftId: draft.draft_id ?? null, at: Date.now() } });
      return;
    }
    const hasLocal = current.result !== null && current.generationId === (draft.generation_id ?? null);
    const awaitingState =
      draft.awaiting_state || 'AWAITING_OPERATOR_CONFIRMATION';
    // 后端草稿用于校准版本与持久化元数据，但旧草稿可能缺少后来新增的三色审核字段。
    // 对账必须字段级合并，不能用不完整后端 review 整体覆盖已从本地快照恢复的完整 review。
    const localReview = hasLocal ? get().review ?? get().result?.review ?? null : null;
    const backendReview = (draft.review ?? null) as Review | null;
    // 后端旧草稿可能把新增字段序列化为 null 或空字符串；这类值不是
    // 对本地完整审核产物的有效更新，必须忽略，否则会再次把意见清空。
    const mergedReview = backendReview || localReview
      ? ({
          ...(localReview ?? {}),
          ...Object.fromEntries(
            Object.entries(backendReview ?? {}).filter(([, value]) => {
              if (value === null || value === undefined) return false;
              if (typeof value === 'string' && value.trim() === '') return false;
              return true;
            }),
          ),
        } as Review)
      : null;
    const decision =
      asDecision(draft.decision) ??
      asDecision(mergedReview?.decision);
    const localInference = hasLocal ? get().result?.inference : undefined;
    const backendInference = draft.inference as FinalPack['inference'] | undefined;
    // 锚点同理：后端草稿的 anchor 可能缺 plainLabel（展示层据此截断微标识），
    // 缺字段的锚点不得覆盖本地完整锚点，否则刷新后会整树渲染崩溃。
    const localAnchor = get().anchor;
    const backendAnchor = (draft.anchor ?? null) as DiseaseAnchor | null;
    const mergedAnchor =
      backendAnchor && typeof backendAnchor.plainLabel === 'string' && backendAnchor.plainLabel
        ? { ...(localAnchor ?? {}), ...backendAnchor } as DiseaseAnchor
        : localAnchor;
    const pack: FinalPack = {
      inference: (backendInference && Object.keys(backendInference).length > 0
        ? backendInference
        : localInference) as FinalPack['inference'],
      review: mergedReview as Review,
      cpm_status: draft.cpm_status,
      cpm_alternatives: draft.cpm_alternatives,
      fact_source: 'ledger',
      awaiting_state: awaitingState,
      context_envelope: (draft.context_envelope ?? get().result?.context_envelope ?? {}) as Record<string, unknown>,
      ...(draft.analysis_input ? { analysis_input: draft.analysis_input } : {}),
    };
    // 草稿携带的档案本人快照、主诉与病症锚点一并恢复，使第四阶段呈现完整（SPEC §4.2）
    set((s) => ({
      workflowId: isFollowUp ? draft.workflow_id : s.workflowId,
      roundIndex: projected.roundIndex ?? (sameScope ? s.roundIndex : null),
      encounterContext: isFollowUp ? projected.encounterContext ?? s.encounterContext : s.encounterContext,
      step: isFollowUp ? 4 : (hasLocal ? s.step : projected.step),
      maxReachedStep: Math.max(s.maxReachedStep, isFollowUp ? 4 : (hasLocal ? s.step : projected.step)),
      confirmedFacts: hasLocal ? { ...projected.confirmedFacts, ...s.confirmedFacts } : projected.confirmedFacts,
      candidateFacts: hasLocal ? s.candidateFacts : projected.candidateFacts,
      workSurfaceStatus: 'stale',
      result: pack,
      lowAckChecked: false, riskAckChecked: false,
      analysisInvalidated: false,
      review: mergedReview,
      decision,
      phase: 'awaiting',
      awaitingState,
      confirmMeta: { state: awaitingState, version: draft.state_version },
      generationId: draft.generation_id ?? null,
      rightPanelTab: 'prescription',
      recommendationGeneratedAt: draft.recommendation_generated_at ??
        (sameScope && draft.generation_id && hasLocal ? s.recommendationGeneratedAt : null),
      isRestoredDraft: true,
      chiefComplaint: resolveDraftChiefComplaint(draft, s.chiefComplaint),
      anchor: mergedAnchor,
      profileInput: projected.profileInput,
      backendDraft: {
        draftId: draft.draft_id,
        stateVersion: draft.state_version,
        savedAt: draft.saved_at,
        generationId: draft.generation_id ?? null,
      },
      consultMessages: (draft.consult_context?.messages ?? []).map((m) => ({
        messageId: m.message_id,
        role: m.role,
        text: m.text,
        references: m.references ?? [],
        conditionAcknowledged: (m as Record<string, unknown>).condition_acknowledged as string | undefined,
        dosageFormOptions: (m as Record<string, unknown>).dosage_form_options as any,
        createdAt: m.created_at ?? Date.now(),
      })),
      consultState: 'idle',
      adjustState: 'idle',
      adjustDiff: null,
      // 草稿携带的待确认候选事实一并恢复（§6.3）：确认前不入信封
      factCandidates: (draft.candidate_facts ?? []).map((c) => ({
        fact_key: c.fact_key,
        fact_val: c.fact_val,
        basis: c.basis,
        status: c.status ?? 'candidate',
      })),
      viewRoundIndex: null,
      viewRoundStep: null,
      viewedRoundData: null,
      roundViewStatus: 'idle',
      roundViewError: null,
      agents: { intake: 'done', reasoning: 'done', review: 'done' },
      error: null,
      encounterEpoch: s.encounterEpoch + 1,
    }));
    // Replace stale local copies, retaining the active pointer for refresh restore.
    const saved = get().strictSaveActiveEncounter(snapshotFromState(get()));
    if (saved.ok) {
      const remaining = readPendingDraftRecords().filter(record => record.workflowId !== draft.workflow_id);
      if (remaining.length) safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(remaining));
      else safeRemoveItem(PENDING_DRAFTS_KEY);
    }
    set({ pendingDrafts: readPendingDrafts(), ...(saved.ok ? {} : { intakeDraftStatus: 'failed' as const }) });
  },

  applyDiscardSuccess: () => {
    const s = get();
    const wid = s.workflowId;
    revokeRecoverableEncounter(wid);
    // 浏览器本地快照中的旧结果一并清除：防刷新后又回到待确认态（§7.4）
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (wid) safeRemoveItem(scopedEncounterKey(wid));
    const remaining = readPendingDraftRecords().filter(
      (d) =>
        d.workflowId !== wid &&
        !(d.profileId && s.profileId && d.profileId === s.profileId &&
          d.episodeId && s.episodeId && d.episodeId === s.episodeId),
    );
    if (remaining.length) safeSetItem(PENDING_DRAFTS_KEY, JSON.stringify(remaining));
    else safeRemoveItem(PENDING_DRAFTS_KEY);
    set({
      step: 1,
      candidateFacts: [],
      result: null,
      recommendationGeneratedAt: null,
      isRestoredDraft: false,
      review: null,
      decision: null,
      phase: 'idle',
      awaitingState: null,
      confirmMeta: null,
      thinking: [],
      agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
      generationId: null,
      assemblyToken: null,
      assemblyRequestHash: null,
      assemblyInputRevision: null,
      assemblyState: 'idle',
      assemblyError: null,
      assemblyPath: null,
      currentClinicalContext: null,
      anchorRelation: null,
      assemblyArchetypes: [],
      assemblyQuestions: [],
      workSurfaceStatus: 'stale',
      rightPanelTab: 'prescription',
      consultMessages: [],
      consultState: 'idle',
      backendDraft: null,
      draftOp: 'idle',
      draftNotice: null,
  intakeDraftStatus: null,
      adjustState: 'idle',
      adjustDiff: null,
      factCandidates: [],
      error: null,
      hardStop: null,
      clarify: null,
      lowAckChecked: false,
      pendingDrafts: readPendingDrafts(),
      encounterEpoch: s.encounterEpoch + 1,
      // 弃用回临时分析态：输入版本递增，旧核对冻结作废
      inputRevision: s.inputRevision + 1,
      frozenRevision: null,
    });
  },

})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
