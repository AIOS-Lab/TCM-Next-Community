// 后端待确认草稿与弃用、调整 API（2026-09-21 SPEC §4 / §3.3 / §6）。
//
// 契约要点：
// - 保存携带 command_id（幂等）+ expected_version（防陈旧覆盖）+ generation_id（代次守卫）；
// - 409 state_conflict / 404 not_found / 422 validation_failed / 503 persistence_failed
//   由响应体 result 字段区分，不在此抛异常（client.ts 双表达约定）；
// - 调整（adjust）是长模型调用，超时对齐推演命令（最多 2 轮推理 + 2 轮审核）。
import { apiGet, apiPost, COMMAND_TIMEOUT_MS, CONFIRM_TIMEOUT_MS } from '../lib/client';
import { genId } from '../lib/id';
import type { FinalPack } from '../types/api';

export interface PendingDraft {
  schema_version: string;
  draft_id: string;
  profile_id: string;
  episode_id: string;
  workflow_id: string;
  round_index?: number | null;
  sealed?: boolean;
  archived_state?: 'ARCHIVED_READONLY' | null;
  analysis_input?: { input_snapshot_id: string; input_digest: string };
  status: string;
  state_version: number;
  awaiting_state?: string;
  generation_id?: string | null;
  saved_at: number;
  recommendation_generated_at?: number | null;
  facts: {
    observed: Record<string, unknown>;
    denied: Record<string, unknown>;
    unknown: Record<string, unknown>;
    unobserved: string[];
    candidate?: unknown[];
  };
  profile_snapshot?: Record<string, unknown>;
  encounter_type?: 'first_visit' | 'follow_up' | string | null;
  /** 复诊草稿恢复所需的会话句柄；服务端按 workflow 解析，缺失表示该草稿无对应会话。 */
  feedback_session_id?: string | null;
  chief_complaint?: string;
  anchor?: Record<string, unknown> | null;
  inference: Record<string, unknown>;
  cpm_alternatives?: FinalPack['cpm_alternatives'];
  cpm_status?: FinalPack['cpm_status'];
  review: Record<string, unknown>;
  decision?: string | null;
  context_envelope?: Record<string, unknown>;
  consult_context?: {
    messages?: Array<{
      message_id: string;
      role: 'operator' | 'agent';
      text: string;
      references?: string[];
      created_at?: number;
    }>;
    last_context_version?: string | null;
  };
  /** 交流中浮现的待确认事实候选（§6.3）：确认前不入信封，随草稿持久化 */
  candidate_facts?: Array<{
    fact_key: string;
    fact_val: string;
    basis?: string;
    status?: string;
  }>;
}

export type DraftOpResult =
  | 'accepted'
  | 'idempotent_replay'
  | 'discarded'
  | 'restored'
  | 'no_active_draft'
  | 'state_conflict'
  | 'not_found'
  | 'validation_failed'
  | 'persistence_failed'
  | 'adjusted'
  | 'confirmed';

export interface DraftOpResponse {
  result: DraftOpResult;
  message?: string;
  violations?: string[];
  draft_id?: string;
  version?: number;
  state?: string;
  generation_id?: string | null;
  saved_at?: number;
  draft?: PendingDraft;
  /** P3：保存成功回执（不落盘，仅响应体） */
  receipt?: DraftReceipt;
  /** P3：错误分流码（draft_read_failed / draft_receipt_mismatch 等） */
  error?: { code: string };
}

// ---- P3 草稿纯读与显式恢复（《2026-11-13-P3草稿生命周期字段级专项合同》§3.2/§3.3）----
//
// 契约要点：
// - `inspectDraft` 是纯读：零水合、零写、零取锁；精确 404 → status:'absent'；
// - `restoreDraftExplicit` 是唯一水合入口：必须持回执三元组，非纯净会话一律拒绝；
// - 两函数**永不抛错**：超时、网络异常、{__raw__}、result 不在枚举、成功响应
//   schema_version 不匹配，统一合成 `unverifiable_response`，调用方无需 try/catch。

export const DRAFT_INSPECT_SCHEMA = 'draft_inspect.v1';
export const DRAFT_RESTORE_SCHEMA = 'draft_restore.v1';
export const DRAFT_RECEIPT_SCHEMA = 'draft_receipt.v1';

export interface DraftReceipt {
  schema_version: typeof DRAFT_RECEIPT_SCHEMA;
  draft_id: string;
  state_version: number;
  generation_id: string | null;
  saved_at: number;
  recommendation_generated_at?: number | null;
  status: string;
  awaiting_state: string;
  review_status: string;
  scope: { profile_id: string; episode_id: string; workflow_id: string | null };
}

export type DraftBlockReason =
  | 'invalid_draft_status'
  | 'invalid_receipt'
  | 'deleting'
  | null;

export interface InspectDraftResponse {
  result: 'inspected' | 'validation_failed' | 'persistence_failed' | 'unverifiable_response';
  schema_version?: typeof DRAFT_INSPECT_SCHEMA;
  status?: 'present' | 'absent';
  scope?: { profile_id: string; episode_id: string };
  draft?: PendingDraft | null;
  receipt?: DraftReceipt | null;
  recommendation_generated_at?: number | null;
  restorable?: boolean;
  block_reason?: DraftBlockReason;
  delete_status_known?: boolean;
  violations?: string[];
  error?: { code: string };
}

/** 「重新查看」按钮显示集合：三张分支表、§6.4 与测试的唯一权威判定。 */
export const REINSPECT_CODES: ReadonlySet<string> = new Set([
  'draft_receipt_mismatch',
  'draft_read_failed',
  'draft_corrupt',
  'draft_shape_invalid',
]);

const INSPECT_RESULTS = new Set([
  'inspected',
  'validation_failed',
  'persistence_failed',
  'unverifiable_response',
]);

const RESTORE_RESULTS = new Set([
  'restored',
  'idempotent_replay',
  'validation_failed',
  'command_conflict',
  'state_conflict',
  'persistence_failed',
  'not_found',
  'unverifiable_response',
]);

export type RestoreDraftResponse = {
  result: 'restored' | 'idempotent_replay' | 'validation_failed' | 'command_conflict'
    | 'state_conflict' | 'persistence_failed' | 'not_found' | 'unverifiable_response';
  schema_version?: typeof DRAFT_RESTORE_SCHEMA;
  draft?: PendingDraft;
  receipt?: DraftReceipt;
  hydrated?: boolean;
  session_state?: string;
  session_version?: number;
  workflow_id?: string;
  message?: string;
  violations?: string[];
  error?: { code: string };
  actual?: { draft_id?: string | null; state_version?: number | null; generation_id?: string | null };
  expected?: { draft_id?: string | null; state_version?: number | null; generation_id?: string | null };
  actual_state?: string;
  actual_version?: number;
  actual_status?: string | null;
};

const UNVERIFIABLE_INSPECT: InspectDraftResponse = {
  result: 'unverifiable_response',
  error: { code: 'unverifiable_response' },
};

const UNVERIFIABLE_RESTORE: RestoreDraftResponse = {
  result: 'unverifiable_response',
  error: { code: 'unverifiable_response' },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function inspectDraft(
  profileId: string,
  episodeId: string,
): Promise<InspectDraftResponse> {
  try {
    const qs = new URLSearchParams({ profile_id: profileId, episode_id: episodeId });
    const resp = await apiGet<InspectDraftResponse>(
      `/workbench/draft/inspect?${qs.toString()}`,
      CONFIRM_TIMEOUT_MS,
    );
    if (!isPlainObject(resp) || '__raw__' in resp) return UNVERIFIABLE_INSPECT;
    if (typeof resp.result !== 'string' || !INSPECT_RESULTS.has(resp.result)) {
      return UNVERIFIABLE_INSPECT;
    }
    // 只有 inspected 才要求 schema 标识；失败响应不携带 schema_version，不得据此判不可验证
    if (resp.result === 'inspected' && resp.schema_version !== DRAFT_INSPECT_SCHEMA) {
      return UNVERIFIABLE_INSPECT;
    }
    return resp;
  } catch {
    return UNVERIFIABLE_INSPECT;
  }
}

export interface RestoreDraftArgs {
  commandId: string;
  workflowId: string;
  profileId: string;
  episodeId: string;
  expectedDraftId: string;
  expectedStateVersion: number;
  expectedGenerationId: string | null;
}

export async function restoreDraftExplicit(
  args: RestoreDraftArgs,
): Promise<RestoreDraftResponse> {
  try {
    const resp = await apiPost<RestoreDraftResponse>(
      '/workbench/draft/restore',
      {
        // camelCase → snake_case 逐字段显式映射（禁止 spread，防止多带字段触发 422）
        command_id: args.commandId,
        workflow_id: args.workflowId,
        profile_id: args.profileId,
        episode_id: args.episodeId,
        expected_draft_id: args.expectedDraftId,
        expected_state_version: args.expectedStateVersion,
        expected_generation_id: args.expectedGenerationId,
      },
      CONFIRM_TIMEOUT_MS,
    );
    if (!isPlainObject(resp) || '__raw__' in resp) return UNVERIFIABLE_RESTORE;
    if (typeof resp.result !== 'string' || !RESTORE_RESULTS.has(resp.result)) {
      return UNVERIFIABLE_RESTORE;
    }
    if (
      (resp.result === 'restored' || resp.result === 'idempotent_replay')
      && resp.schema_version !== DRAFT_RESTORE_SCHEMA
    ) {
      return UNVERIFIABLE_RESTORE;
    }
    return resp;
  } catch {
    return UNVERIFIABLE_RESTORE;
  }
}

export interface SaveDraftArgs {
  workflowId: string;
  profileId: string;
  episodeId: string;
  expectedState: string;
  expectedVersion: number;
  generationId?: string | null;
  draftId?: string | null;
  profileSnapshot?: Record<string, unknown>;
  chiefComplaint?: string;
  anchor?: Record<string, unknown> | null;
  /** 页面当前已展示的推演结果；用于首次自动草稿化或服务重启后的补存 */
  currentResult?: Record<string, unknown> | null;
  /** 重试同一保存时复用 command_id，命中服务端幂等重放 */
  commandId?: string;
}

export function saveDraft(args: SaveDraftArgs): Promise<DraftOpResponse> {
  return apiPost<DraftOpResponse>(
    '/workbench/draft/save',
    {
      command_id: args.commandId ?? genId('cmd'),
      workflow_id: args.workflowId,
      profile_id: args.profileId,
      episode_id: args.episodeId,
      expected_state: args.expectedState,
      expected_version: args.expectedVersion,
      generation_id: args.generationId ?? null,
      draft_id: args.draftId ?? null,
      profile_snapshot: args.profileSnapshot ?? {},
      chief_complaint: args.chiefComplaint ?? '',
      anchor: args.anchor ?? null,
      current_result: args.currentResult ?? null,
    },
    CONFIRM_TIMEOUT_MS,
  );
}

export interface DiscardArgs {
  workflowId: string;
  profileId: string;
  episodeId: string;
  expectedState: string;
  expectedVersion: number;
  expectedDraftId: string;
  generationId: string | null;
  commandId?: string;
}

export function discardCommand(args: DiscardArgs): Promise<DraftOpResponse> {
  return apiPost<DraftOpResponse>(
    '/workbench/discard',
    {
      command_id: args.commandId ?? genId('cmd'),
      workflow_id: args.workflowId,
      profile_id: args.profileId,
      episode_id: args.episodeId,
      expected_state: args.expectedState,
      expected_version: args.expectedVersion,
      expected_draft_id: args.expectedDraftId,
      expected_generation_id: args.generationId,
      generation_id: args.generationId,
    },
    CONFIRM_TIMEOUT_MS,
  );
}

// ---- 交流候选事实确认（2026-09-21 SPEC §6.3，全自动落点）----

export type FactDecision = 'observed' | 'denied' | 'unknown' | 'discard';

export interface FactDecisionItem {
  fact_key: string;
  fact_val: string;
  decision: FactDecision;
}

export interface ConfirmFactsArgs {
  workflowId: string;
  profileId: string;
  episodeId: string;
  expectedVersion: number;
  generationId?: string | null;
  decisions: FactDecisionItem[];
  commandId?: string;
  /** 页面当前已展示的推演结果；用于首次自动草稿化或服务重启后的自愈 */
  currentResult?: Record<string, unknown> | null;
}

export interface ConfirmFactsResponse {
  result: DraftOpResult;
  confirmed_count?: number;
  discarded_count?: number;
  facts?: {
    observed: Record<string, unknown>;
    denied: Record<string, unknown>;
    unknown: Record<string, unknown>;
    unobserved: string[];
  };
  /** 服务端自动组装的调整摘要：前端可直接一步提交重推（无需操作者自己写理由） */
  adjust_summary_suggestion?: string;
  draft_id?: string;
  version?: number;
  generation_id?: string | null;
  draft_persisted?: boolean;
  state?: string;
  message?: string;
  violations?: string[];
}

export function confirmFacts(args: ConfirmFactsArgs): Promise<ConfirmFactsResponse> {
  return apiPost<ConfirmFactsResponse>(
    '/workbench/facts/confirm',
    {
      command_id: args.commandId ?? genId('fcmd'),
      workflow_id: args.workflowId,
      profile_id: args.profileId,
      episode_id: args.episodeId,
      expected_version: args.expectedVersion,
      generation_id: args.generationId ?? null,
      decisions: args.decisions,
      current_result: args.currentResult ?? null,
    },
    CONFIRM_TIMEOUT_MS,
  );
}

// ---- 根据交流调整方剂（SPEC §6）----

export interface AdjustDiff {
  syndrome_changed?: { old?: string; new?: string };
  treatment_changed?: { old?: string; new?: string };
  herbs_added?: string[];
  herbs_removed?: string[];
  dose_changes?: Array<{ herb: string; old?: string; new?: string }>;
  suggested_doses_changed?: { old?: number; new?: number };
  review_decision_changed?: { old?: string; new?: string };
  unadopted_notes?: string[];
  [k: string]: unknown;
}

export interface AdjustResponse extends DraftOpResponse {
  result: DraftOpResult;
  command_id?: string;
  operation_kind?: string;
  diff?: AdjustDiff;
  draft_persisted?: boolean;
  /** 调整成功时携带完整新结果包（inference/review/fact_layers/adjust_diff 等） */
  final_pack?: Record<string, unknown>;
  seat?: string;
  category?: string;
  reason?: string;
}

export interface AdjustArgs {
  workflowId: string;
  profileId: string;
  episodeId: string;
  draftId?: string | null;
  generationId?: string | null;
  /** 操作者编辑并确认后的调整摘要（必填） */
  adjustSummary: string;
  commandId?: string;
}

export function adjustCommand(args: AdjustArgs): Promise<AdjustResponse> {
  return apiPost<AdjustResponse>(
    '/workbench/adjust',
    {
      command_id: args.commandId ?? genId('cmd'),
      workflow_id: args.workflowId,
      profile_id: args.profileId,
      episode_id: args.episodeId,
      draft_id: args.draftId ?? null,
      generation_id: args.generationId ?? null,
      adjust_summary: args.adjustSummary,
    },
    COMMAND_TIMEOUT_MS,
  );
}
