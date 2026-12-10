import { isDemoIsolated } from '../../lib/demoIsolation';
type AnalysisHandoffEvidence = import('../../lib/feedbackLocal').AnalysisHandoffEvidence;
type AppliedAnalysisCandidate = import('../../lib/feedbackLocal').AppliedAnalysisCandidate;
import { profileIsDeleted, readProfileDeletion } from '../../lib/profileDeletionLocal';
import { canonicalJson, getPrincipal, instanceId, sampleRequest } from '../../api/feedback';
import { IntentNavigationLockError, withIntentNavigationLock } from '../../lib/intentNavigationLock';
import { genWorkflowId } from '../../lib/id';
import type { ActiveEncounterSnapshot, EncounterContext, EncounterTarget, PatientProfileInput, PendingDraftRecord, PendingDraftSummary, ProfileEncounterRecord, RecordSelection, SwitchResult } from '../../features/workbench/types';
import { RECORD_VIEW_KEY, safeRemoveItem } from '../persistence/preferences';
import type { EncounterRecoveryAdmission, EncounterRecoveryCapabilityTransport, RecoverableEntry, SaveFailure, WorkbenchSnapshotSource, WorkbenchState } from '../types';
import { ACTIVE_ENCOUNTER_KEY, ACTIVE_ENCOUNTER_WRITE_INTERVAL_MS, PENDING_DRAFTS_KEY, PENDING_DRAFT_LIMIT, readExactScopedEncounter, readPendingDraftRecords, readPendingDrafts, scopedEncounterKey } from '../persistence/encounterStorage';
import { RECOVERABLE_CLOSED_PREFIX, RECOVERABLE_INDEX_KEY, inspectRecoverableEncounter, readRecoverableIndex, refreshRegisteredEncounter, registeredSnapshotIsValid, revokeRecoverableEncounter, scopedDigest, snapshotSignature } from '../persistence/recoveryRegistry';
import { defaultProfileInput, hasPersistedChange, migrateSnapshot, snapshotFromState, snapshotHasContent, snapshotToStatePatch, summaryOf } from '../projections/snapshots';
import { isPlaceholderProfileIdentity } from '../projections/intake';
import { getWorkbenchStore } from './storeRef';
import { nextNavigationEpoch, seedNavigationEpoch, captureAsyncScope, isCurrentScope } from './asyncScope';

export async function localIntentGateAllows(profileIds?: (string | null)[], handoff?: AnalysisHandoffEvidence): Promise<boolean> {
  const { inspectLocalOperationIntents } = await import('../../lib/feedbackLocal');
  return (await inspectLocalOperationIntents({ profileIds, allowAnalysisHandoff: handoff })).status === 'clear';
}
/** 新入口的本地破坏操作包装；不把仍直接调用同步 API 的旧入口宣称为已隔离。 */
export async function closeEncounterSafely(kind: 'archive' | 'discard' | 'drop', workflowId?: string, withRisk = false): Promise<boolean> {
  const current = getWorkbenchStore().getState();
  if (current.encounterNavBusy || current.phase === 'running') return false;
  const scope = captureAsyncScope();
  try {
    return await withIntentNavigationLock(async () => {
      const target = workflowId ? readExactScopedEncounter(workflowId) : null;
      const signature = snapshotSignature(snapshotFromState(getWorkbenchStore().getState()));
      if (!await localIntentGateAllows([current.profileId, target?.status === 'ok' ? target.snapshot.profileId : current.profileId]) ||
          !isCurrentScope(scope) || snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== signature) return false;
      const state = getWorkbenchStore().getState();
      const wid = workflowId ?? state.workflowId;
      if (!revokeRecoverableEncounter(wid)) return false;
      if (kind === 'archive') return state.finishArchive(withRisk);
      else if (kind === 'discard') state.discardActiveEncounter();
      else {
        state.dropPendingDraft(wid);
        if (wid !== state.workflowId) safeRemoveItem(scopedEncounterKey(wid));
      }
      return true;
    });
  } catch {
    return false;
  }
}
const recoveryCapabilityTransport: EncounterRecoveryCapabilityTransport = {
  principal: () => getPrincipal(),
  instance: () => instanceId(),
  capability: () => sampleRequest('/system/feedback-write-capability', undefined, 'GET', true),
  inspect: async (principal, instance) => {
    const { inspectEncounterRecoveryIntents } = await import('../../lib/feedbackLocal');
    return inspectEncounterRecoveryIntents(principal, instance);
  },
};
/** 认证及实例网络读取全部发生于共享锁外；返回值绑定本次现场，不跨导航复用。 */
export async function prefetchEncounterRecoveryAdmission(
  transport: EncounterRecoveryCapabilityTransport = recoveryCapabilityTransport,
): Promise<EncounterRecoveryAdmission | null> {
  const scope = captureAsyncScope();
  const epoch = getWorkbenchStore().getState().navigationEpoch;
  try {
    const principal = await transport.principal();
    const response = await transport.capability();
    const instance = await transport.instance();
    const capability = (response as { feedback_write_capability?: Record<string, unknown> })?.feedback_write_capability;
    if (!isCurrentScope(scope) || getWorkbenchStore().getState().navigationEpoch !== epoch ||
        !capability || capability.schema_version !== 'feedback_write_capability.v1' || capability.protocol !== 2 ||
        capability.enforced !== true || capability.principal_id !== principal.principal_id ||
        capability.server_instance_id !== instance || !instance || !principal.principal_id) return null;
    return { verify: async () => {
      if (!isCurrentScope(scope) || getWorkbenchStore().getState().navigationEpoch !== epoch) return false;
      const result = await transport.inspect(principal.principal_id, instance);
      return result.status === 'clear' && isCurrentScope(scope) && getWorkbenchStore().getState().navigationEpoch === epoch;
    } };
  } catch {
    return null;
  }
}
/** 可注入准入的完整恢复事务；生产入口不注入未经证明的允许结果。 */
export async function recoverEncounterTransaction(
  workflowId: string,
  admission: EncounterRecoveryAdmission = { verify: () => false },
): Promise<SwitchResult> {
  const initial = getWorkbenchStore().getState();
  if (initial.encounterNavBusy || initial.phase === 'running') return { status: 'blocked', reason: 'busy' };
  const scope = captureAsyncScope();
  const target = readExactScopedEncounter(workflowId);
  if (target.status !== 'ok') return { status: 'blocked', reason: 'scope_unavailable' };
  const sameSource = (snap: ActiveEncounterSnapshot) => {
    const source = initial.encounterContext.kind === 'follow_up' ? initial.encounterContext.sourceEpisodeId : null;
    return snap.profileId === initial.profileId &&
      (snap.encounterContext?.kind === 'follow_up' ? snap.encounterContext.sourceEpisodeId : null) === source;
  };
  const contentSignature = (state: WorkbenchSnapshotSource) => JSON.stringify(snapshotFromState(state), (key, value) => key === 'savedAt' ? undefined : value);
  const initialSignature = contentSignature(initial);
  const unchanged = () => isCurrentScope(scope) && getWorkbenchStore().getState().navigationEpoch === initial.navigationEpoch &&
    contentSignature(getWorkbenchStore().getState()) === initialSignature;
  getWorkbenchStore().setState({ encounterNavBusy: true });
  try {
    return await withIntentNavigationLock(async (): Promise<SwitchResult> => {
      const inspected = await inspectRecoverableEncounter(workflowId);
      if (!unchanged()) return { status: 'blocked', reason: 'busy' };
      if (initial.pendingOperation || inspected.status !== 'ok' || !sameSource(inspected.snapshot) || inspected.snapshot.pendingOperation ||
          !await admission.verify(getWorkbenchStore().getState(), inspected.snapshot)) return { status: 'blocked', reason: 'scope_unavailable' };
      if (!unchanged()) return { status: 'blocked', reason: 'busy' };
      const current = getWorkbenchStore().getState();
      const snapshot = snapshotFromState(current);
      if (snapshotHasContent(snapshot)) {
        // P1 保留严格保存分流：awaiting 结果先保存待决断架，其余保存全局+scoped 双键。
        if (current.phase === 'awaiting' && current.result) {
          const summary = summaryOf(snapshot, current);
          const records = [{ ...summary, snapshot }, ...readPendingDraftRecords().filter(e => e.workflowId !== current.workflowId)].slice(0, PENDING_DRAFT_LIMIT);
          if (!current.strictSavePendingDrafts(records).ok) return { status: 'blocked', reason: 'save_failed' };
        } else {
          if (!await registeredSnapshotIsValid(snapshot.workflowId) || !unchanged() ||
              !current.strictSaveActiveEncounter(snapshot).ok) return { status: 'blocked', reason: 'save_failed' };
        }
        if (current.phase !== 'awaiting' && current.workflowId !== workflowId) {
          const savedCurrent = readExactScopedEncounter(current.workflowId);
          if (savedCurrent.status !== 'ok') return { status: 'blocked', reason: 'save_failed' };
          const digest = await scopedDigest(savedCurrent.raw);
          if (!unchanged() || localStorage.getItem(scopedEncounterKey(current.workflowId)) !== savedCurrent.raw ||
              localStorage.getItem(RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(current.workflowId)) !== null) return { status: 'blocked', reason: 'save_failed' };
          const index = readRecoverableIndex();
          const entry: RecoverableEntry = { workflowId: snapshot.workflowId, profileId: snapshot.profileId, episodeId: snapshot.episodeId,
            sourceEpisodeId: snapshot.encounterContext?.kind === 'follow_up' ? snapshot.encounterContext.sourceEpisodeId : null,
            navigationEpoch: snapshot.navigationEpoch ?? 0, scopedDigest: digest };
          const raw = JSON.stringify({ version: 1, entries: [...index.entries.filter(e => e.workflowId !== snapshot.workflowId), entry] });
          localStorage.setItem(RECOVERABLE_INDEX_KEY, raw);
          if (localStorage.getItem(RECOVERABLE_INDEX_KEY) !== raw) return { status: 'blocked', reason: 'save_failed' };
        }
      }
      const checked = await inspectRecoverableEncounter(workflowId);
      if (!unchanged()) return { status: 'blocked', reason: 'busy' };
      const exact = readExactScopedEncounter(workflowId);
      if (checked.status !== 'ok' || exact.status !== 'ok' || exact.raw !== target.raw || !sameSource(checked.snapshot) ||
          checked.snapshot.pendingOperation || !await admission.verify(getWorkbenchStore().getState(), checked.snapshot)) {
        return { status: 'blocked', reason: 'scope_unavailable' };
      }
      if (!unchanged() || readExactScopedEncounter(workflowId).status !== 'ok' ||
          localStorage.getItem(scopedEncounterKey(workflowId)) !== target.raw ||
          localStorage.getItem(RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(workflowId)) !== null) return { status: 'blocked', reason: 'scope_unavailable' };
      seedNavigationEpoch(Math.max(initial.navigationEpoch, checked.snapshot.navigationEpoch ?? 0));
      getWorkbenchStore().setState({ ...pureStatePatch(), ...snapshotToStatePatch(checked.snapshot),
        navigationEpoch: nextNavigationEpoch(), encounterNavBusy: false, encounterNavError: null, lastNavTarget: null,
        pendingDrafts: readPendingDrafts() });
      return { status: 'opened', reason: 'none', workflowId };
    });
  } catch (error) {
    return { status: 'blocked', reason: error instanceof IntentNavigationLockError ? 'busy' : 'scope_unavailable' };
  } finally {
    getWorkbenchStore().setState({ encounterNavBusy: false });
  }
}
let writeTimer: ReturnType<typeof setTimeout> | null = null;

export function cancelPendingEncounterWrite(): void {
  if (writeTimer !== null) { clearTimeout(writeTimer); writeTimer = null; }
}

/** Caller owns the navigation lock. Every owning save keeps an existing registration aligned. */
export async function saveCurrentEncounterUnderLock(): Promise<boolean> {
  const current = getWorkbenchStore().getState();
  const snap = snapshotFromState(current);
  if (profileIsDeleted(snap.profileId)) return false;
  if (!snapshotHasContent(snap)) return true;
  if (!await registeredSnapshotIsValid(snap.workflowId) ||
      snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== snapshotSignature(snap)) return false;
  if (!current.strictSaveActiveEncounter(snap).ok) return false;
  if (snap.phase === 'awaiting') {
    const records = readPendingDraftRecords();
    const index = records.findIndex(record => record.workflowId === snap.workflowId);
    if (index >= 0) {
      records[index] = { ...summaryOf(snap, current), snapshot: snap };
      if (!current.strictSavePendingDrafts(records).ok) return false;
    }
  }
  return refreshRegisteredEncounter(snap.workflowId);
}
/**
 * 节流写盘：白名单字段变更后合并写入，避免每次按键都写 localStorage。
 * 恢复过程（restoreActiveEncounter）本身不写盘也不发请求。
 */
export function scheduleEncounterWrite(state: WorkbenchState, prev: WorkbenchState): void {
  if (isDemoIsolated() || !hasPersistedChange(state, prev)) return;
  if (writeTimer !== null) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    if (isDemoIsolated()) return;
    const current = getWorkbenchStore().getState();
    const snapshot = snapshotFromState(current);
    const report = (saved: boolean) => {
      const latest = getWorkbenchStore().getState();
      if (current.navigationEpoch === latest.navigationEpoch && snapshotHasContent(snapshot)
          && snapshotSignature(snapshotFromState(latest)) === snapshotSignature(snapshot)) {
        getWorkbenchStore().setState({ intakeDraftStatus: saved ? 'saved' : 'failed' });
      }
    };
    void withIntentNavigationLock(saveCurrentEncounterUnderLock).then(report, () => report(false));
  }, ACTIVE_ENCOUNTER_WRITE_INTERVAL_MS);
}

/**
 * 把已核验的档案快照直接安装到当前工作台。
 *
 * 记录选择只改变当前工作面，不走 requestEncounter，也不创建新 workflow、
 * 不水合后端会话。selectionId 与三段作用域在安装前再次核对，避免 A→B→A
 * 的迟到读取结果覆盖当前对象；失败时保留原现场并返回 false。
 */
export function applyRecordSelectionSnapshot(
  snapshot: ActiveEncounterSnapshot,
  selection: RecordSelection,
  closed = false,
): boolean {
  const current = getWorkbenchStore().getState();
  const active = current.recordSelection;
  const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  const validSelection = Number.isInteger(selection.selectionId) && selection.selectionId > 0 &&
    validId(selection.profileId) && ['current', 'history'].includes(selection.tab) &&
    (selection.workflowId === undefined || validId(selection.workflowId)) &&
    (selection.episodeId === undefined || validId(selection.episodeId));
  const validSnapshot = validId(snapshot.workflowId) &&
    (snapshot.episodeId === null || validId(snapshot.episodeId));
  if (!validSelection || !validSnapshot || !active ||
      active.selectionId !== selection.selectionId || active.profileId !== selection.profileId) return false;
  if (snapshot.profileId !== selection.profileId ||
      (selection.workflowId !== undefined && snapshot.workflowId !== selection.workflowId) ||
      (selection.episodeId !== undefined && snapshot.episodeId !== selection.episodeId)) return false;
  const nextSnapshot: ActiveEncounterSnapshot = closed ? { ...snapshot, phase: 'closed' } : snapshot;
  const nextEpoch = current.navigationEpoch + 1;
  getWorkbenchStore().setState({
    ...pureStatePatch(nextSnapshot.workflowId),
    ...snapshotToStatePatch(nextSnapshot),
    recordSelection: selection,
    recordSelectionNotice: null,
    navigationEpoch: nextEpoch,
    // 记录选择只读取并投影原现场，不触发兼容 GET 的水合/显式恢复链。
    draftRestoreRequested: false,
  });
  return true;
}
/** 「就绪待录入」纯净态补丁：不预设档案本人、不预设病程 */
export function pureStatePatch(originalWorkflowId?: string): Partial<WorkbenchSnapshotSource> {
  const newWid = originalWorkflowId ?? genWorkflowId();
  const s = getWorkbenchStore().getState();
  return {
    recommendationGeneratedAt: null,
    isRestoredDraft: false,
    roundIndex: 0, episodeRounds: [], viewRoundIndex: null, viewRoundStep: null, viewedRoundData: null, roundViewStatus: 'idle', roundViewError: null,
    invocationId: null, pendingFollowUpCommands: {}, followUpEditState: { busy: false, error: null, coherenceWarning: null }, reviewRetryContext: null, confirmUncertain: false,
    recordSelection: null,
    recordSelectionNotice: null,
    workflowId: newWid,
    profileId: null,
    episodeId: null,
    step: 1,
    viewStep: null,
    maxReachedStep: 1,
    railCollapsed: !s.panelPreferences.intake.leftOpen,
    artifactCollapsed: !s.panelPreferences.intake.rightOpen,
    profileInput: { ...defaultProfileInput },
    quickSensations: null,
    temporalOverride: null,
    safetyScreen: {},
    timeProcess: null,
    anchor: null,
    chiefComplaint: '',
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
    temporaryDrafts: [],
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
    phase: 'idle',
    result: null,
    analysisInvalidated: false,
    review: null,
    decision: null,
    thinking: [],
    agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
    awaitingState: null,
    connection: 'idle',
    error: null,
    clarify: null,
    hardStop: null,
    confirmMeta: null,
    lowAckChecked: false,
    archivedWithRisk: false,
    draft: { chief: '', extra: '', facts: {}, severity: 6, duration: 3 },
    entryChips: [],
    rightPanelTab: 'prescription',
    consultMessages: [],
    consultState: 'idle',
    backendDraft: null,
    encounterEpoch: 0,
    pendingOperation: null,
    profileDeletionPending: false,
    profileDeletionNotice: null,
    draftOp: 'idle',
    draftVerification: null,
    draftRestoreRequested: false,
    draftNotice: null,
  intakeDraftStatus: null,
    adjustState: 'idle',
    adjustDiff: null,
    encounterContext: { kind: 'first_visit', workflowId: newWid },
    encounterNavBusy: false,
    factCandidates: [],
    // 纯净态输入版本复位
    inputRevision: 1,
    frozenRevision: null,
  };
}
/** Caller holds the shared lock; protect both registered and pending target snapshots. */
export function inspectPreservedAnalysisCandidate(candidate: AppliedAnalysisCandidate, sourceEpisodeId: string | null,
  registered: { status: string; snapshot?: ActiveEncounterSnapshot }): { status: 'clear' | 'unknown'; snapshot?: ActiveEncounterSnapshot } {
  try {
    if (['closed', 'corrupt', 'unavailable'].includes(registered.status)) return { status: 'unknown' };
    const exact = readExactScopedEncounter(candidate.workflow_id);
    if (['corrupt', 'unavailable'].includes(exact.status)) return { status: 'unknown' };
    const snapshots: ActiveEncounterSnapshot[] = registered.snapshot ? [registered.snapshot] : [];
    if (exact.status === 'ok') snapshots.push(exact.snapshot);
    const raw = localStorage.getItem(PENDING_DRAFTS_KEY);
    let backed = registered.status === 'ok';
    if (raw !== null) {
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows)) return { status: 'unknown' };
      for (const row of rows) {
        const snapshot = migrateSnapshot(row?.snapshot);
        if (!snapshot || row.workflowId !== snapshot.workflowId || row.profileId !== snapshot.profileId || row.episodeId !== snapshot.episodeId) return { status: 'unknown' };
        if (row.workflowId === candidate.workflow_id) { snapshots.push(snapshot); backed = true; }
      }
    }
    const current = getWorkbenchStore().getState();
    const core = canonicalJson({ inference: candidate.inference, review: candidate.review });
    const alreadyDisplayed = current.workflowId === candidate.workflow_id && current.profileId === candidate.profile_id && current.episodeId === candidate.episode_id &&
      current.generationId === candidate.generation_id && current.result && canonicalJson({ inference: current.result.inference ?? null, review: current.result.review ?? null }) === core;
    const allowedVersion = alreadyDisplayed ? Math.max(candidate.state_version, current.confirmMeta?.version ?? 0) : candidate.state_version;
    for (const snapshot of snapshots) {
      const context = snapshot.encounterContext;
      const result = snapshot.result as Record<string, unknown> | null;
      if (snapshot.profileId !== candidate.profile_id || snapshot.episodeId !== candidate.episode_id || snapshot.generationId !== candidate.generation_id ||
          context?.kind !== 'follow_up' || context.sourceEpisodeId !== sourceEpisodeId || context.profileId !== candidate.profile_id || context.workflowId !== candidate.workflow_id ||
          snapshot.pendingOperation || !result || typeof result !== 'object' || Array.isArray(result) || !snapshot.confirmMeta || snapshot.confirmMeta.version > allowedVersion ||
          canonicalJson({ inference: result.inference ?? null, review: result.review ?? null }) !== core) return { status: 'unknown' };
    }
    if (snapshots.length && !backed && !alreadyDisplayed) return { status: 'unknown' };
    if (snapshots.some(snapshot => snapshotSignature(snapshot) !== snapshotSignature(snapshots[0]))) return { status: 'unknown' };
    return { status: 'clear', ...(snapshots.length ? { snapshot: snapshots[0] } : {}) };
  } catch { return { status: 'unknown' }; }
}
/** Original analysis display is a proven handoff, never a new analysis command. */
export async function openFeedbackAnalysis(evidence: AnalysisHandoffEvidence, profileInput: Partial<PatientProfileInput>): Promise<SwitchResult> {
  const original = structuredClone(evidence), input = structuredClone(profileInput);
  const before = getWorkbenchStore().getState();
  const signature = snapshotSignature(snapshotFromState(before));
  try {
    return await withIntentNavigationLock(() => {
      const current = getWorkbenchStore().getState();
      if (current.navigationEpoch !== before.navigationEpoch || snapshotSignature(snapshotFromState(current)) !== signature) return { status: 'blocked', reason: 'busy' };
      return requestEncounterUnderLock({ kind: 'follow_up', profileId: original.record.session.profile_id!,
        sourceEpisodeId: original.record.session.source_episode_id, profileInput: input }, original);
    });
  } catch { return { status: 'blocked', reason: 'busy' }; }
}
export async function requestEncounterUnderLock(target: EncounterTarget, handoff?: AnalysisHandoffEvidence): Promise<SwitchResult> {
  const s = getWorkbenchStore().getState();
    // 1/2. 单飞互斥与在途长任务
    if (s.encounterNavBusy || s.phase === 'running') {
      // §3.1：busy 分支零副作用，不得覆盖此前真实的 save_failed 错误与重试目标
      return { status: 'blocked', reason: 'busy' };
    }
    // 3. P5 准入：`start_follow_up` 与旧 `follow_up` 归一为同一内部意图，
    //    不再前置阻断；两者均继续走第 4–6 步的严格保存、navigationEpoch 递增
    //    与单次提交。resume_draft 已由 P3 合同准入，不参与 unchanged 判定。

    // 4. unchanged 判定（字段级规则，new_encounter 跳过）
    const targetProfileId = 'profileId' in target ? target.profileId : null;
    if (profileIsDeleted(targetProfileId)) return { status: 'blocked', reason: 'scope_unavailable' };
    if (handoff && (target.kind !== 'follow_up' || target.profileId !== handoff.record.session.profile_id ||
        target.sourceEpisodeId !== handoff.record.session.source_episode_id || (s.profileId && s.profileId !== target.profileId))) return { status: 'blocked', reason: 'scope_unavailable' };
    if (handoff && s.workflowId === handoff.record.session.workflow_id && (
        (s.generationId && s.generationId !== handoff.response.body.data?.generation_id) ||
        (s.result && canonicalJson({ inference: s.result.inference ?? null, review: s.result.review ?? null }) !== canonicalJson({ inference: handoff.response.body.data?.inference ?? null, review: handoff.response.body.data?.review ?? null }))
    )) return { status: 'blocked', reason: 'busy' };
    const signature = snapshotSignature(snapshotFromState(s));
    let preservedTarget: ActiveEncounterSnapshot | undefined;
    let admitted: boolean;
    if (handoff) {
      const { inspectLocalOperationIntents } = await import('../../lib/feedbackLocal');
      const gate = await inspectLocalOperationIntents({ profileIds: [s.profileId, targetProfileId], allowAnalysisHandoff: handoff });
      admitted = gate.status === 'clear'; preservedTarget = gate.handoff_snapshot;
    } else {
      const { inspectLocalOperationIntents } = await import('../../lib/feedbackLocal');
      const gate = await inspectLocalOperationIntents({ profileIds: [s.profileId, targetProfileId] });
      admitted = gate.status === 'clear';
      if (!admitted && getWorkbenchStore().getState().navigationEpoch === s.navigationEpoch &&
          snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) === signature) {
        getWorkbenchStore().setState({ encounterNavError: { reason: 'pending_operation', since: Date.now(), targetKind: target.kind,
          detail: gate.status === 'pending' ? '上次操作结果待核验。可以选择档案查看已有内容；请返回原现场按原命令核验后再继续分析。'
            : '本机操作记录暂不可核验。已有内容仍可查看，尚未改动当前分析或创建新命令。' }, lastNavTarget: target });
      }
    }
    if (!admitted || getWorkbenchStore().getState().navigationEpoch !== s.navigationEpoch ||
        snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== signature) return { status: 'blocked', reason: 'busy' };
    if (handoff && s.workflowId === handoff.record.session.workflow_id && s.result && s.profileId === handoff.record.session.profile_id && s.episodeId === handoff.record.session.target_episode_id &&
        s.encounterContext.kind === 'follow_up' && s.encounterContext.sourceEpisodeId === handoff.record.session.source_episode_id && s.confirmMeta &&
        s.confirmMeta.version >= Number(handoff.response.body.current_version)) return { status: 'unchanged', reason: 'none', workflowId: s.workflowId };
    const unchanged =
      target.kind === 'new_encounter' ? false
        : target.kind === 'resume_draft' || target.kind === 'follow_up' || target.kind === 'start_follow_up' ? false
        : target.kind === 'select_profile'
          ? s.profileId === target.profileId && s.encounterContext.kind !== 'follow_up'
          : target.kind === 'first_visit' && s.encounterContext.kind === 'first_visit' && (
            target.profileId
              ? target.profileId === s.profileId
              : !s.profileId && !snapshotHasContent(snapshotFromState(s))
          );
    if (unchanged) return { status: 'unchanged', reason: 'none' };

    getWorkbenchStore().setState({ encounterNavBusy: true });
    try {
      // 5. 从「保存前」现场构造快照并严格保存
      const snap = snapshotFromState(s);
      if (snapshotHasContent(snap)) {
        let failureReason: SaveFailure['reason'] | null = null;
        let failureDetail: string | undefined;
        if (s.phase === 'awaiting' && s.result) {
          const summary: PendingDraftSummary = {
            workflowId: s.workflowId,
            profileId: s.profileId,
            episodeId: s.episodeId,
            patientName: s.profileInput.name || '未命名',
            chiefComplaint: s.chiefComplaint,
            anchorLabel: s.anchor?.plainLabel ?? '',
            prescriptionName: s.result?.inference?.prescription_name ?? '',
            suggestedDoses: s.result?.inference?.suggested_doses ?? null,
            step: 3,
            updatedAt: Date.now(),
          };
          const others = readPendingDraftRecords().filter((d) => d.workflowId !== summary.workflowId);
          const records: PendingDraftRecord[] = [
            { ...summary, snapshot: { ...snap } },
            ...others,
          ].slice(0, PENDING_DRAFT_LIMIT);
          const outcome = getWorkbenchStore().getState().strictSavePendingDrafts(records);
          if (!outcome.ok) { failureReason = outcome.reason; failureDetail = outcome.detail; }
        } else {
          if (readRecoverableIndex().entries.some(entry => entry.workflowId === snap.workflowId) &&
              (!await registeredSnapshotIsValid(snap.workflowId) ||
               snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== snapshotSignature(snap))) {
            getWorkbenchStore().setState({ encounterNavBusy: false, encounterNavError: { reason: 'save_readback_mismatch', since: Date.now(), targetKind: target.kind }, lastNavTarget: target });
            return { status: 'blocked', reason: 'save_failed' };
          }
          const outcome = getWorkbenchStore().getState().strictSaveActiveEncounter(snap);
          if (!outcome.ok) { failureReason = outcome.reason; failureDetail = outcome.detail; }
          else if (readRecoverableIndex().entries.some(entry => entry.workflowId === snap.workflowId)) {
            if (!await refreshRegisteredEncounter(snap.workflowId) ||
                JSON.stringify(snapshotFromState(getWorkbenchStore().getState()), (key, value) => key === 'savedAt' ? undefined : value) !==
                JSON.stringify(snap, (key, value) => key === 'savedAt' ? undefined : value)) failureReason = 'readback_mismatch';
          }
        }
        if (failureReason) {
          getWorkbenchStore().setState({
            encounterNavBusy: false,
            encounterNavError: {
              reason: failureReason === 'readback_mismatch' ? 'save_readback_mismatch' : 'save_failed',
              since: Date.now(),
              targetKind: target.kind,
              detail: failureDetail,
            },
            lastNavTarget: target,
          });
          return { status: 'blocked', reason: 'save_failed' };
        }
      }

      // 6. 单次提交目标身份（失败路径不会到达这里）
      // resume_draft 不带 profileInput（只恢复既有现场），故按存在性取值
      const targetInput = 'profileInput' in target ? target.profileInput : undefined;
      const resolvedInput: PatientProfileInput = {
        ...defaultProfileInput,
        ...(s.profileId === targetProfileId ? s.profileInput : {}),
        ...(targetInput || {}),
      };
      let kept = handoff ? (preservedTarget ?? (s.workflowId === handoff.record.session.workflow_id ? snap : undefined)) : undefined;
      if (target.kind === 'resume_draft') {
        if (!target.workflowId) return { status: 'blocked', reason: 'scope_unavailable' };
        const local = localEncounterEvidence(target.workflowId, target.profileId);
        if (local?.closed) return { status: 'blocked', reason: 'scope_unavailable' };
        const candidate = s.workflowId === target.workflowId && s.profileId === target.profileId && s.episodeId === target.episodeId ? snap : local?.snapshot;
        if (candidate?.episodeId === target.episodeId && candidate.generationId === target.generationId) kept = candidate;
      }
      const base = kept ? snapshotToStatePatch(kept) : pureStatePatch(target.kind === 'resume_draft' ? target.workflowId : undefined);
      const newWorkflowId = handoff?.record.session.workflow_id ?? (target.kind === 'resume_draft' ? target.workflowId : base.workflowId as string);
      const common = {
        ...base,
        workflowId: newWorkflowId,
        profileInput: target.kind === 'resume_draft' && kept ? { ...kept.profileInput } : resolvedInput,
        recordSelection: target.kind === 'resume_draft' ? s.recordSelection : null,
        viewRoundIndex: null,
        viewRoundStep: null,
        viewedRoundData: null,
        roundViewStatus: 'idle' as const,
        roundViewError: null,
        ...(target.kind === 'resume_draft' ? { draftRestoreRequested: false } : {}),
        navigationEpoch: nextNavigationEpoch(),
        encounterNavBusy: false,
        encounterNavError: null,
        lastNavTarget: null,
        pendingDrafts: readPendingDrafts(),
      };
      if (target.kind === 'follow_up' || target.kind === 'start_follow_up') {
        const followUpContext: EncounterContext = {
          kind: 'follow_up',
          profileId: target.profileId,
          sourceEpisodeId: target.sourceEpisodeId,
          sourceWorkflowId: target.sourceWorkflowId ?? null,
          feedbackSessionId: handoff?.record.session.feedback_session_id ?? null,
          stage: handoff ? 'analyze' : 'entry',
          workflowId: handoff ? newWorkflowId : null,
        };
        getWorkbenchStore().setState({
          ...common,
          profileId: target.profileId,
          episodeId: handoff?.record.session.target_episode_id ?? target.sourceEpisodeId,
          roundIndex: handoff?.record.session.round_index ?? kept?.roundIndex ?? null,
          encounterContext: followUpContext,
          maxReachedStep: Math.max(3, kept?.maxReachedStep ?? 0),
          ...(handoff ? { chiefComplaint: String(handoff.record.analysis_command!.chief_complaint), step: 3 as const,
            confirmMeta: { state: handoff.response.body.current_state!, version: handoff.response.body.current_version! } } : { step: 3 as const }),
        });
        if (handoff) getWorkbenchStore().getState().applyFinal(handoff.response.body.data!);
      } else if (target.kind === 'resume_draft') {
        // 恢复属于原工作流，绝不通过换身份绕过草稿归属；完整同源本机上下文优先。
        getWorkbenchStore().setState({
          ...common,
          profileId: target.profileId,
          episodeId: target.episodeId,
          encounterContext: kept?.encounterContext ?? { kind: 'first_visit', workflowId: newWorkflowId },
        });
      } else {
        getWorkbenchStore().setState({
          ...common,
          profileId: targetProfileId,
          encounterContext: { kind: 'first_visit', workflowId: newWorkflowId },
        });
      }
      if (target.kind !== 'resume_draft') getWorkbenchStore().getState().closeProfileRecord();
      return { status: 'opened', reason: 'none', workflowId: newWorkflowId };
    } catch {
      getWorkbenchStore().setState({
        encounterNavBusy: false,
        encounterNavError: { reason: 'save_exception', since: Date.now(), targetKind: target.kind },
        lastNavTarget: target,
      });
      return { status: 'blocked', reason: 'save_failed' };
    }

}
/** 供测试与入口调用：取消尚未落地的节流写盘 */
export function flushPendingEncounterWrite(): Promise<boolean> {
  cancelPendingEncounterWrite();
  return getWorkbenchStore().getState().saveActiveEncounter();
}
/** 删除专用解绑：不经过 reset，不把待归档现场重新塞回草稿。调用方持导航锁。 */
export function detachDeletedProfile(pid: string) {
  const state = getWorkbenchStore().getState();
  if (state.profileId === pid) getWorkbenchStore().setState({ ...pureStatePatch(), navigationEpoch: nextNavigationEpoch(), pendingDrafts: readPendingDrafts() });
  else getWorkbenchStore().setState({ pendingDrafts: readPendingDrafts() });
}
/** 清理已知本机存储，未知/损坏数据保留并报告，不跨档案删键。调用方持导航锁。 */
export function purgeWorkbenchProfile(pid: string) {
  const changes: [string, string | null][] = [];
  for (const key of Object.keys(localStorage)) {
    if (key === ACTIVE_ENCOUNTER_KEY || key.startsWith(ACTIVE_ENCOUNTER_KEY + '.')) {
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const value = JSON.parse(raw);
      if (!value || !('profileId' in value)) throw new Error('本机快照归属不可核验');
      if (value.profileId === pid) changes.push([key, null]);
    }
  }
  const pendingRaw = localStorage.getItem(PENDING_DRAFTS_KEY);
  if (pendingRaw !== null) {
    const records = JSON.parse(pendingRaw);
    if (!Array.isArray(records) || records.some(r => !r || !r.snapshot || r.profileId !== r.snapshot.profileId)) throw new Error('本机草稿归属不可核验');
    const keep = records.filter(r => r.profileId !== pid);
    if (keep.length !== records.length) changes.push([PENDING_DRAFTS_KEY, JSON.stringify(keep)]);
  }
  const index = readRecoverableIndex();
  if (index.entries.some(e => e.profileId === pid)) changes.push([RECOVERABLE_INDEX_KEY, JSON.stringify({ ...index, entries: index.entries.filter(e => e.profileId !== pid) })]);
  for (const [key, value] of changes) {
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new Error('本机档案清理回读失败');
  }
  detachDeletedProfile(pid);
}
export function observeProfileDeletion(pid: string) {
  const state = getWorkbenchStore().getState();
  const record = readProfileDeletion(pid);
  if (record?.state === 'pending') {
    if (state.profileId === pid) getWorkbenchStore().setState({ profileDeletionPending: true, navigationEpoch: nextNavigationEpoch(), profileDeletionNotice: '删除结果待核验：当前现场只读保留，请按原命令核验并续办。' });
  } else if (record?.state === 'deleted') {
    detachDeletedProfile(pid);
  } else if (record === null && state.profileId === pid && state.profileDeletionPending) {
    getWorkbenchStore().setState({ profileDeletionPending: false, navigationEpoch: nextNavigationEpoch(), profileDeletionNotice: '此次删除未受理，原现场保留；请重新预览并确认。' });
  }
}
/** 精确本机对象读取；缺 scoped 才查同身份的架内快照或全局对象，不退另一档案。 */
function localEncounterEvidence(workflowId: string, profileId: string | null): {
  snapshot: ActiveEncounterSnapshot; token: string; closed: boolean;
} | null {
  if (profileIsDeleted(profileId)) return null;
  const exact = readExactScopedEncounter(workflowId);
  if (exact.status === 'corrupt' || exact.status === 'unavailable') throw new Error('所选现场不可核验，原记录已保留。');
  let snapshot: ActiveEncounterSnapshot | null = exact.status === 'ok' ? exact.snapshot : null;
  let token = exact.status === 'ok' ? exact.raw : '';
  if (!snapshot) {
    const raw = localStorage.getItem(PENDING_DRAFTS_KEY);
    if (raw !== null) {
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows)) throw new Error('草稿架结构不可核验，未解释为空记录。');
      const matches = rows.filter(row => row?.workflowId === workflowId);
      if (matches.length > 1) throw new Error('所选草稿身份重复，原记录已保留。');
      if (matches.length === 1) {
        const row = matches[0];
        snapshot = migrateSnapshot(row.snapshot);
        if (!snapshot || row.profileId !== snapshot.profileId || row.episodeId !== snapshot.episodeId || snapshot.workflowId !== workflowId) {
          throw new Error('所选草稿归属不可核验，未载入其他档案。');
        }
        token = JSON.stringify(row);
      }
    }
    if (!snapshot) {
      const raw = localStorage.getItem(ACTIVE_ENCOUNTER_KEY);
      if (raw !== null) {
        const value = migrateSnapshot(JSON.parse(raw));
        if (value?.workflowId === workflowId) { snapshot = value; token = raw; }
      }
    }
  }
  if (!snapshot || snapshot.profileId !== profileId) return null;
  if (!Number.isFinite(snapshot.savedAt) || snapshot.savedAt < 0 ||
      (snapshot.encounterContext?.workflowId != null && snapshot.encounterContext.workflowId !== workflowId) ||
      (snapshot.encounterContext?.kind === 'follow_up' && snapshot.encounterContext.profileId !== profileId)) {
    throw new Error('保存现场身份或内容摘要不可核验，原记录已保留。');
  }
  const closedRaw = localStorage.getItem(RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(workflowId));
  if (closedRaw !== null) {
    const marker = JSON.parse(closedRaw);
    if (marker?.version !== 1 || marker.workflowId !== workflowId || marker.closed !== true) throw new Error('关闭凭证不可核验，原记录已保留。');
  }
  return { snapshot, token: token + '\n' + (closedRaw ?? ''), closed: closedRaw !== null || snapshot.phase === 'closed' };
}
/** 查看发现不写业务存储、不取恢复准入；完整归属与坏记录告警独立于写门禁。 */
export async function listProfileEncounterRecords(profileId: string | null): Promise<{
  records: ProfileEncounterRecord[]; warning: string | null;
}> {
  const records = new Map<string, ProfileEncounterRecord>();
  let warning: string | null = null;
  try {
    if (profileIsDeleted(profileId)) return { records: [], warning: '该档案已删除或删除状态不可核验，未载入旧记录。' };
    const candidates = new Map<string, string | null>();
    for (const key of Object.keys(localStorage).filter(key => key === ACTIVE_ENCOUNTER_KEY || key.startsWith(ACTIVE_ENCOUNTER_KEY + '.'))) {
      try {
        const raw = localStorage.getItem(key);
        const snapshot = raw === null ? null : migrateSnapshot(JSON.parse(raw));
        if (!snapshot) { warning = '部分本机现场无法读取，原记录已保留，未解释为没有内容。'; continue; }
        if (!snapshotHasContent(snapshot)) continue;
        if (snapshot.profileId === profileId || (profileId === null && isPlaceholderProfileIdentity(snapshot.profileId, snapshot.workflowId))) {
          candidates.set(snapshot.workflowId, snapshot.profileId);
        }
      } catch { warning = '部分本机现场无法读取，原记录已保留，未解释为没有内容。'; }
    }
    try {
      const raw = localStorage.getItem(PENDING_DRAFTS_KEY);
      if (raw !== null) {
        const rows = JSON.parse(raw);
        if (!Array.isArray(rows)) throw new Error('shape');
        for (const row of rows) {
          const snapshot = migrateSnapshot(row?.snapshot);
          if (!snapshot || row.workflowId !== snapshot.workflowId || row.profileId !== snapshot.profileId || row.episodeId !== snapshot.episodeId) {
            warning = '部分草稿归属不可核验，原记录已保留。'; continue;
          }
          if (!snapshotHasContent(snapshot)) continue;
        if (snapshot.profileId === profileId || (profileId === null && isPlaceholderProfileIdentity(snapshot.profileId, snapshot.workflowId))) {
          candidates.set(snapshot.workflowId, snapshot.profileId);
        }
        }
      }
    } catch { warning = '本机草稿架不可核验，原记录已保留。'; }
    for (const [workflowId, owner] of candidates) {
      try {
        const evidence = localEncounterEvidence(workflowId, owner);
        if (!evidence) continue;
        const index = readRecoverableIndex();
        if (index.entries.some(entry => entry.workflowId === workflowId) && !evidence.closed) {
          const registered = await inspectRecoverableEncounter(workflowId);
          if (registered.status !== 'ok') throw new Error('digest');
        }
        records.set(workflowId, { workflowId, snapshot: evidence.snapshot, closed: evidence.closed, source: 'local' });
      } catch { warning = '部分所选档案的本机现场不可核验，原记录已保留。'; }
    }
    const current = getWorkbenchStore().getState();
    if (current.profileId === profileId && snapshotHasContent(snapshotFromState(current))) {
      const marker = localStorage.getItem(RECOVERABLE_CLOSED_PREFIX + encodeURIComponent(current.workflowId));
      records.set(current.workflowId, { workflowId: current.workflowId, snapshot: snapshotFromState(current),
        closed: current.phase === 'closed' || marker !== null, source: 'active' });
    }
  } catch { warning = '本机现场读取不可核验，未将其解释为没有记录。'; }
  return { records: [...records.values()].sort((a, b) =>
    Number(b.source === 'active') - Number(a.source === 'active') || (Number(b.snapshot.savedAt) || 0) - (Number(a.snapshot.savedAt) || 0)), warning };
}
/** 明确继续本机现场：先保全当前、重读目标，再一次提交原身份。查看本身不调用此函数。 */
export async function continueLocalEncounter(workflowId: string, profileId: string | null): Promise<SwitchResult> {
  const initial = getWorkbenchStore().getState();
  const scope = captureAsyncScope();
  const selectionId = initial.recordSelection?.selectionId;
  const signature = snapshotSignature(snapshotFromState(initial));
  const unchanged = () => isCurrentScope(scope) && getWorkbenchStore().getState().recordSelection?.selectionId === selectionId &&
    snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) === signature;
  const blocked = (reason: SwitchResult['reason'], message: string): SwitchResult => {
    if (getWorkbenchStore().getState().recordSelection?.selectionId === selectionId) getWorkbenchStore().setState({ recordSelectionNotice: message });
    return { status: 'blocked', reason };
  };
  if (initial.workflowId === workflowId && initial.profileId === profileId && initial.phase !== 'closed') {
    return { status: 'unchanged', reason: 'none', workflowId };
  }
  if (initial.encounterNavBusy || initial.phase === 'running') return blocked('busy', '当前分析任务仍在进行；所选记录已显示，原现场未切换。');
  try {
    return await withIntentNavigationLock(async () => {
      if (!unchanged()) return blocked('busy', '当前现场已变化，请重新选择要继续的记录。');
      const target = localEncounterEvidence(workflowId, profileId);
      if (!target || target.closed || target.snapshot.pendingOperation || (profileId !== null && readProfileDeletion(profileId)?.state === 'pending')) {
        return blocked('scope_unavailable', '该记录已关闭、删除待核验或包含未决操作，仅供查看；请返回原现场核验。');
      }
      const { inspectLocalOperationIntents } = await import('../../lib/feedbackLocal');
      const gate = await inspectLocalOperationIntents({ profileIds: [initial.profileId, profileId] });
      if (gate.status !== 'clear') return blocked('scope_unavailable', gate.status === 'pending'
        ? '上次操作结果待核验。所选内容已载入查看；请返回原现场按原命令核验后再继续。'
        : '本机操作记录暂不可核验。所选内容已载入查看，尚未改动原分析现场。');
      if (!unchanged() || !await registeredSnapshotIsValid(workflowId) || !unchanged()) return blocked('scope_unavailable', '所选现场发生变化或凭证不可核验，尚未恢复。');
      const current = snapshotFromState(initial);
      // 任何坏草稿架均先阻断，绝不经宽松读取覆盖它。
      const rawDrafts = localStorage.getItem(PENDING_DRAFTS_KEY);
      const rows = rawDrafts === null ? [] : JSON.parse(rawDrafts);
      if (!Array.isArray(rows) || rows.some(row => !migrateSnapshot(row?.snapshot) || row.workflowId !== row.snapshot.workflowId ||
          row.profileId !== row.snapshot.profileId || row.episodeId !== row.snapshot.episodeId)) {
        return blocked('scope_unavailable', '本机草稿架不可核验，原记录未覆盖。');
      }
      if (snapshotHasContent(current)) {
        if (!await registeredSnapshotIsValid(current.workflowId) || !unchanged() || !initial.strictSaveActiveEncounter(current).ok) {
          return blocked('save_failed', '当前现场尚未可靠保存，仍在显示所选记录，原分析现场未切换。');
        }
        if (current.phase === 'awaiting' && current.result) {
          const records = [{ ...summaryOf(current, initial), snapshot: current },
            ...rows.filter((row: PendingDraftRecord) => row.workflowId !== current.workflowId)].slice(0, PENDING_DRAFT_LIMIT);
          if (!initial.strictSavePendingDrafts(records).ok) return blocked('save_failed', '当前待决断草稿保存失败，原分析现场未切换。');
        }
        if (!await refreshRegisteredEncounter(current.workflowId) || !unchanged()) return blocked('save_failed', '当前现场保全凭证未对齐，尚未恢复。');
      }
      const checked = localEncounterEvidence(workflowId, profileId);
      if (!unchanged() || !checked || checked.closed || checked.token !== target.token ||
          !await registeredSnapshotIsValid(workflowId) || !unchanged() || localEncounterEvidence(workflowId, profileId)?.token !== target.token) {
        return blocked('scope_unavailable', '所选记录在保全过程中已变化，原分析现场未切换；请重新读取。');
      }
      seedNavigationEpoch(Math.max(initial.navigationEpoch, checked.snapshot.navigationEpoch ?? 0));
      getWorkbenchStore().setState({ ...pureStatePatch(workflowId), ...snapshotToStatePatch(checked.snapshot),
        navigationEpoch: nextNavigationEpoch(), pendingDrafts: readPendingDrafts(),
        recordSelection: initial.recordSelection, recordSelectionNotice: null });
      return { status: 'opened', reason: 'none', workflowId };
    });
  } catch (error) {
    return blocked(error instanceof IntentNavigationLockError ? 'busy' : 'scope_unavailable',
      error instanceof IntentNavigationLockError ? '另一窗口正在操作，所选内容可继续查看；原分析现场未切换。' : '所选本机记录暂不可核验，原记录及当前分析已保留。');
  }
}
/** 普通草稿召回同锁完成，保存失败保留原工作面。 */
export async function recallPendingDraftSafely(workflowId: string): Promise<boolean> {
  const before = captureAsyncScope();
  try { return await withIntentNavigationLock(async () => {
    if (!isCurrentScope(before)) return false;
    const state = getWorkbenchStore().getState();
    if (state.encounterNavBusy || state.phase === 'running') return false;
    const records = readPendingDraftRecords();
    const target = records.find(r => r.workflowId === workflowId);
    if (!target || profileIsDeleted(target.profileId)) return false;
    const exact = readExactScopedEncounter(workflowId);
    if (exact.status === 'corrupt' || exact.status === 'unavailable') return false;
    const snapshot = exact.status === 'ok' ? exact.snapshot : target.snapshot;
    if (snapshot.profileId !== target.profileId || snapshot.episodeId !== target.episodeId || snapshot.phase === 'closed') return false;
    const signature = snapshotSignature(snapshotFromState(state));
    if (!await localIntentGateAllows([state.profileId, target.profileId]) || !isCurrentScope(before) || snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== signature) return false;
    const current = snapshotFromState(state);
    if (!await registeredSnapshotIsValid(workflowId) || !isCurrentScope(before) ||
        snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== snapshotSignature(current)) return false;
    const next = current.workflowId !== workflowId && snapshotHasContent(current)
      ? [{ ...summaryOf(current, state), snapshot: current }, ...records.filter(r => r.workflowId !== current.workflowId && r.workflowId !== workflowId)].slice(0, PENDING_DRAFT_LIMIT)
      : records.filter(r => r.workflowId !== workflowId);
    if (!state.strictSavePendingDrafts(next).ok) return false;
    if (!state.strictSaveActiveEncounter(snapshot).ok) return false;
    if (!await refreshRegisteredEncounter(workflowId) || !isCurrentScope(before)) return false;
    safeRemoveItem(RECORD_VIEW_KEY);
    getWorkbenchStore().setState({
      ...snapshotToStatePatch(snapshot),
      recordSelection: null,
      recordSelectionNotice: null,
      viewRoundIndex: null,
      viewRoundStep: null,
      viewedRoundData: null,
      roundViewStatus: 'idle',
      roundViewError: null,
      draftRestoreRequested: true,
      navigationEpoch: nextNavigationEpoch(),
      pendingDrafts: readPendingDrafts(),
    });
    return true;
  }); } catch { return false; }
}
/** Existing settings cleanup: close every proven local workflow before removing its snapshots. */
export async function clearLocalEncounterDraftsSafely(): Promise<boolean> {
  const before = captureAsyncScope();
  try { return await withIntentNavigationLock(async () => {
    const state = getWorkbenchStore().getState();
    const signature = snapshotSignature(snapshotFromState(state));
    if (!await localIntentGateAllows() || !isCurrentScope(before) || state.encounterNavBusy || state.phase === 'running' ||
        snapshotSignature(snapshotFromState(getWorkbenchStore().getState())) !== signature) return false;
    const workflows = new Set([state.workflowId, ...readRecoverableIndex().entries.map(entry => entry.workflowId)]);
    const keys = Object.keys(localStorage).filter(key => key === ACTIVE_ENCOUNTER_KEY || key.startsWith(ACTIVE_ENCOUNTER_KEY + '.'));
    for (const key of keys) {
      const snap = migrateSnapshot(JSON.parse(localStorage.getItem(key)!));
      if (!snap) return false;
      workflows.add(snap.workflowId);
    }
    const pendingRaw = localStorage.getItem(PENDING_DRAFTS_KEY);
    if (pendingRaw !== null) {
      const pending = JSON.parse(pendingRaw);
      if (!Array.isArray(pending)) return false;
      for (const row of pending) {
        const snap = migrateSnapshot(row.snapshot);
        if (!snap || row.workflowId !== snap.workflowId) return false;
        workflows.add(snap.workflowId);
      }
    }
    for (const wid of workflows) if (!revokeRecoverableEncounter(wid)) return false;
    for (const key of [...keys, PENDING_DRAFTS_KEY]) {
      localStorage.removeItem(key);
      if (localStorage.getItem(key) !== null) return false;
    }
    getWorkbenchStore().setState({ ...pureStatePatch(), navigationEpoch: nextNavigationEpoch(), pendingDrafts: [] });
    return true;
  }); } catch { return false; }
}
