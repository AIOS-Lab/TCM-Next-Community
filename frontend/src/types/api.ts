import type { IntakeFact, SafetyScreen, TimeProcess } from '../api/intake';
// TCM-Next 前端领域类型
// 解析策略：全部字段为可选，缺字段不崩、未知字段忽略（后端 data 字段会随 Phase B 演进）。
// 取值以后端真实契约为准（见 Docs/04_技术规格/...SPEC.md 第 11 节）。

export type Decision = 'pass' | 'retry' | 'low_confidence' | 'hard_stop' | 'soft_risk';
export type CommandResult =
  | 'accepted'
  | 'rejected'
  | 'idempotent_replay'
  | 'state_conflict'
  | 'validation_failed'
  | 'persistence_failed'
  | 'model_failed';

export interface Herb {
  name?: string;
  herb?: string;
  dose_han?: string;
  dose_gram?: number | null;
  processing?: string | null;
  decoction_method?: string | null;
  dose_original?: { raw_quantity_text: string | null; value: number | null; unit: string | null } | null;
  conversion?: { status: 'native_gram' | 'converted' | 'preserved_raw' | 'legacy_unknown'; basis: string | null; rule_version: string | null; source: string | null } | null;
  role?: string;
  [k: string]: unknown;
}

export interface DerivationInfo {
  path?: 'cited' | 'modified' | 'inferred' | string;
  base_formula?: string;
  basis_refs?: string[];
  rationale?: string;
  change_summary?: string[];
  [k: string]: unknown;
}

export interface CPMAlternativeItem {
  product_id?: string;
  product_name: string;
  form: string;
  efficacy?: string;
  source?: string;
  evidence_status?: string;
  priority?: number;
  overlap_herbs?: string[];
  composition_herbs?: string[];
  /** 风险提示：含辛温/温燥/峻烈药味且与本证相悖时给出，须操作者权衡 */
  risk_notes?: string[];
  usage_spec?: string;
  contraindications?: string;
  precautions?: string;
}

export interface Inference {
  round?: number;
  syndrome?: string;
  reasoning_summary?: string;
  pathogenesis?: string;
  treatment_principle?: string;
  prescription_name?: string;
  herbs?: Herb[];
  suggested_doses?: number;
  dose_rationale?: string;
  decoction_instructions?: string;
  knowledge_refs?: string[];
  derivation?: DerivationInfo;
  /** 伴生推荐中成药平替建议（Route B，由 7,505 国家标准库匹配） */
  cpm_alternatives?: CPMAlternativeItem[];
  cpm_status?: string | null;
  [k: string]: unknown;
}

export type ReviewBand = 'green' | 'amber' | 'red';
export type ChallengeStance = 'maintain' | 'narrow' | 'unable';
export type ChallengeStatus = 'not_applicable' | 'pending' | 'replied' | 'unavailable';
// 审核动作：解释性追问 / 明确驳回后重生成 / 硬门停止 / 无动作，四者互斥
export type ReviewAction = 'none' | 'challenge' | 'retry' | 'hard_stop';
// 反问结果：未反问不得写成反问失败
export type ChallengeResult =
  | 'not_applicable'
  | 'supported'
  | 'insufficient'
  | 'invalid'
  | 'unavailable';
export type CandidateDisposition = 'accept' | 'retry' | 'hard_stop';

export interface ChallengeReply {
  stance: ChallengeStance;
  rationale: string;
  proposed_changes?: string[];
  fact_refs?: string[];
  evidence_refs?: string[];
}

export interface ReviewIssue {
  id: string;
  issue_id?: string;
  kind: string;
  severity: 'warning' | 'correction' | 'hard' | string;
  target?: string;
  basis_refs?: string[];
  description: string;
  correction_request?: string;
  candidate_disposition?: CandidateDisposition;
}

export interface UncheckedItem {
  dimension: string;
  reason: string;
}

export interface Review {
  decision?: Decision;
  band?: ReviewBand;
  opinion?: string;
  readable_opinions?: string[];
  classical_note?: string;
  modern_note?: string;
  challenge?: string | null;
  review_version?: number;
  challenge_status?: ChallengeStatus;
  challenge_reply?: ChallengeReply | null;
  review_action?: ReviewAction;
  challenge_result?: ChallengeResult;
  challenge_result_reason?: string;
  candidate_disposition?: CandidateDisposition;
  issues?: ReviewIssue[];
  unchecked?: UncheckedItem[];
  objections?: string[];
  unresolved_conflicts?: string[];
  qc_id?: string;
  confidence_display?: string;
  [k: string]: unknown;
}

// /workbench/command 与 /workbench/stream 的 final_prescription 共用此结构
export interface FinalPack {
  timing?: AnalysisTiming;
  generation_id?: string;
  evidence?: EvidenceView;
  draft_persisted?: boolean;
  analysis_run?: RunSnapshot;
  inference?: Inference;
  review?: Review;
  /** 伴生推荐中成药平替建议（Route B，由 7,505 国家标准库匹配） */
  cpm_alternatives?: CPMAlternativeItem[];
  cpm_status?: string | null;
  fact_source?: string;
  awaiting_state?: string;
  context_envelope?: Record<string, unknown>;
  violations?: unknown[];
  stage?: string;
  [k: string]: unknown;
}

export interface StateConflict {
  expected_state?: string;
  actual_state?: string;
  expected_version?: number;
  actual_version?: number;
  reason?: string;
}

export interface CommandResponse {
  command_id: string;
  workflow_id: string;
  result: CommandResult;
  current_state: string;
  current_version: number;
  invocation_id?: string;
  message?: string;
  conflict?: StateConflict;
  data?: FinalPack;
  timestamp?: number;
}

export interface Profile {
  profile_id: string;
  name?: string;
  relationship_tag?: string;
  age?: number;
  gender?: string;
  constitution?: string;
  chronic_notes?: string;
  [k: string]: unknown;
}

export interface Episode {
  profile_id?: string;
  episode_id?: string;
  id?: string;
  chief_complaint?: string;
  encounter_type?: string;
  [k: string]: unknown;
}

export interface Health {
  status?: string;
  schema_version?: string;
  components?: Record<string, { status: string; reason_code?: string | null; repair_action?: string | null }>;
  sidecar?: { status: string; version?: string };
  openviking?: {
    status: string;
    healthy?: boolean;
    version?: string;
    auth_mode?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

// SSE 事件负载（宽松）
export interface SseData {
  [k: string]: unknown;
}

// ---- R3-5 就地研析（POST /workbench/consult）----
// 响应结构**刻意不含**方剂名、药味表、剂数、剂量与煎服法（SPEC §6.3 定案 D-2 硬约束）。
// 此处不定义任何方剂类字段，使越界字段在类型层面即不可表达。
export type ConsultResult =
  | 'discussed'
  | 'idempotent_replay'
  | 'validation_failed'
  | 'model_failed'
  | 'emergency_stop'
  | 'requires_clarification'
  | 'state_conflict';

export interface ConsultResponse {
  result: ConsultResult;
  /** 正常路径：研析编号与回复文本 */
  consult_id?: string;
  reply?: string;
  /**
   * 操作者现实约束的承接句（2026-10-23 SPEC §4.2）。
   * 用于首屏展示「我理解到你的限制是什么」，与正文分离避免被长文淹没。
   */
  condition_acknowledged?: string;
  /**
   * 剂型等效替代候选（2026-10-23 SPEC §4.2 / D-1）。
   * 语义：同一治法换剂型，不是另立新方；按 priority 升序，1 为首选。
   */
  dosage_form_options?: DosageFormOptionModel[];
  references?: string[];
  open_questions?: string[];
  caveats?: string[];
  /** 当前推演代次（§5.4 代次守卫口径）与活动草稿标识 */
  generation_id?: string | null;
  draft_id?: string | null;
  /**
   * 交流中浮现的**待确认**事实候选（2026-09-21 SPEC §6.3）。
   * 硬约束：候选不是事实——未确认前不得进入推理信封，也不改动当前方剂。
   */
  fact_candidates?: FactCandidateModel[];
  /** 非正常路径的如实信息（失败如实：绝不伪造 reply） */
  violations?: unknown[];
  message?: string;
  model_called?: boolean;
  seat?: string;
  category?: string;
  reason?: string;
  violation?: string;
  rule?: string;
  context_type?: string;
  options?: unknown[];
}

/** 剂型等效替代候选（同一治法换剂型，不是另立新方） */
export interface DosageFormOptionModel {
  product_name: string;
  form: string;
  efficacy_match: string;
  priority?: number;
  usage_spec?: string;
  /** 与当前待终审方重复的药味；非空时正文应已提示重复用药风险 */
  overlap_with_current?: string[];
  /** 避坑红线 */
  avoid_if?: string[];
  /** kb_verified | formula_derived | unverified */
  evidence_status?: string;
}

/** 候选事实（未确认前一律为 candidate 状态） */
export interface FactCandidateModel {
  fact_key: string;
  fact_val: string;
  basis?: string;
  status?: string;
}

export const asDecision = (v: unknown): Decision | null => {
  if (v === 'pass' || v === 'retry' || v === 'low_confidence' || v === 'hard_stop' || v === 'soft_risk') return v;
  return null;
};

// ---- 已归档方剂与历史病程摘要（SPEC §11.2 / sample_history_summary.v1）----
export interface EpisodeHistoryPrescriptionData {
  prescription_name: string;
  herbs: Array<{ name: string; dose_gram: number | null; role?: string }>;
  confirmed_doses: number | null;
  review_band: string | null;
}

export interface EpisodeHistoryPrescription {
  status: 'verified' | 'unavailable';
  reason: 'none' | 'unproven_link' | 'legacy_record_incomplete';
  data: EpisodeHistoryPrescriptionData | null;
}

export interface FirstVisitSnapshot {
  step1_intake: { quick_sensations?: import('../api/intake').QuickSensations | null; profile_snapshot: Record<string, unknown>; entry: Record<string, unknown> | null; chief_complaint: string; safety_screen: SafetyScreen; time_process: TimeProcess | null };
  intake_capture: { current: IntakeFact[]; history: IntakeFact[] };
}
export interface FollowUpSnapshot { execution_report: unknown; collection_answers: unknown[]; fixed_facts: unknown[]; last_surface: unknown }
export interface EpisodeHistoryEntry {
  timing?: AnalysisTiming;
  full_inference?: Inference;
  full_review?: Review;
  first_visit_snapshot?: FirstVisitSnapshot | null;
  follow_up_snapshot?: FollowUpSnapshot | null;
  round_index?: number | null;
  round_editable?: boolean;
  sealed?: boolean;
  archived_state?: 'ARCHIVED_READONLY' | null;
  workflow_id: string;
  recorded_at: number;
  confirmation_event_id: string;
  closure_event_id: string;
  archived_with_risk: boolean;
  prescription: EpisodeHistoryPrescription;
}

export interface EpisodeHistorySummaryResponse {
  schema_version: 'episode_history_summary.v1' | 'episode_history_summary.v2';
  profile_id: string;
  episode_id: string;
  chief_complaint: string;
  reference_status: 'archived' | 'unarchived';
  truncated: boolean;
  entries: EpisodeHistoryEntry[];
}


export type Stage = 'preflight' | 'retrieval' | 'reasoning' | 'review' | 'publish';
export type RunState = 'preflight' | 'retrieval' | 'reasoning' | 'reasoning_visible' | 'reviewing' | 'publishing' | 'retry_pending' | 'blocked' | 'ready' | 'cancelled' | 'failed_reasoning' | 'failed_review' | 'failed_other' | 'superseded';
export type EvidenceStatus = 'ok' | 'no_match' | 'unavailable' | 'failure';
export interface EvidenceItemView {
  id: string;
  source_type: string;
  title: string | null;
  locator: string | null;
  summary: string | null;
  excerpt: string | null;
  content?: string | null;
  content_sha256: string | null;
  exact_read: boolean;
}
export interface EvidenceView {
  status: EvidenceStatus;
  source_status: { classic: EvidenceStatus; formula: EvidenceStatus };
  knowledge_gap: boolean;
  items: EvidenceItemView[];
  duration_ms: number;
}
export interface InferenceView {
  round?: number;
  syndrome?: string;
  reasoning_summary?: string;
  pathogenesis?: string;
  treatment_principle?: string;
  prescription_name?: string;
  herbs?: Herb[];
  suggested_doses?: number | null;
  dose_rationale?: string;
  decoction_instructions?: string;
  knowledge_refs?: string[];
  derivation?: DerivationInfo;
  differentiation_narrative?: string;
  plan_action?: 'new_or_adjusted' | 'maintain_or_no_new';
  follow_up_branch?: string;
  branch_rationale?: string;
}
export type ReviewView = Omit<Review, 'qc_id'> & { review_version?: number; review_action?: ReviewAction; decision?: Decision };
export type RestoreRef = { run_id: string; generation: number; generation_id: string } | null;
export interface AnalysisScope { profile_id: string; episode_id: string; workflow_id: string }
export interface RoundDiscussionScope {
  key: string;
  workflowId: string;
  runId: string;
  generation: number;
  reasoningVersion: 1 | 2;
  reviewVersion: number;
}
export interface RetryRequest {
  review_version: number;
  reasoning_version: 1 | 2;
  retry_available: boolean;
  retry_reasons: string[];
  objections: string[];
  correction_requests: string[];
}
export interface AnalysisReady {
  timing?: AnalysisTiming;
  final_pack: FinalPack;
  confirm: {
    generation_id: string; reasoning_version: 1 | 2; review_version: number;
    current_state: string; current_version: number; input_snapshot_id: string;
    input_digest: string; risk_ack_required: boolean; risk_summary_version: string | null;
  };
}
export interface RunCancelled { cancelled_stage: Stage; restore: RestoreRef; cancel_command_id: string }
export interface RunFailed { stage: Stage; code: string; retry: 'reasoning' | 'review' | 'none'; restore: RestoreRef; preserved_reasoning: boolean }
export interface AnalysisTiming {
  reasoning_duration_ms?: number | null;
  review_duration_ms?: number | null;
  total_duration_ms?: number | null;
}
export interface RunSnapshot {
  reasoning_duration_ms?: number | null;
  review_duration_ms?: number | null;
  workflow_id: string; run_id: string; generation: number; command_id: string; seq: number;
  state: RunState; stage: Stage; started_at_ms: number; stage_started_at_ms: number;
  updated_at_ms: number; server_now_ms: number; evidence: EvidenceView | null;
  reasoning: { inference: InferenceView; reasoning_version: 1 | 2 } | null;
  review: Review | null; retry_request: RetryRequest | null; ready: AnalysisReady | null;
  restore: RestoreRef; cancelled: RunCancelled | null; failure: RunFailed | null;
  retry_resolution: 'pending' | 'kept' | 'regenerate' | 'exhausted' | null;
}
export const ANALYSIS_RUN_EVENTS = ['run_started', 'retrieval_started', 'evidence_ready', 'reasoning_started', 'reasoning_ready', 'review_started', 'review_ready', 'review_retry_requested', 'analysis_ready', 'run_cancelled', 'run_failed', 'run_snapshot'] as const;
export interface RunEvent {
  schema: 'workbench.analysis.v1'; event: typeof ANALYSIS_RUN_EVENTS[number];
  workflow_id: string; run_id: string; generation: number; command_id: string;
  seq: number; at_ms: number; payload: Record<string, unknown>;
}
