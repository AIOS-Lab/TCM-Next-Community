import type { ActiveEncounterSnapshot, AssemblyArchetype, AssemblyQuestion, AssemblyResultModel, AssemblyState, CandidateFactItem, ClinicalContextModel, ConfirmedFactItem, ConsultMessage, DiseaseAnchor, EncounterContext, EncounterTarget, EvidenceCompletenessState, FoldedSplit, LayoutConfig, PatientProfileInput, PendingDraftRecord, PendingDraftSummary, PendingOperationRef, RecordSelection, SwitchResult, TemporaryDraft, WorkSurfaceStatus } from '../features/workbench/types';
import type { getPrincipal, instanceId } from '../api/feedback';
import type { AnalysisScope, Decision, FactCandidateModel, FinalPack, Review, RunEvent, RunSnapshot, SseData } from '../types/api';
import type { IntakeFact, PreflightResponse, QuickSensations, SafetyScreen, SupplementQuestion, TemporalOverride, TimeProcess } from '../api/intake';
import type { AdjustDiff, PendingDraft } from '../api/drafts';
import type { AnalysisRunState } from './analysisRun';
import type { ReviewRetryChoice } from '../api/analysisRuns';

export type Phase = 'idle' | 'running' | 'awaiting' | 'hard_stop' | 'closed';

export type AgentState = 'wait' | 'run' | 'done' | 'stop';

export type Connection = 'idle' | 'connecting' | 'live' | 'interrupted';

export type FontScale = 'sm' | 'md' | 'lg';

export type ThemeMode = 'dark' | 'light';

export type PanelStageGroup = 'intake' | 'capture' | 'conclusion';

export type PanelPreferences = Record<PanelStageGroup, { leftOpen: boolean; rightOpen: boolean }>;

export type SupplementRound = {
  id: string;
  scope: AsyncScope;
  intakeRef: string;
  inputRevision: number;
  factVersions: Map<string, string>;
};

/** 末次导航失败原因（瞬态，不含档案本人内容/令牌） */
export interface EncounterNavError {
  reason: 'save_failed' | 'save_readback_mismatch' | 'save_exception' | 'scope_unavailable' | 'busy' | 'pending_operation';
  since: number;
  targetKind: EncounterTarget['kind'];
  detail?: string;
}

/** 异步作用域：一次异步操作发出时捕获的现场身份元组 */
export interface AsyncScope {
  profileId: string | null;
  episodeId: string | null;
  workflowId: string;
  navigationEpoch: number;
  encounterEpoch: number;
  generationId: string | null;
  roundIndex?: number | null;
  factRevision?: number;
  invocationId?: string | null;
}

export type SaveFailure = {
  ok: false;
  reason: 'serialization_failed' | 'write_failed' | 'readback_mismatch';
  detail?: string;
};

export type ActiveSaveOutcome = { ok: true; snapshot: ActiveEncounterSnapshot; keys: string[] } | SaveFailure;

export type DraftsSaveOutcome = { ok: true; records: PendingDraftRecord[]; keys: string[] } | SaveFailure;

export type StrictSaveOutcome = ActiveSaveOutcome | DraftsSaveOutcome;

export type RecoverableEntry = {
  workflowId: string;
  profileId: string | null;
  episodeId: string | null;
  sourceEpisodeId: string | null;
  navigationEpoch: number;
  scopedDigest: string;
};

export interface EncounterRecoveryCapabilityTransport {
  principal: typeof getPrincipal;
  instance: typeof instanceId;
  capability: () => Promise<unknown>;
  inspect: (principalId: string, serverInstanceId: string) => Promise<{ status: 'clear' | 'pending' | 'unknown' }>;
}

export interface EncounterRecoveryAdmission {
  /** 仅本地可信准入核验；禁止网络等待。生产未提供完整证明时默认拒绝。 */
  verify: (current: WorkbenchSnapshotSource, target: ActiveEncounterSnapshot) => boolean | Promise<boolean>;
}

export interface RecoverableEncounterSummary {
  workflowId: string;
  savedAt: number;
  status: 'verified' | 'pending_operation' | 'unverified';
  chiefComplaint?: string;
  step?: number;
}

export interface DraftLegacy {
  chief: string;
  extra: string;
  facts: Record<string, string>;
  severity: number;
  duration: number;
}

export interface Clarify {
  context_type?: string;
  message?: string;
  options?: unknown;
}

export type EpisodeRound = { workflow_id: string; round_index: number | null; encounter_type: string; sealed: boolean; archived_state?: string | null; title?: string; recorded_at?: number };

export type RoundViewData = { previousResult?: import('../types/api').Inference | null; roundIndex: number; workflowId: string; sealed: boolean; archivedState: string | null; result: FinalPack | null; review: Review | null; decision: Decision | null; inputSummary?: unknown; firstVisitSnapshot?: import('../types/api').FirstVisitSnapshot | null; followUpSnapshot?: import('../types/api').FollowUpSnapshot | null };

export type ActiveScope = { profileId: string | null; episodeId: string | null; roundIndex: number | null; workflowId: string; factRevision: number; invocationId: string | null };

export type FollowUpCommandStep = 'create' | 'scope' | 'baseline' | 'prior_execution' | 'freeze';

export interface WorkbenchState {
  roundIndex: number | null;
  episodeRounds: EpisodeRound[];
  viewRoundIndex: number | null;
  viewRoundStep: 1 | 2 | 3 | null;
  viewedRoundData: RoundViewData | null;
  roundViewStatus: 'idle' | 'loading' | 'ready' | 'error';
  roundViewError: string | null;
  invocationId: string | null;
  pendingFollowUpCommands: Partial<Record<FollowUpCommandStep, string>>;
  followUpEditState: { busy: boolean; error: string | null; coherenceWarning: string | null };
  reviewRetryContext: { commandId: string; expectedState: 'REVIEW_1' | 'REVIEW_2'; expectedVersion: number; workflowId: string; frozenRevision?: number; frozenArgs?: Record<string, unknown> } | null;
  confirmUncertain: boolean;
  setReviewRetryContext: (context: WorkbenchState['reviewRetryContext']) => void;
  setConfirmUncertain: (uncertain: boolean) => void;
  setEpisodeRounds: (rounds: EpisodeRound[]) => void;
  selectRoundView: (roundIndex: number, loader?: 1 | 2 | 3 | ((profileId: string, episodeId: string) => Promise<import('../types/api').EpisodeHistorySummaryResponse>), targetStep?: 1 | 2 | 3) => Promise<boolean>;
  returnToActiveRound: () => void;
  markRoundSealed: (workflowId: string) => void;
  getStableFollowUpCommandId: (stepKey: FollowUpCommandStep) => string;
  clearStableFollowUpCommandId: (stepKey: FollowUpCommandStep) => void;

  recordSelection: RecordSelection | null;
  recordSelectionNotice: string | null;
  openProfileRecord: (profileId: string, profileInput?: Partial<PatientProfileInput>, options?: {
    workflowId?: string; episodeId?: string; tab?: 'current' | 'history';
  }) => void;
  closeProfileRecord: () => void;
  workflowId: string;
  profileId: string | null;
  episodeId: string | null;

  recommendationGeneratedAt: number | null;
  isRestoredDraft: boolean;
  setRecommendationGeneratedAt: (value: number | null) => void;

  // 三段式工作流 Step（复诊新增第四步）
  step: 1 | 2 | 3 | 4;
  viewStep: number | null;
  maxReachedStep: number;

  // Step 1: 健康建档与诉求准入
  profileInput: PatientProfileInput;
  anchor: DiseaseAnchor | null;
  chiefComplaint: string;
  quickSensations: QuickSensations | null;
  temporalOverride: TemporalOverride | null;
  setQuickSensations: (value: QuickSensations) => void;
  setTemporalOverride: (value: TemporalOverride | null) => void;
  safetyScreen: SafetyScreen;
  timeProcess: TimeProcess | null;
  setSafetyScreen: (value: SafetyScreen) => void;
  setTimeProcess: (value: TimeProcess | null) => void;

  // Step 2: 四诊事实
  candidateFacts: CandidateFactItem[];
  confirmedFacts: Record<string, ConfirmedFactItem>;
  captureCurrent: IntakeFact[];
  captureHistory: IntakeFact[];
  intakeRef: string | null;
  supplementDeadlineMs: number;
  supplementState: 'idle' | 'pending' | 'success' | 'empty' | 'failed' | 'invalidated';
  supplementQuestions: SupplementQuestion[];
  supplementError: string | null;
  supplementRound: SupplementRound | null;
  supplementExcluded: ReadonlySet<string>;

  /** 输入版本：任一输入字段变化自增；正式分析提交时冻结，供同一链内核对 */
  inputRevision: number;
  /** 点「开始推理」时冻结的 revision */
  frozenRevision: number | null;

  // 换人分析的临时内存草稿栈
  temporaryDrafts: TemporaryDraft[];

  // 第二轮修复 SPEC §6：工作面时效与装配状态机
  workSurfaceStatus: WorkSurfaceStatus;
  generationId: string | null;
  /** 装配令牌：用于丢弃与当前 generationId 不一致的迟到响应 */
  assemblyToken: string | null;
  assemblyState: AssemblyState;
  assemblyError: { seat?: string; reason: string } | null;
  anchorRelation: string | null;
  currentClinicalContext: ClinicalContextModel | null;
  assemblyPath: 'A_STATIC_RULE' | 'B_LLM_JIT' | null;
  /** 装配产出的分流型速决卡（不含任何硬编码兜底卡） */
  assemblyArchetypes: AssemblyArchetype[];
  /** ui_assembly.v2 的唯一完整问集；静态与 JIT 两条路径共用同一渲染器 */
  assemblyQuestions: AssemblyQuestion[];
  /** 最近一次装配请求的载荷指纹，用于迟到响应四元守卫 */
  assemblyRequestHash: string | null;
  /** 本次装配请求绑定的输入版本 */
  assemblyInputRevision: number | null;

  // 界面个性化
  fontScale: FontScale;
  theme: ThemeMode;
  railWidth: number;
  artifactWidth: number;
  resultWidthOverride: number | null;
  rightFocused: boolean;
  toggleRightFocus: () => void;
  viewportWidth: number;
  layoutConfig: LayoutConfig;
  /** 右栏降级为覆盖抽屉（仅当下限都装不下时启用，SPEC §5.2.3 第 2 步） */
  panelPreferences: PanelPreferences;
  leftSections: { profileOpen: boolean; catalogOpen: boolean };
  toggleLeftRail: () => void;
  setLeftRailOpen: (open: boolean) => void;
  toggleRightPanel: () => void;
  setRightPanelOpen: (open: boolean) => void;
  resetPanelPreferences: () => void;
  openLeftSection: (target: 'profile' | 'catalog') => void;
  toggleLeftSection: (target: 'profile' | 'catalog') => void;
  artifactCollapsed: boolean;
  /** 左栏折叠态（R3-2）：Step 1 通过 Gate 1 进入 Step 2 时自动置真 */
  railCollapsed: boolean;
  /** 折叠态双栏 fr 权重（R3-2 §3.4.2，定案 6:4） */
  foldedSplit: FoldedSplit;

  // R3-1：待决断推演草稿索引（与已归档病程区完全独立）
  pendingDrafts: PendingDraftSummary[];
  deleteLocalDraft: (workflowId: string) => Promise<{ ok: boolean; error?: string }>;

  // R3-5：右栏就地双模式
  rightPanelTab: 'prescription' | 'consult';
  consultMessages: ConsultMessage[];
  consultState: 'idle' | 'running' | 'failed';

  // 2026-09-21 SPEC：后端待确认草稿与调整状态
  /** 后端活动草稿元数据；null 表示当前病程无已保存草稿 */
  backendDraft: {
    draftId: string;
    stateVersion: number;
    savedAt: number;
    generationId: string | null;
  } | null;
  /**
   * 病程推演轮次纪元（2026-09-21 SPEC §5.4）：
   * 每次“当前方剂被替换或作废”（推演完成 / 调整成功 / 弃用 / 从草稿恢复）自增。
   * 交流请求在发出时快照该值，响应返回时不一致即整体丢弃——补齐 generationId
   * 在“未保存草稿”窗口内为 null 时的守卫空洞（弃用后在途响应不得落入新一轮）。
   */
  encounterEpoch: number;
  /** P1 导航代次（端侧严格单调）；与 encounterEpoch 共同构成迟到响应守卫 */
  navigationEpoch: number;
  /** P1 末次导航失败原因；瞬态，不持久化 */
  encounterNavError: EncounterNavError | null;
  /** P1 末次失败导航的目标，供 UI 呈现「重试」；瞬态，不持久化、不进快照 */
  lastNavTarget: EncounterTarget | null;
  /**
   * P3「待核验」：草稿恢复结果不可证明时的落点（仅 Zustand 内存态，不落盘）。
   * `code` 为 DraftVerificationCode；UI 固定渲染含「待核验」的提示条。
   */
  draftVerification: { code: string; draftId: string | null; at: number } | null;
  /** 瞬态：从持久快照显式召回时恢复，活分析响应不重复水合。 */
  draftRestoreRequested: boolean;
  setDraftVerification: (
    v: { code: string; draftId: string | null; at: number } | null,
  ) => void;
  /** 明确待续操作引用；写入快照 v4，供恢复后提示续办 */
  pendingOperation: PendingOperationRef | null;
  profileDeletionPending: boolean;
  profileDeletionNotice: string | null;
  draftOp: 'idle' | 'saving' | 'failed';
  /** 保存成功的可见反馈（含保存时间）；失败走 error 通道 */
  draftNotice: string | null;
  intakeDraftStatus: 'saved' | 'failed' | null;
  adjustState: 'idle' | 'running' | 'failed';
  /** 最近一次「根据交流调整」的新旧差异（§6.5） */
  adjustDiff: AdjustDiff | null;
  /**
   * 交流中浮现的待确认事实候选（2026-09-21 SPEC §6.3）。
   * 由席位结构化产出并经服务端白名单校验；确认前不入推理信封、不改动方剂。
   */
  factCandidates: FactCandidateModel[];

  // 向后兼容旧草稿结构
  draft: DraftLegacy;
  entryChips: string[];

  // 运行与结果状态
  phase: Phase;
  result: FinalPack | null;
  analysisInvalidated: boolean;
  review: Review | null;
  decision: Decision | null;
  thinking: string[];
  agents: { intake: AgentState; reasoning: AgentState; review: AgentState };
  awaitingState: string | null;
  connection: Connection;
  error: string | null;
  clarify: Clarify | null;
  hardStop: { message?: string; violations?: unknown[] } | null;
  confirmMeta: { state: string; version: number } | null;
  lowAckChecked: boolean;
  riskAckChecked: boolean;
  archivedWithRisk: boolean;

  // 状态操作
  setStep: (step: 1 | 2 | 3 | 4) => void;
  viewStage: (step: number) => boolean;
  leaveStageView: () => void;
  setProfileInput: (patch: Partial<PatientProfileInput>) => void;
  /** Step > 1 时拒绝改写锚点并返回 false（双层守卫之 Store 层，SPEC §2.2） */
  setAnchor: (anchor: DiseaseAnchor | null) => boolean;
  setChiefComplaint: (text: string) => void;
  setProfile: (id: string | null) => void;
  setEpisode: (id: string | null) => void;
  /** 确保工作台命令与后续草稿/确认使用同一真实作用域；未绑定档案时按 workflow 唯一派生 */
  ensureEncounterScope: () => { profileId: string; episodeId: string };

  // 第二轮修复 SPEC §6：装配状态机
  beginAssembly: (requestHash?: string, inputRevision?: number) => string;
  applyAssembly: (
    token: string,
    payload: {
      generationId: string;
      path: 'A_STATIC_RULE' | 'B_LLM_JIT';
      assembly: AssemblyResultModel;
      requestHash: string;
      workflowId: string;
      inputRevision: number;
    } | {
      generationId: string;
      path: 'A_STATIC_RULE' | 'B_LLM_JIT';
      assembly: AssemblyResultModel;
      requestHash?: string;
      workflowId?: string;
      inputRevision?: number;
    },
  ) => boolean;
  failAssembly: (
    token: string,
    err: { seat?: string; reason: string },
    state?: 'failed' | 'fallback',
  ) => boolean;
  markStale: () => void;

  // 事实确认协议
  setCandidateFacts: (facts: CandidateFactItem[]) => void;
  confirmCandidateFact: (candidateId: string, customVal?: string) => void;
  discardCandidateFact: (candidateId: string) => void;
  setConfirmedFact: (factKey: string, factVal: string, source?: ConfirmedFactItem['source']) => void;
  setMultiFact: (factKey: string, values: string[]) => void;
  setUnknownFact: (factKey: string) => void;
  removeConfirmedFact: (factKey: string) => void;
  declareUnchecked: (factKey: string) => void;
  enterFixedIntake: () => Promise<PreflightResponse>;
  startSupplement: () => Promise<void>;
  retrySupplement: () => Promise<void>;
  answerSupplement: (question: SupplementQuestion, value: string) => Promise<boolean>;
  dismissSupplement: (question: SupplementQuestion) => void;
  closeSupplement: () => void;
  prepareFactEdit: () => Promise<boolean>;

  /** 输入变更后调用：revision 自增 */
  bumpInputRevision: () => void;
  /** 点「开始推理」时冻结 revision */
  freezeInput: () => void;

  // 临时草稿
  freezeCurrentDraft: () => void;
  restoreDraft: (draftId: string) => void;
  removeDraft: (draftId: string) => void;

  // 布局与字号
  setFontScale: (scale: FontScale) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setRailWidth: (w: number) => void;
  setArtifactWidth: (w: number) => void;
  setViewportWidth: (w: number) => void;
  setLayoutConfig: (cfg: LayoutConfig) => void;
  /** 视口变化时按 SPEC §5.2 顺序收敛，保证不溢出、不静默裁切 */
  convergeLayout: (viewportWidth?: number) => void;
  toggleArtifactCollapsed: () => void;
  /** 总宽约束下某一侧的最大可用宽度 */
  maxRailWidth: () => number;
  maxArtifactWidth: () => number;
  /** 当前 Step 的中栏最小保证宽度 */
  minCenterForStep: () => number;

  // R3-2：左栏折叠（唯一自动触发点为 setStep(1 → 2)）
  setRailCollapsed: (collapsed: boolean) => void;
  toggleRail: () => void;
  /** 折叠态拖拽调整的是 fr 权重比例，不是像素（R3-2 §3.4.3） */
  setFoldedSplit: (split: FoldedSplit) => void;

  // R3-1：活跃分析草稿持久化与草稿架
  /** P1 严格保存（临床现场可靠写入）：不吞异常、写入后回读校验 */
  strictSaveActiveEncounter: (snap: ActiveEncounterSnapshot) => ActiveSaveOutcome;
  strictSavePendingDrafts: (records: PendingDraftRecord[]) => DraftsSaveOutcome;
  saveActiveEncounter: () => Promise<boolean>;
  preserveRecoverableEncounter: () => Promise<SwitchResult>;
  recoverEncounter: (workflowId: string) => Promise<SwitchResult>;
  restoreActiveEncounter: () => boolean;
  discardActiveEncounter: () => void;
  /** 服务端草稿 absent 时清除过期复诊现场，回到来源首诊只读查看。 */
  discardStaleFollowUpSurface: () => boolean;
  listPendingDrafts: () => PendingDraftSummary[];
  upsertPendingDraft: (entry?: Partial<PendingDraftSummary>) => void;
  dropPendingDraft: (workflowId: string) => void;
  /** 一键召回指定草稿至其保存时的 Step（草稿架条目点击） */
  recallPendingDraft: (workflowId: string) => Promise<boolean>;

  // R3-5：右栏就地双模式
  setRightPanelTab: (tab: 'prescription' | 'consult') => void;
  pushConsultMessage: (msg: ConsultMessage) => void;
  setConsultState: (state: 'idle' | 'running' | 'failed') => void;
  resetConsult: () => void;

  // 2026-09-21 SPEC：后端草稿与调整
  setBackendDraft: (meta: { draftId: string; stateVersion: number; savedAt: number; generationId: string | null } | null) => void;
  /** 推演轮次纪元自增（方剂被替换或作废时调用，见字段说明） */
  bumpEncounterEpoch: () => void;
  setDraftOp: (op: 'idle' | 'saving' | 'failed') => void;
  setDraftNotice: (notice: string | null) => void;
  setAdjustState: (state: 'idle' | 'running' | 'failed') => void;
  setFactCandidates: (candidates: FactCandidateModel[]) => void;
  /** 由后端草稿恢复第四阶段待确认界面（§4.5 / §7.3） */
  applyBackendDraft: (draft: PendingDraft) => void;
  /** 弃用成功后的本地复位：清推理与草稿，保留档案与四诊事实，回第一阶段（§3.3 / §7.4） */
  applyDiscardSuccess: () => void;
  /** 调整成功后应用新候选（§6.4）：新候选仍为待确认，不自动归档 */
  applyAdjustResult: (
    pack: FinalPack,
    diff: AdjustDiff | null,
    meta: {
      state: string;
      version: number;
      generationId: string | null;
      backendDraft: { draftId: string; stateVersion: number; savedAt: number; generationId: string | null } | null;
    },
  ) => void;

  // 门禁放行判断
  canPassGate1: () => { pass: boolean; reasons: string[] };
  /** 手机号软校验：强推荐但不阻断（SPEC §1.2.4） */
  needsPhoneSoftPrompt: () => boolean;
  canPassGate2: () => { pass: boolean; reasons: string[]; isTotalEmpty: boolean };
  getEvidenceCompleteness: () => EvidenceCompletenessState;

  // 核心生命周期
  isSettingsOpen: boolean;
  openSettings: () => void;
  closeSettings: () => void;

  setConnection: (c: Connection) => void;
  analysisRun: AnalysisRunState;
  activeRun: AnalysisRunState['activeRun'];
  preview: AnalysisRunState['preview'];
  effectiveCandidate: AnalysisRunState['effectiveCandidate'];
  pendingRun: PendingRun | null;
  watchAnalysisRun: (scope: AnalysisScope, commandId: string, promote?: Partial<WorkbenchState>) => void;
  finishRunRequest: (commandId: string, snapshot?: RunSnapshot, uncertain?: boolean) => boolean;
  applyRunEvent: (event: RunEvent, epoch?: number) => void;
  applyRunSnapshot: (snapshot: RunSnapshot, epoch?: number) => void;
  recoverRun: () => Promise<void>;
  interruptRun: () => void;
  cancelRun: () => Promise<void>;
  retryReasoning: () => Promise<void>;
  retryReview: () => Promise<void>;
  resolveReviewRetry: (choice: ReviewRetryChoice) => Promise<void>;
  startRun: () => void;
  pushThinking: (msg: string) => void;
  applyInference: (inf: FinalPack['inference']) => void;
  applyReview: (rev: Review) => void;
  applyFinal: (pack: FinalPack) => void;
  applyCpmAlternatives: (alts: any[], genId?: string, extra?: { cpm_status?: string; cpm_blocked_reason?: string }) => void;
  setHardStop: (data?: SseData) => void;
  /** 写入语境澄清载荷；带实质载荷时同步解除 running，空载荷仅清场且不触碰 phase。 */
  setClarify: (data: SseData) => void;
  setConfirmMeta: (state: string, version: number) => void;
  setPhase: (p: Phase) => void;
  setError: (msg: string | null) => void;
  setLowAck: (v: boolean) => void;
  setRiskAckChecked: (v: boolean) => void;
  setChallengeRequested: (data: { challenge: string; band?: import('../types/api').ReviewBand; review_version?: number }) => void;
  setChallengeReplied: (data: {
    challenge_reply?: import('../types/api').ChallengeReply | null;
    challenge_status?: import('../types/api').ChallengeStatus;
    challenge_result?: import('../types/api').ChallengeResult;
    challenge_result_reason?: string;
  }) => void;
  finishArchive: (withRisk: boolean) => boolean;
  reset: () => void;

  // 分析上下文与导航控制（WP-R1）
  encounterContext: EncounterContext;
  encounterNavBusy: boolean;
  requestEncounter: (target: EncounterTarget) => Promise<SwitchResult>;
  /** 保存失败后经操作者二次确认，显式放弃现场并重走导航 */
  abandonAndSwitch: (target: EncounterTarget, opts: { confirmed: boolean }) => Promise<SwitchResult>;
  setEncounterStage: (stage: 'entry' | 'collect' | 'verify' | 'analyze') => void;
  setFollowUpSessionId: (sid: string | null) => void;
  /** 第三步入口区完成会话准入后，直接进入第四步；不重走 first_visit 导航。 */
  enterFollowUpSession: (input: {
    profileId: string; sourceEpisodeId: string; sourceWorkflowId: string;
    feedbackSessionId: string; roundIndex?: number | null; profileInput?: Partial<PatientProfileInput>;
  }) => void;
}

/** 快照读写所需的 state 视图（导出供单测构造最小状态，不引入第二套类型） */
export type WorkbenchSnapshotSource = WorkbenchState;

export type SnapshotContinuation = ActiveEncounterSnapshot & { pendingFollowUpCommands?: WorkbenchState['pendingFollowUpCommands']; reviewRetryContext?: WorkbenchState['reviewRetryContext']; confirmUncertain?: boolean; inputRevision?: number; frozenRevision?: number | null };

export type PendingRun = {
  scope: AnalysisScope; commandId: string; epoch: number; workflowId: string; inputRevision: number;
  profileId: WorkbenchState['profileId']; episodeId: WorkbenchState['episodeId']; promote?: Partial<WorkbenchState>;
};
