import type { QuickSensations, SafetyScreen, TemporalOverride, TimeProcess } from '../../api/intake';
// 工作台 UI 与动态四诊核心数据类型契约
//           《2026-09-20-工作台第二轮修复SPEC》§4（装配）、§5（布局）、§6（状态）

import type { DosageFormOptionModel } from '../../types/api';
import type { IntakeFact, SupplementQuestion } from '../../api/intake';

export interface PatientProfileInput {
  name: string;
  gender: 'male' | 'female' | 'unknown';
  age: number | '';
  phone: string;
  chronicDiseases: string[];
  allergies: string[];
  surgeryHistory: 'none' | 'has' | 'uncollected';
  surgeryDetail?: string;
  menstrualStatus?: string;
  pregnancyStatus?: string;
  lactationStatus?: string;
}

export interface DiseaseAnchor {
  diseaseId: string;
  groupId: string;
  plainLabel: string;
  /** 历史字段名。当前值只允许中医病名，不得含证候、病机、治法或方剂。 */
  tcmLabel?: string;
  diseaseName?: string | null;
}

export type CandidateFactStatus = 'candidate' | 'confirmed' | 'discarded';

/** 候选事实类别：present 当前存在 / resolved 明确已缓解 / unclear 尚未明确 */
export type CandidateClass = 'present' | 'resolved' | 'unclear';

/** 装配状态机（第二轮修复 SPEC §4.10） */
export type AssemblyState = 'idle' | 'assembling' | 'ready' | 'fallback' | 'failed';

/** 工作面时效状态（第二轮修复 SPEC §6） */
export type WorkSurfaceStatus = 'fresh' | 'stale';

export interface CandidateFactItem {
  candidateId: string;
  factKey: string;
  factVal: string;
  status: CandidateFactStatus;
  source: 'rule_candidate' | 'agent_normalized';
  originLabel?: string;
  archetypeId?: string;
  /** 装配端带回的类别；resolved 只能来自档案本人明确陈述 */
  candidateClass?: CandidateClass;
  /** 档案本人自述原文片段（resolved 类的佐证） */
  evidenceSnippet?: string;
}

export interface AssemblyOption {
  optionId: string;
  label: string;
  factKey: string;
  factVal: string;
}

export interface AssemblyArchetype {
  archetypeId: string;
  question: string;
  options: AssemblyOption[];
  tier: 'S_ARCHETYPE' | 'A_MAIN' | 'B_OBJECTIVE' | 'C_DETAIL';
  weight: number;
  evidenceRef?: string | null;
}

/** 可见性谓词：父问题已选任一指定选项时才显示。 */
export interface VisibleWhen {
  questionId: string;
  optionIds: string[];
}

/** 统一问题 Schema：静态与 JIT 共用的唯一问集条目（ui_assembly.v2）。 */
export interface AssemblyQuestion {
  questionId: string;
  kind: 'single_choice' | 'multi_choice' | 'visual_choice' | 'text';
  role: 'fast_track' | 'differentiation' | 'four_diagnostic' | 'safety' | 'followup_outcome';
  tier: 'S_ARCHETYPE' | 'A_MAIN' | 'B_OBJECTIVE' | 'C_DETAIL';
  text: string;
  reason: string;
  /** 只表示采集完整度贡献，禁止用作命中率、置信度或证型概率。 */
  weight: number;
  routeEffect: 'verify' | 'verify_and_differentiate' | 'full';
  evidenceRef?: string | null;
  options: AssemblyOption[];
  allowUnknown: boolean;
  allowUnobserved: boolean;
  required: boolean;
  visibleWhen?: VisibleWhen | null;
}

export interface ClinicalContextModel {
  stageLabel: string;
  primaryFocus: string;
  focusDimensions: string[];
  prunedDimensions: string[];
  clinicalDirectionHint: string;
}

export interface AssemblyCandidateFact {
  factKey: string;
  factVal: string;
  candidateClass: CandidateClass;
  evidenceSnippet?: string;
}

/** UIAssemblyResult（第二轮修复 SPEC §4.4） */
export interface AssemblyResultModel {
  anchorRelation: 'consistent' | 'supplementary' | 'stage_changed' | 'divergent' | 'insufficient';
  relationNote: string;
  currentClinicalContext: ClinicalContextModel;
  archetypes: AssemblyArchetype[];
  questions: AssemblyQuestion[];
  candidateFacts: AssemblyCandidateFact[];
  ruleVersion: string;
  modelRef?: Record<string, string>;
}

/** 折叠态栅格中栏 : 右栏的 fr 权重（定案 6:4） */
export interface FoldedSplit {
  center: number;
  artifact: number;
}

/** 布局运行时配置（唯一事实源：config/clinical/genui-runtime.json，经 /system/clinical-runtime 下发） */
export interface LayoutConfig {
  railDefaultPx: number;
  railMinPx: number;
  railMaxPx: number;
  artifactDefaultPx: number;
  artifactMinPx: number;
  artifactMaxPx: number;
  handlePx: number;
  centerMinByStep: { 1: number; 2: number; 3: number };  totalWidthConstraint: boolean;
  /** 折叠态图标栏宽度：layout.narrow_breakpoints.rail_icon_bar_px */
  railIconBarPx: number;
  /** 旧配置兼容字段；U1 主栅格只消费左右栏像素宽度。 */
  foldedSplit: FoldedSplit;
}

/**
 * 待决断推演草稿索引条目（R3-1 §2.3.3）。
 * 只存摘要，不承载事实集合；用于左栏草稿架展示与一键召回。
 */
export interface PendingDraftSummary {
  workflowId: string;
  profileId: string | null;
  episodeId: string | null;
  patientName: string;
  chiefComplaint: string;
  anchorLabel: string;
  prescriptionName: string;
  suggestedDoses: number | null;
  step: 1 | 2 | 3 | 4;
  updatedAt: number;
}

/**
 * 活跃分析快照（R3-1 §2.3.1 持久化白名单）。
 * 瞬态字段（thinking / connection / error / clarify / hardStop / temporaryDrafts /
 * lowAckChecked / archivedWithRisk / assemblyToken / draft / entryChips / agents）
 * 一律不进入本结构。
 */
export interface ActiveEncounterSnapshot {
  schemaVersion: number;
  savedAt: number;
  workflowId: string;
  encounterKind?: 'first_visit' | 'follow_up';
  profileId: string | null;
  episodeId: string | null;
  roundIndex?: number | null;
  step: 1 | 2 | 3 | 4;
  maxReachedStep?: number;
  profileInput: PatientProfileInput;
  anchor: DiseaseAnchor | null;
  chiefComplaint: string;
  confirmedFacts: Record<string, ConfirmedFactItem>;
  quickSensations?: QuickSensations | null;
  temporalOverride?: TemporalOverride | null;
  safetyScreen?: SafetyScreen;
  timeProcess?: TimeProcess | null;
  captureCurrent?: IntakeFact[];
  captureHistory?: IntakeFact[];
  intakeRef?: string | null;
  supplementDeadlineMs?: number;
  supplementState?: 'idle' | 'pending' | 'success' | 'empty' | 'failed' | 'invalidated';
  supplementQuestions?: SupplementQuestion[];
  supplementError?: string | null;
  candidateFacts: CandidateFactItem[];
  /** 旧版快照可能携带补问回答：只读兼容，不再写入或恢复 */
  followupAnswers?: Record<string, unknown>;
  result: unknown | null;
  review: unknown | null;
  decision: string | null;
  confirmMeta: { state: string; version: number } | null;
  backendDraft?: { draftId: string; stateVersion: number; savedAt: number; generationId: string | null } | null;
  phase: string;
  awaitingState: string | null;
  assemblyState: AssemblyState;
  assemblyPath: 'A_STATIC_RULE' | 'B_LLM_JIT' | null;
  assemblyArchetypes: AssemblyArchetype[];
  /** v2 统一问集：旧快照缺省时按空集处理 */
  assemblyQuestions?: AssemblyQuestion[];
  currentClinicalContext: ClinicalContextModel | null;
  anchorRelation: string | null;
  generationId: string | null;
  /** P1 快照 v4：仅用于诊断与序列播种，不作恢复准入判据 */
  navigationEpoch?: number;
  encounterContext?: EncounterContext;
  pendingOperation?: PendingOperationRef | null;
  temporaryDrafts?: TemporaryDraft[];
}

/** 明确待续操作引用；不承载档案本人内容或令牌 */
export interface PendingOperationRef {
  kind: 'confirm' | 'save_draft' | 'follow_up_admission' | 'profile_create';
  commandId: string | null;
  workflowId: string | null;
  createdAt: number;
}

// ---- 分析上下文与导航目标契约（WP-R0/R1）----
export type EncounterContext =
  | { kind: 'first_visit'; workflowId: string }
  | {
      kind: 'follow_up';
      profileId: string;
      sourceEpisodeId: string | null;
      sourceWorkflowId?: string | null;
      feedbackSessionId: string | null;
      stage: 'entry' | 'collect' | 'verify' | 'analyze';
      workflowId: string | null;
    };

/** 独立查看引用：不改变活动分析身份，不携带业务命令。 */
export interface RecordSelection {
  profileId: string;
  profileInput: Partial<PatientProfileInput>;
  workflowId?: string;
  episodeId?: string;
  tab: 'current' | 'history';
  selectionId: number;
}

export interface ProfileEncounterRecord {
  workflowId: string;
  snapshot: ActiveEncounterSnapshot;
  closed: boolean;
  source: 'active' | 'local';
}

export type EncounterTarget =
  | { kind: 'select_profile'; profileId: string; profileInput?: Partial<PatientProfileInput> }
  | { kind: 'new_encounter'; profileId: string | null; profileInput?: Partial<PatientProfileInput> }
  | {
      kind: 'resume_draft';
      workflowId: string;
      profileId: string;
      episodeId: string;
      /** 回执三元组：由纯读 inspect 取得，只写入 lastNavTarget 供诊断，不参与水合 */
      draftId: string;
      stateVersion: number;
      generationId: string | null;
    }
  | { kind: 'start_follow_up'; profileId: string; sourceEpisodeId: string | null; sourceWorkflowId?: string | null; profileInput?: Partial<PatientProfileInput> }
  | { kind: 'first_visit'; profileId: string | null; profileInput?: Partial<PatientProfileInput> }
  | { kind: 'follow_up'; profileId: string; sourceEpisodeId: string | null; sourceWorkflowId?: string | null; profileInput?: Partial<PatientProfileInput> };

export type SwitchResult = {
  status: 'opened' | 'unchanged' | 'blocked' | 'cancelled';
  reason: 'none' | 'busy' | 'save_failed' | 'scope_unavailable';
  /** 原现场恢复沿用原 workflowId；仅明确新建分析才分配新身份。 */
  workflowId?: string | null;
};

/**
 * 草稿索引条目 = 摘要 + 完整快照。
 *
 * 摘要字段（§2.3.3 声明的形状）用于草稿架展示；`snapshot` 为**附加扩展**：
 * 只存摘要将导致非当前草稿无法召回，界面就会出现「显示了条目却点不开」的
 * 虚假能力（违反「拒绝虚假 UI」）。仍然只有四个存储键，键内形状为超集。
 */
export interface PendingDraftRecord extends PendingDraftSummary {
  snapshot: ActiveEncounterSnapshot;
}

export interface ConfirmedFactItem {
  factKey: string;
  factVal: string;
  status: 'observed' | 'denied' | 'unknown' | 'unobserved';
  source: 'operator_input' | 'operator_confirmed' | 'imported_record' | 'unknown_declared';
  declared: boolean;
}

export interface ArchetypeCard {
  archetypeId: string;
  plainLabel: string;
  tcmLabel: string;
  evidenceRef?: string;
  weight: number;
  tier: 'S_ARCHETYPE' | 'A_MAIN' | 'B_OBJECTIVE' | 'C_DETAIL' | 'ZERO_UNCHECKED';
  candidateFacts: Array<{ factKey: string; factVal: string }>;
  confirmRequired?: string[];
  mutexGroup?: string;
}

export interface GenUIOption {
  optionId: string;
  label: string;
  subLabel?: string;
  weight: number;
  tier: 'S_ARCHETYPE' | 'A_MAIN' | 'B_OBJECTIVE' | 'C_DETAIL' | 'ZERO_UNCHECKED';
  factKey: string;
  factVal: string;
  mutexGroup?: string;
}

export interface GenUIOptionGroup {
  groupId: string;
  dimension: string;
  label: string;
  options: GenUIOption[];
  required?: boolean;
}

export interface TemporaryDraft {
  draftId: string;
  timestamp: number;
  profileInput: PatientProfileInput;
  anchor: DiseaseAnchor | null;
  chiefComplaint: string;
  step: 1 | 2 | 3 | 4;
  confirmedFacts: Record<string, ConfirmedFactItem>;
  /** P1: 冻结时的作用域；旧数据缺失表示作用域不可证明，不自动跨档案应用 */
  profileId?: string | null;
  episodeId?: string | null;
  workflowId?: string | null;
}

export interface EvidenceCompletenessState {
  score: number;
  guideLine: number;
  reached: boolean;
  segment: '信息偏少' | '接近充分' | '核心信息较充分';
  recordedCount: number;
  pillars: { label: string; score: number; max: number }[];
  missingSuggestions: string[];
}

/**
 * 右栏研析对话消息（R3-5 骨架阶段）。
 * 硬约束：不产生独立可执行方剂；骨架阶段仅存活于当前前后端会话内，
 * 不属于 R3-1 持久化白名单，也不写入 L3 账本。
 */
export interface ConsultMessage {
  messageId: string;
  role: 'operator' | 'agent';
  text: string;
  references: string[];
  createdAt: number;
  /**
   * 现实约束承接句（2026-10-23 SPEC §4.2）：仅 agent 消息携带。
   * 与正文分离呈现，避免被长文淹没——操作者第一眼要看到「我的限制被理解了」。
   */
  conditionAcknowledged?: string;
  /**
   * 剂型等效替代候选（2026-10-23 SPEC §4.2）：同一治法换剂型，不是另立新方。
   * 按 priority 升序，1 为首选。
   */
  dosageFormOptions?: DosageFormOptionModel[];
}
