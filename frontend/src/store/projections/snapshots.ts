import type { PendingRun, Phase, SnapshotContinuation, WorkbenchSnapshotSource, WorkbenchState } from '../types';
import type { ActiveEncounterSnapshot, AssemblyState, CandidateFactItem, ConfirmedFactItem, DiseaseAnchor, EncounterContext, PatientProfileInput, PendingDraftSummary } from '../../features/workbench/types';
import { isPlaceholderProfileIdentity } from './intake';
import type { PendingDraft } from '../../api/drafts';
import { fieldFor } from '../../features/workbench/factCatalog';
import { asDecision } from '../../types/api';
import type { SafetyScreen, TimeProcess } from '../../api/intake';
import type { AnalysisScope, Decision, FinalPack, Review } from '../../types/api';
import type { AnalysisRunState } from '../analysisRun';

export const ACTIVE_ENCOUNTER_SCHEMA_VERSION = 4;

export const VALID_PHASES: Phase[] = ['idle', 'running', 'awaiting', 'hard_stop', 'closed'];

export const VALID_ASSEMBLY_STATES: AssemblyState[] = ['idle', 'assembling', 'ready', 'fallback', 'failed'];

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * P1 单一快照迁移函数（合同 §3.4）：逐级升版 v1→v2→v3→v4，v4 校验失败一律返回 null。
 * readActiveEncounter 与 readPendingDraftRecords 共用，避免两份校验漂移。
 * 注意：navigationEpoch 只作诊断与序列播种，不作恢复准入判据。
 */
export function migrateSnapshot(raw: unknown): ActiveEncounterSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.schemaVersion === 1) {
    if (isPlainObject(v.anchor)) {
      const legacy = typeof v.anchor.tcmLabel === 'string' ? v.anchor.tcmLabel : '';
      v.anchor.diseaseName = legacy && !/[·/]/.test(legacy) ? legacy : null;
      if (legacy && v.anchor.diseaseName === null) v.anchor.tcmLabel = undefined;
    }
    v.schemaVersion = 2;
  }
  if (v.schemaVersion === 2) {
    if (!v.encounterKind) v.encounterKind = 'first_visit';
    v.schemaVersion = 3;
  }
  if (v.schemaVersion === 3) {
    v.navigationEpoch = 0;
    v.pendingOperation = null;
    v.temporaryDrafts = [];
    v.encounterContext = v.encounterKind === 'follow_up'
      ? {
          kind: 'follow_up',
          profileId: String(v.profileId ?? ''),
          sourceEpisodeId: (v.episodeId ?? null) as string | null,
          feedbackSessionId: null,
          stage: 'analyze',
          workflowId: String(v.workflowId),
        }
      : { kind: 'first_visit', workflowId: String(v.workflowId) };
    v.schemaVersion = 4;
  }
  if (v.schemaVersion !== ACTIVE_ENCOUNTER_SCHEMA_VERSION) return null;
  if (typeof v.workflowId !== 'string' || !v.workflowId) return null;
  if (!Number.isInteger(v.navigationEpoch) || (v.navigationEpoch as number) < 0) return null;
  if (!isPlainObject(v.profileInput) || !isPlainObject(v.confirmedFacts) || !Array.isArray(v.candidateFacts)) return null;
  if (typeof v.phase !== 'string' || !(VALID_PHASES as string[]).includes(v.phase)) return null;
  if (!isPlainObject(v.encounterContext) || !['first_visit', 'follow_up'].includes((v.encounterContext as Record<string, unknown>).kind as string)) return null;
  // 第四步「肆 · 复诊」是正式工作面：复诊快照必须能跨刷新恢复。
  // 仍限制 step=4 只能出现在 follow_up 快照，避免首诊现场被误标为复诊。
  const step = Number(v.step);
  if (![1, 2, 3, 4].includes(step)) return null;
  if (step === 4 && (v.encounterContext as Record<string, unknown>).kind !== 'follow_up') return null;
  if (v.pendingOperation !== null && !isPlainObject(v.pendingOperation)) return null;
  if (!Array.isArray(v.temporaryDrafts)) return null;
  return v as unknown as ActiveEncounterSnapshot;
}

/**
 * 快照是否有「非空数据」：全空时保持纯净态，不写盘（R3-1 §2.3.5）。
 * P1/T05 扩展：只填写电话、年龄、慢性病史、过敏史、手术史或有待续操作引用，
 * 同样属于非空现场，导航前必须严格保存。手术史未采（uncollected）不判为有手术史。
 */
export function snapshotHasContent(snap: ActiveEncounterSnapshot): boolean {
  const p = snap.profileInput;
  if (snap.profileId && !isPlaceholderProfileIdentity(snap.profileId, snap.workflowId)) {
    return Boolean(snap.chiefComplaint?.trim() || Object.keys(snap.confirmedFacts ?? {}).length ||
      snap.result || snap.review ||
      Object.values(snap.quickSensations ?? {}).some(values => values.length > 0) ||
      (snap.step >= 2 && ((snap.captureCurrent ?? []).length || (snap.captureHistory ?? []).length ||
        (snap.candidateFacts ?? []).length || Object.values(snap.followupAnswers ?? {}).some(value => typeof value === 'string' ? value.trim() : Boolean(value)))));
  }
  const surgeryHasContent = p?.surgeryHistory === 'has' || (typeof p?.surgeryDetail === 'string' && p.surgeryDetail.trim().length > 0);
  return Boolean(
    (p?.name ?? '').trim() ||
      (snap.chiefComplaint ?? '').trim() ||
      snap.anchor ||
      Object.keys(snap.confirmedFacts ?? {}).length > 0 ||
      (snap.candidateFacts ?? []).length > 0 ||
      (snap.temporaryDrafts ?? []).length > 0 ||
      snap.result ||
      snap.phase === 'awaiting' ||
      snap.phase === 'closed' ||
      snap.phase === 'hard_stop' ||
      Object.values(snap.quickSensations ?? {}).some((values) => values.length > 0) ||
      Object.keys(snap.safetyScreen ?? {}).length > 0 ||
      snap.temporalOverride || snap.timeProcess ||
      p?.pregnancyStatus || p?.lactationStatus ||
      (p?.age !== '' && p?.age !== undefined && p?.age !== null) ||
      (p?.chronicDiseases ?? []).length > 0 ||
      (p?.allergies ?? []).length > 0 ||
      surgeryHasContent ||
      (p?.menstrualStatus ?? '').trim() ||
      snap.pendingOperation,
  );
}

export const defaultProfileInput: PatientProfileInput = {
  name: '',
  gender: 'unknown',
  age: '',
  phone: '',
  chronicDiseases: [],
  allergies: [],
  surgeryHistory: 'none',
};

/**
 * 由当前状态构造快照。**只取白名单字段**（R3-1 §2.3.1），
 * 严禁整库序列化：瞬态字段一旦被持久化，恢复后会展示陈旧错误/思考流，
 * 或把一次性令牌（assemblyToken）误当作有效凭证。
 */
export function snapshotFromState(s: WorkbenchSnapshotSource): ActiveEncounterSnapshot {
  return {
    schemaVersion: ACTIVE_ENCOUNTER_SCHEMA_VERSION,
    savedAt: Date.now(),
    workflowId: s.workflowId,
    encounterKind: s.encounterContext?.kind ?? 'first_visit',
    profileId: s.profileId,
    episodeId: s.episodeId,
    roundIndex: s.roundIndex,
    ...({ pendingFollowUpCommands: { ...s.pendingFollowUpCommands }, reviewRetryContext: s.reviewRetryContext ? { ...s.reviewRetryContext } : null, confirmUncertain: s.confirmUncertain, inputRevision: s.inputRevision, frozenRevision: s.frozenRevision }),
    step: s.step,
    ...({ recommendationGeneratedAt: s.recommendationGeneratedAt }),
    maxReachedStep: s.maxReachedStep,
    profileInput: { ...s.profileInput, phone: '' },
    anchor: s.anchor ? { ...s.anchor } : null,
    chiefComplaint: s.chiefComplaint,
    ...({ safetyScreen: s.safetyScreen, timeProcess: s.timeProcess, quickSensations: s.quickSensations, temporalOverride: s.temporalOverride }),
    confirmedFacts: { ...s.confirmedFacts },
    captureCurrent: s.captureCurrent.map((fact) => ({ ...fact })),
    captureHistory: s.captureHistory.map((fact) => ({ ...fact })),
    supplementState: s.supplementState,
    supplementQuestions: s.supplementQuestions.map((question) => ({ ...question })),
    supplementError: s.supplementError,
    candidateFacts: [...s.candidateFacts],
    result: s.result,
    review: s.review,
    decision: s.decision,
    confirmMeta: s.confirmMeta ? { ...s.confirmMeta } : null,
    backendDraft: s.backendDraft ? { ...s.backendDraft } : null,
    phase: s.phase,
    awaitingState: s.awaitingState,
    assemblyState: s.assemblyState,
    assemblyPath: s.assemblyPath,
    assemblyArchetypes: [...s.assemblyArchetypes],
    assemblyQuestions: [...s.assemblyQuestions],
    currentClinicalContext: s.currentClinicalContext ? { ...s.currentClinicalContext } : null,
    anchorRelation: s.anchorRelation,
    generationId: s.generationId,
    // P1 快照 v4：导航代次仅作诊断/序列播种；完整上下文与待续操作引用进入持久化
    navigationEpoch: s.navigationEpoch,
    encounterContext: s.encounterContext,
    pendingOperation: s.pendingOperation ? { ...s.pendingOperation } : null,
    temporaryDrafts: s.temporaryDrafts.map((d) => ({ ...d })),
  };
}

/** 参与持久化的字段名（白名单）：仅这些字段变化才触发写盘 */
export const PERSISTED_FIELDS: (keyof WorkbenchSnapshotSource)[] = [
  'workflowId',
  'profileId',
  'episodeId',
  'roundIndex',
  'pendingFollowUpCommands',
  'reviewRetryContext',
  'confirmUncertain',
  'inputRevision',
  'frozenRevision',
  'step',
  'maxReachedStep',
  'profileInput',
  'anchor',
  'chiefComplaint',
  'safetyScreen',
  'timeProcess',
  'confirmedFacts',
  'captureCurrent',
  'captureHistory',
  'supplementState',
  'supplementQuestions',
  'supplementError',
  'candidateFacts',
  'result',
  'review',
  'decision',
  'confirmMeta',
  'phase',
  'awaitingState',
  'assemblyState',
  'assemblyPath',
  'assemblyArchetypes',
  'assemblyQuestions',
  'currentClinicalContext',
  'anchorRelation',
  'generationId',
  'backendDraft',
  'navigationEpoch',
  'encounterContext',
  'pendingOperation',
  'temporaryDrafts',
];

/** 白名单字段是否发生变化（zustand 的 set 会重建变更切片，引用比较即足够） */
export function hasPersistedChange(
  next: WorkbenchSnapshotSource,
  prev: WorkbenchSnapshotSource,
): boolean {
  return PERSISTED_FIELDS.some((f) => next[f] !== prev[f]);
}

/** 从快照派生草稿架摘要 */
export function summaryOf(
  snap: ActiveEncounterSnapshot,
  s?: WorkbenchSnapshotSource,
): PendingDraftSummary {
  const inf = s?.result?.inference;
  return {
    workflowId: snap.workflowId,
    profileId: snap.profileId,
    episodeId: snap.episodeId,
    patientName: (snap.profileInput?.name || '').trim() || '未命名',
    chiefComplaint: snap.chiefComplaint ?? '',
    anchorLabel: snap.anchor?.plainLabel ?? '',
    prescriptionName: inf?.prescription_name ?? '',
    suggestedDoses: inf?.suggested_doses ?? null,
    step: snap.step,
    updatedAt: Date.now(),
  };
}

export function isSystemFactKey(key: string): boolean {
  return /^(?:safety_screen|temporal_context|quick_sensations|local_date|manual_override|next_solar_term|season_phase|solar_term_at|timezone|wuyun_liuqi|solar_term|time_process|profile_|step1_intake|intake_capture|intake_supplement|follow_up_snapshot|clinical_history|chief_complaint|patient_|anchor_|meta|context|system|season|jieqi|days_to_|next_term|current_date|is_transition|solar_)/i.test(key)
    || /^(?:历史就诊基准|患者画像)(?:\.|$)/.test(key)
    || key === '患者主诉' || key === '主诉';
}

export function isInternalFactValue(value: string, isCatalogField = false): boolean {
  return (!isCatalogField && (/^(?:\[\s*\]|\{\s*\}|false|true|none|unknown|unconfirmed|unobserved)$/i.test(value.trim())
    || /^\d{4}-\d{2}-\d{2}T/.test(value.trim())
    || /^\d{4}-\d{2}-\d{2}$/.test(value.trim())));
}

export function resolveDraftChiefComplaint(draft: PendingDraft, fallback = ''): string {
  const { input_snapshot: input, analysis_input: analysis } = draft as PendingDraft & { input_snapshot?: { chief_complaint?: unknown }; analysis_input?: { chief_complaint?: unknown } };
  return [draft.chief_complaint, draft.facts?.observed?.chief_complaint,
    draft.facts?.observed?.['患者主诉'], draft.facts?.observed?.['主诉'], analysis?.chief_complaint, input?.chief_complaint, fallback]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? '';
}

/** 将已保存五态事实投影到端侧；不把未知/未采当阴性，也不确认候选。 */
export function draftFactsToState(facts: PendingDraft['facts'] | undefined): {
  confirmedFacts: Record<string, ConfirmedFactItem>; candidateFacts: CandidateFactItem[];
} {
  const confirmedFacts: Record<string, ConfirmedFactItem> = {};
  const put = (factKey: string, value: unknown, status: ConfirmedFactItem['status']) => {
    if (factKey in confirmedFacts && confirmedFacts[factKey].status !== status) throw new Error('已保存事实状态相互冲突');
    if (isSystemFactKey(factKey)) return;
    const rawValue = isPlainObject(value) && 'value' in value ? value.value : value;
    const factVal = typeof rawValue === 'string' ? rawValue : rawValue == null ? '' : JSON.stringify(rawValue);
    if (isInternalFactValue(factVal, !!fieldFor(factKey))) return;
    confirmedFacts[factKey] = { factKey, factVal,
      status, source: 'imported_record', declared: status !== 'unobserved' };
  };
  const flatten = (value: unknown, prefix: string, status: ConfirmedFactItem['status']) => {
    if (prefix && isSystemFactKey(prefix)) return;
    if (isPlainObject(value) && !('value' in value)) {
      for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, status);
    } else if (prefix) put(prefix, value, status);
  };
  for (const status of ['observed', 'denied', 'unknown'] as const) {
    if (facts?.[status] !== undefined && !isPlainObject(facts[status])) throw new Error('已保存事实结构不可核验');
    flatten(facts?.[status] ?? {}, '', status);
  }
  if (facts?.unobserved !== undefined && !Array.isArray(facts.unobserved)) throw new Error('未采事实结构不可核验');
  for (const key of facts?.unobserved ?? []) {
    if (typeof key !== 'string' || !key) throw new Error('未采事实键不可核验');
    put(key, '', 'unobserved');
  }
  const candidateFacts: CandidateFactItem[] = [];
  for (const [index, candidate] of (facts?.candidate ?? []).entries()) {
    if (!isPlainObject(candidate)) continue;
    const key = candidate.fact_key ?? candidate.factKey;
    const value = candidate.fact_val ?? candidate.value ?? candidate.factVal;
    if (typeof key !== 'string' || typeof value !== 'string') continue;
    candidateFacts.push({ candidateId: `saved-candidate-${index}`, factKey: key, factVal: value,
      status: 'candidate', source: 'agent_normalized' });
  }
  return { confirmedFacts, candidateFacts };
}

/** 后端记录的纯字段投影，供查看及明确恢复共用；不改 store、不分配新身份。 */
export function backendDraftToSnapshot(
  draft: PendingDraft,
  fallback: Partial<PatientProfileInput> = {},
  fallbackSourceWorkflowId: string | null = null,
  fallbackFeedbackSessionId: string | null = null,
  fallbackChiefComplaint = '',
): ActiveEncounterSnapshot {
  const raw = draft.profile_snapshot ?? {};
  const pick = (camel: string, snake: string) => raw[camel] ?? raw[snake];
  const age = 'age' in raw ? raw.age : fallback.age;
  const gender = raw.gender ?? fallback.gender;
  const surgery = pick('surgeryHistory', 'surgery_history') ?? fallback.surgeryHistory;
  const profileInput: PatientProfileInput = {
    ...defaultProfileInput, ...fallback,
    name: typeof raw.name === 'string' ? raw.name : fallback.name ?? '',
    gender: gender === 'male' || gender === 'female' ? gender : 'unknown',
    age: typeof age === 'number' && Number.isFinite(age) && age >= 0 ? age : '',
    phone: typeof raw.phone === 'string' ? raw.phone : fallback.phone ?? '',
    chronicDiseases: Array.isArray(pick('chronicDiseases', 'chronic_diseases')) ? pick('chronicDiseases', 'chronic_diseases') as string[] : fallback.chronicDiseases ?? [],
    allergies: Array.isArray(raw.allergies) ? raw.allergies as string[] : fallback.allergies ?? [],
    surgeryHistory: surgery === 'none' || surgery === 'has' ? surgery : 'uncollected',
    surgeryDetail: typeof pick('surgeryDetail', 'surgery_detail') === 'string' ? pick('surgeryDetail', 'surgery_detail') as string : fallback.surgeryDetail,
    menstrualStatus: typeof pick('menstrualStatus', 'menstrual_status') === 'string' ? pick('menstrualStatus', 'menstrual_status') as string : fallback.menstrualStatus,
  };
  const decision = asDecision(draft.decision) ?? asDecision(draft.review?.decision);
  const anchor = draft.anchor && typeof draft.anchor.plainLabel === 'string' ? draft.anchor as unknown as DiseaseAnchor : null;
  const isFollowUp = draft.encounter_type === 'follow_up';
  const baseline = draft.facts?.observed?.['历史就诊基准'];
  const baselineWorkflowId = isPlainObject(baseline) && typeof baseline.workflow_id === 'string'
    ? baseline.workflow_id : null;
  const encounterContext: EncounterContext = isFollowUp
    ? {
        kind: 'follow_up', profileId: draft.profile_id,
        sourceEpisodeId: draft.episode_id,
        sourceWorkflowId: baselineWorkflowId ?? fallbackSourceWorkflowId,
        // 恢复后的第四步必须能继续确认归档（ENG-OP-007）：
        // 优先采用服务端草稿回执中的会话句柄，其次沿用当前现场同一会话的句柄。
        feedbackSessionId: draft.feedback_session_id ?? fallbackFeedbackSessionId ?? null,
        stage: 'analyze', workflowId: draft.workflow_id,
      }
    : { kind: 'first_visit', workflowId: draft.workflow_id };
  return { schemaVersion: ACTIVE_ENCOUNTER_SCHEMA_VERSION, savedAt: draft.saved_at, workflowId: draft.workflow_id,
    profileId: draft.profile_id, episodeId: draft.episode_id, encounterKind: isFollowUp ? 'follow_up' : 'first_visit',
    roundIndex: draft.round_index ?? (isFollowUp ? null : 0),
    encounterContext, navigationEpoch: 0, pendingOperation: null,
    ...({ recommendationGeneratedAt: draft.recommendation_generated_at ?? null }),
    step: isFollowUp ? 4 : 3, profileInput, anchor, chiefComplaint: resolveDraftChiefComplaint(draft, fallbackChiefComplaint), ...draftFactsToState(draft.facts),
    temporaryDrafts: [], result: { inference: draft.inference, review: draft.review, context_envelope: draft.context_envelope,
      cpm_status: draft.cpm_status, cpm_alternatives: draft.cpm_alternatives,
      ...(draft.analysis_input ? { analysis_input: draft.analysis_input } : {}) },
    review: draft.review, decision, phase: decision === 'hard_stop' ? 'hard_stop' : 'awaiting',
    awaitingState: draft.awaiting_state ?? null, confirmMeta: draft.awaiting_state ? { state: draft.awaiting_state, version: draft.state_version } : null,
    backendDraft: { draftId: draft.draft_id, stateVersion: draft.state_version, savedAt: draft.saved_at, generationId: draft.generation_id ?? null },
    generationId: draft.generation_id ?? null, assemblyState: 'idle', assemblyPath: null, assemblyArchetypes: [],
    currentClinicalContext: null, anchorRelation: null };
}

/**
 * 快照 → 状态补丁。
 * 恢复后工作面一律标记 stale，且不恢复任何一次性令牌（assemblyToken）
 * 与瞬态反馈（thinking / error / clarify / hardStop / connection）。
 *
 * `running` 不能跨页面刷新恢复：刷新会销毁原来的 HTTP 请求与组件生命周期，
 * 浏览器不再拥有“正在运行”的可观测请求。若把 running 原样恢复，按钮会永久 disabled；
 * 首次 SSE 连接会从 event id 0 回放仍保留的终态事件，若事件已丢失则保留 idle 供重试。
 */
export function snapshotToStatePatch(
  snap: ActiveEncounterSnapshot,
): Partial<WorkbenchSnapshotSource> {
  const continuation = snap as SnapshotContinuation;
  const storedPhase = (VALID_PHASES as string[]).includes(snap.phase) ? (snap.phase as Phase) : 'idle';
  const phase: Phase = storedPhase === 'running' ? 'idle' : storedPhase;
  return {
    workflowId: snap.workflowId,
    draftRestoreRequested: phase === 'awaiting',
    profileId: snap.profileId ?? null,
    episodeId: snap.episodeId ?? null,
    roundIndex: snap.roundIndex ?? (snap.encounterKind === 'follow_up' || snap.encounterContext?.kind === 'follow_up' ? null : 0),
    pendingFollowUpCommands: continuation.pendingFollowUpCommands && isPlainObject(continuation.pendingFollowUpCommands) ? { ...continuation.pendingFollowUpCommands } : {},
    reviewRetryContext: continuation.reviewRetryContext?.workflowId === snap.workflowId ? { ...continuation.reviewRetryContext } : null,
    ...(typeof continuation.inputRevision === 'number'
      ? { inputRevision: continuation.inputRevision }
      : continuation.reviewRetryContext?.workflowId === snap.workflowId && typeof continuation.reviewRetryContext.frozenRevision === 'number'
        ? { inputRevision: continuation.reviewRetryContext.frozenRevision }
        : {}),
    ...(continuation.reviewRetryContext?.workflowId === snap.workflowId
      ? { frozenRevision: continuation.frozenRevision ?? continuation.reviewRetryContext.frozenRevision ?? null }
      : typeof continuation.frozenRevision === 'number'
        ? { frozenRevision: continuation.frozenRevision }
        : {}),
    confirmUncertain: continuation.confirmUncertain === true,
    step: snap.step,
    recommendationGeneratedAt: (snap as ActiveEncounterSnapshot & { recommendationGeneratedAt?: number | null }).recommendationGeneratedAt ?? null,
    isRestoredDraft: phase === 'awaiting' && !!snap.result,
    viewStep: null,
    maxReachedStep: Math.max(snap.step, snap.maxReachedStep ?? snap.step),
    profileInput: { ...defaultProfileInput, ...snap.profileInput },
    anchor: snap.anchor ? { ...snap.anchor } : null,
    chiefComplaint: snap.chiefComplaint ?? '',
    quickSensations: snap.quickSensations ?? null,
    temporalOverride: snap.temporalOverride ?? null,
    safetyScreen: (snap as ActiveEncounterSnapshot & { safetyScreen?: SafetyScreen }).safetyScreen ?? {},
    timeProcess: (snap as ActiveEncounterSnapshot & { timeProcess?: TimeProcess | null }).timeProcess ?? null,
    confirmedFacts: { ...(snap.confirmedFacts ?? {}) },
    captureCurrent: (snap.captureCurrent ?? []).map((fact) => ({ ...fact })),
    captureHistory: (snap.captureHistory ?? []).map((fact) => ({ ...fact })),
    intakeRef: null,
    supplementState: snap.step === 2 ? 'failed' : (snap.supplementState ?? 'idle'),
    supplementQuestions: [],
    supplementError: snap.step === 2 ? '补问未收到，可显式重试' : (snap.supplementError ?? null),
    supplementRound: null,
    supplementExcluded: new Set<string>(),
    candidateFacts: [...(snap.candidateFacts ?? [])],
    result: (snap.result ?? null) as FinalPack | null,
    analysisInvalidated: false,
    review: (snap.review ?? null) as Review | null,
    decision: (snap.decision ?? null) as Decision | null,
    confirmMeta: snap.confirmMeta ? { ...snap.confirmMeta } : null,
    backendDraft: snap.backendDraft ? { ...snap.backendDraft } : null,
    encounterContext:
      snap.encounterContext
        ? { ...snap.encounterContext }
        : snap.encounterKind === 'follow_up' && snap.profileId
          ? {
              kind: 'follow_up',
              profileId: snap.profileId,
              sourceEpisodeId: snap.episodeId,
              feedbackSessionId: null,
              stage: 'analyze',
              workflowId: snap.workflowId,
            }
          : { kind: 'first_visit', workflowId: snap.workflowId },
    navigationEpoch: snap.navigationEpoch ?? 0,
    pendingOperation: snap.pendingOperation ? { ...snap.pendingOperation } : null,
    temporaryDrafts: (snap.temporaryDrafts ?? []).map((d) => ({ ...d })),
    encounterNavError: null,
    encounterNavBusy: false,
    phase,
    awaitingState: snap.awaitingState ?? null,
    generationId: snap.generationId ?? null,
    assemblyState: (VALID_ASSEMBLY_STATES as string[]).includes(snap.assemblyState)
      ? snap.assemblyState
      : 'idle',
    assemblyPath: snap.assemblyPath ?? null,
    assemblyArchetypes: [...(snap.assemblyArchetypes ?? [])],
    assemblyQuestions: [...(snap.assemblyQuestions ?? [])],
    currentClinicalContext: snap.currentClinicalContext ? { ...snap.currentClinicalContext } : null,
    anchorRelation: snap.anchorRelation ?? null,
    workSurfaceStatus: 'stale',
    assemblyToken: null,
    assemblyRequestHash: null,
    assemblyInputRevision: null,
    assemblyError: null,
    agents:
      phase === 'awaiting' || phase === 'closed' || phase === 'hard_stop'
        ? { intake: 'done', reasoning: 'done', review: 'done' }
        : { intake: 'wait', reasoning: 'wait', review: 'wait' },
    thinking: [],
    error: continuation.confirmUncertain === true ? '保存结果待确认' : null,
    clarify: null,
    hardStop: null,
    connection: 'idle',
    lowAckChecked: false,
    archivedWithRisk: false,
    frozenRevision:
      continuation.reviewRetryContext?.workflowId === snap.workflowId
        ? (continuation.frozenRevision ?? continuation.reviewRetryContext.frozenRevision ?? null)
        : (typeof continuation.frozenRevision === 'number' ? continuation.frozenRevision : null),
  };
}

export const analysisScope = (s: WorkbenchState): AnalysisScope | null => s.profileId && s.episodeId && s.workflowId
  ? { profile_id: s.profileId, episode_id: s.episodeId, workflow_id: s.workflowId } : null;

export const pendingCurrent = (s: WorkbenchState, p: PendingRun) => s.navigationEpoch === p.epoch && s.workflowId === p.workflowId &&
  s.profileId === p.profileId && s.episodeId === p.episodeId && s.inputRevision === p.inputRevision && !s.analysisInvalidated && s.phase !== 'closed';

export function runSlots(run: AnalysisRunState) {
  return { analysisRun: run, activeRun: run.activeRun, preview: run.preview, effectiveCandidate: run.effectiveCandidate };
}
