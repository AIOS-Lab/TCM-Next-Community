import { assertLiveTransport } from '../lib/demoIsolation';
import { profileQuotaMessage } from '../lib/client';
// 样品公开接口：新调用同时检查 HTTP 状态，令牌只保留在页面内存。
import { getBase, COMMAND_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, DELETION_TIMEOUT_MS, FEEDBACK_ACTION_TIMEOUT_MS } from '../lib/client';
export type { EpisodeHistoryEntry, EpisodeHistorySummaryResponse } from '../types/api';
import type { EpisodeHistorySummaryResponse } from '../types/api';
export class SampleApiError extends Error {
  constructor(public code: string, message: string, public status: number, public body?: unknown) { super(message); }
}
export interface Profile {
  profile_id: string; name: string; gender: 'male' | 'female' | 'unknown';
  age?: number | null; birth_year?: number | null; relationship_tag?: string | null; version: number;
  /** 毫秒时间；列表按更新时间、建立时间降序返回。 */
  created_at?: number | null;
  updated_at?: number | null;
  /** 后端档案生命周期状态；前端再叠加本机未完成草稿判定。 */
  archive_state?: 'unfinished' | 'archived';
}
export interface FeedbackMessage { message_id: string; role: 'operator' | 'ui_agent'; text: string; recorded_at: number }
export interface FeedbackCandidate {
  candidate_id: string; fact_key: string; value: unknown; status: 'candidate' | 'confirmed' | 'discarded';
  message_id: string; source_snippet: string;
}
export interface SourceEpisodeRevision {
  schema_version: 'source_episode_revision.v1';
  profile_id: string; episode_id: string; metadata_sha256: string;
}
export interface FeedbackSession {
  /** 旧记录缺字段不可据此补铸来源基准；无来源的新记录显式为 null。 */
  source_revision?: SourceEpisodeRevision | null;
  schema_version: 'feedback_session.v1' | 'feedback_session.v2'; identity_fingerprint: string; feedback_session_id: string;
  workflow_id: string; round_index?: number | null; profile_id: string | null; source_episode_id: string | null;
  source_note_id: string | null; target_episode_id: string | null; scope_choice: 'continue' | 'new_episode' | null;
  status: 'open' | 'collecting' | 'summary_ready' | 'frozen' | 'operator_completed' | 'promoted_to_analysis' | 'discarded';
  version: number; summary_version: number; messages: FeedbackMessage[]; candidate_changes: FeedbackCandidate[];
  summary?: { text: string; summary_version: number; generated_at: number } | null;
  execution_report: unknown; execution_report_message_id: string | null; execution_report_version: number | null;
  frozen_snapshot_id: string | null; run_id: string | null; created_at: number; updated_at: number;
  follow_up_stage?: 'baseline_review' | 'collecting' | 'final_review' | 'frozen' | 'promoted' | null;
  baseline_reference?: FollowUpReference | null;
  baseline_confirmation?: Record<string, unknown> | null;
  time_events?: OperatorTimeEvent[];
  collection_answers?: FollowUpAnswer[];
  collection_version?: number;
  last_surface?: FollowUpSurface | null;
  final_surface?: FollowUpSurface | null;
  final_review?: FollowUpFinalReview | null;
  final_review_version?: number;
}
export interface FollowUpReference {
  schema_version: 'follow_up_reference.v2';
  status: 'verified' | 'unavailable' | 'unarchived' | 'no_source';
  workflow_id?: string | null;
  syndrome?: string | null;
  prescription_name?: string | null;
  herbs?: Array<{ name?: string; dose_gram?: number | string | null; role?: string | null }> | null;
  confirmed_doses?: number | string | null;
  prescription?: Record<string, unknown> | null;
  cpm_status?: 'available' | 'unavailable' | null;
  cpm_recommendations?: Array<{
    name?: string | null; specification?: string | null; dosage?: string | null;
    frequency?: string | null; course?: string | null; relation?: string | null;
    adoption_status?: string | null; source_ref?: string | null;
  }> | null;
  recommendation_form?: 'formula' | 'cpm' | 'both' | 'unknown' | null;
  recommendation_generated_at?: number | null;
  suggested_course_days?: number | null;
  suggested_doses_text?: string | null;
  suggested_frequency_text?: string | null;
  [key: string]: unknown;
}
export type FollowUpReferenceV2 = FollowUpReference;
export interface FollowUpOption {
  option_id: string; label: string; binding_kind: 'fact' | 'execution' | 'goal';
  fact_key?: string | null; fact_val?: unknown; fact_status?: 'observed' | 'denied' | 'unknown' | null;
  execution_state?: string | null; goal?: string | null; allow_text?: boolean;
}
export interface FollowUpQuestion {
  question_id: string; kind: 'single_choice'; role: string; text: string; reason: string;
  /** 问题级题型（ADR-SUP-2026-11-20）；旧问题缺失时按 single 兼容。 */
  question_type?: 'single' | 'multi_select';
  fact_key?: string | null; options: FollowUpOption[]; allow_unknown?: boolean; allow_unobserved?: boolean;
}
/** 第三态选项：不确定 / 无法回答 / 未观察。与具体选项互斥。 */
export const isThirdStateOption = (option: FollowUpOption) =>
  option.binding_kind === 'fact' && option.fact_status === 'unknown'
  || (option.binding_kind as string) === 'unobserved';

/**
 * 多选中的排他选项：第三态，或唯一的「以上都没有」（denied）。
 * 服务端已限制多选最多一个否定选项，因此这里不会与「某症状的否定」混淆。
 */
export const isExclusiveOption = (option: FollowUpOption) =>
  isThirdStateOption(option) || (option.binding_kind === 'fact' && option.fact_status === 'denied');

export const isMultiSelect = (question: FollowUpQuestion) => question.question_type === 'multi_select';
export interface TimeProposal {
  proposal_id: string; kind: string; source_message_id: string; source_snippet: string;
  proposed_precision: 'second' | 'day' | 'unknown'; proposed_occurred_at?: number | null;
  proposed_local_date?: string | null; proposed_timezone_offset_minutes?: number | null;
  normalization: 'operator_confirmed_relative'; reason: string;
}
export interface OperatorTimeEvent {
  event_id: string; kind: 'execution_started' | 'execution_stopped' | 'execution_interrupted' |
    'symptom_occurred' | 'next_dose_planned';
  occurred_at: number | null; local_date: string | null; timezone_offset_minutes: number | null;
  precision: 'second' | 'day' | 'unknown'; source_text: string; source_message_id: string | null;
  origin?: 'prior_execution' | 'operator_message';
  normalization: 'operator_exact' | 'operator_confirmed_relative';
  confirmed_at: number; confirmed_by: 'operator'; proposal_id?: string | null;
}
export interface FollowUpAnswer {
  answer_id: string; question_id: string; generation_id: string;
  binding_kind: 'fact' | 'execution' | 'goal' | 'unobserved' | 'text';
  option_ids: string[]; execution_state?: string | null; fact_key?: string | null;
  fact_value?: unknown; fact_status?: 'observed' | 'denied' | 'unknown' | null;
  goal?: string | null; text?: string | null; answered_at: number; answered_by: 'operator';
}
export interface FollowUpSurface {
  schema_version: 'follow_up_surface.v2'; generation_id: string;
  surface_mode: 'collecting' | 'final_review'; session_version: number;
  questions: FollowUpQuestion[]; time_proposals: TimeProposal[]; candidate_changes: FeedbackCandidate[];
  summary?: { text: string } | null; text: string;
}
export interface FollowUpFinalReview {
  schema_version: 'follow_up_final_review.v1'; session_id: string; session_version: number;
  collection_version: number; final_review_version: number;
  blockers: { code: string; message: string }[]; warnings: unknown[]; ready_for_freeze: boolean;
}
export async function getFollowUpReference(profileId: string, episodeId: string, workflowId: string) {
  return sampleRequest<{ reference: FollowUpReference; reference_hash: string }>(
    `/profiles/${encodeURIComponent(profileId)}/episodes/${encodeURIComponent(episodeId)}/follow-up-reference?workflow_id=${encodeURIComponent(workflowId)}`,
    undefined, 'GET', true);
}
export async function createFollowUpSession(profileId: string, sourceEpisodeId: string, commandId: string = crypto.randomUUID()) {
  return sampleRequest<{ session: FeedbackSession; version: number }>('/feedback-sessions', {
    command_id: commandId, expected_version: 0, profile_id: profileId,
    source_episode_id: sourceEpisodeId, source_note_id: null,
  }, 'POST', true);
}
export interface PriorExecutionTime {
  occurred_at?: number | null;
  local_date?: string | null;
  timezone_offset_minutes?: number | null;
  precision: 'second' | 'day' | 'unknown';
  source_text?: string | null;
}
export interface LegacyPriorExecutionRequest {
  command_id: string;
  expected_version: number;
  workflow_id: string;
  medication_kind: 'main_formula' | 'cpm' | 'both' | 'other' | 'none' | 'unknown';
  actual_product_name?: string | null;
  adherence: 'as_prescribed' | 'partial' | 'not_as_prescribed' | 'unable_to_confirm';
  started_at?: PriorExecutionTime | null;
  stopped_at?: PriorExecutionTime | null;
  doses_taken?: string | null;
  frequency?: string | null;
  administration_consistency: 'consistent' | 'deviated' | 'unknown';
  deviation_detail?: string | null;
  operator_text: string;
}
export interface PriorExecutionRequest {
  command_id: string;
  expected_version: number;
  reference_hash: string;
  source_revision: SourceEpisodeRevision | null;
  execution: {
    adherence: 'as_prescribed' | 'partial' | 'unused' | 'unknown';
    medication_kind: 'main_formula' | 'cpm' | 'both' | 'other' | 'none' | 'unknown';
    actual_medications: Array<{ name: string | null; kind: 'main_formula' | 'cpm' | 'other'; doses_taken: number | null; frequency: string | null; administration_consistency: 'consistent' | 'deviated' | 'unknown' }>;
    regimen_note: string | null;
    medication_changes: { status: 'none' | 'changed' | 'unknown'; detail: string | null };
    timing_consistency: 'consistent' | 'deviated' | 'unknown';
    period_change: 'marked_improvement' | 'slight_improvement' | 'unchanged' | 'worse' | 'new_discomfort' | 'unknown';
    period_change_detail: string | null;
    interval_text: string | null;
    time_events: OperatorTimeEvent[];
  };
}
export const savePriorExecution = async (sid: string, body: PriorExecutionRequest | LegacyPriorExecutionRequest) => {
  try {
    return await feedbackAction<{ session: FeedbackSession; execution_report: Record<string, unknown>; time_events: OperatorTimeEvent[]; coherence_warning?: string | null }>(
      sid, 'prior-execution', body,
    );
  } catch (error) {
    if (error instanceof SampleApiError) {
      const messages: Record<string, string> = {
        execution_edit_busy: '执行内容正在更新，请稍后重试',
        confirmation_in_progress: '保存正在进行，请稍后重试',
        ENCOUNTER_ALREADY_SEALED: '该分析已归档，无法修改',
      };
      if (messages[error.code]) throw new SampleApiError(error.code, messages[error.code], error.status, error.body);
    }
    throw error;
  }
};
export interface MessageRequest { command_id: string; expected_version: number; message_id: string; text: string }
export interface MessageResponse {
  result: string; session: FeedbackSession; version: number; summary_version: number;
  questions: { question_id: string; text: string }[]; candidate_changes: FeedbackCandidate[];
}
export interface FrozenInput {
  source_revision?: SourceEpisodeRevision | null;
  input_snapshot_id: string; session_id: string; profile_id: string; episode_id: string;
  workflow_id: string; identity_fingerprint: string; scope_choice: 'continue' | 'new_episode';
  input: Record<string, unknown>; fact_envelope: Record<string, unknown>; fact_envelope_hash: string;
  receipt: { receipt_id: string; session_version: number }; runtime_manifest_ref: string;
  [key: string]: unknown;
}
let auth: Promise<{ token: string; principal_id: string }> | null = null;
let principalEpoch = 0;
const base = () => getBase();
const isAuthFailure = (status: number, error: any) => status === 401 ||
  (status === 503 && error?.code === 'dependency_unready' && /可信(?:认证)?主体不可证明/.test(error.message || ''));
export async function sampleRequest<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', authenticated = false): Promise<T> {
  assertLiveTransport();
  return (await sampleResponse<T>(path, body, method, authenticated)).body;
}
/** 保存原 HTTP 状态和响应体，供持久操作意图与只读恢复核验。 */
export async function sampleResponse<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', authenticated = false): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const writePath = path.startsWith('/workbench/') || path.startsWith('/feedback-sessions') ||
    /\/delete(-preview|-recovery)?$/.test(path.split('?')[0]);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && writePath) headers['X-TCM-Feedback-Protocol'] = '2';
  let token = authenticated ? (await getPrincipal()).token : null;
  let usedEpoch = principalEpoch;
  const deletionPath = /^\/profiles\/[^/]+\/(delete|delete-preview|delete-recovery|delete-commands\/[^/]+)$/.test(path.split('?')[0]);
  const timeout = deletionPath ? DELETION_TIMEOUT_MS
    : path === '/workbench/command' || path.endsWith('/messages') ||
      path.endsWith('/assemble') || path.endsWith('/finalize') || path.endsWith('/freeze')
    ? COMMAND_TIMEOUT_MS
      : writePath && path.startsWith('/feedback-sessions') ? FEEDBACK_ACTION_TIMEOUT_MS
        : DEFAULT_TIMEOUT_MS;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptHeaders = { ...headers };
    if (token) attemptHeaders['X-TCM-Principal-Token'] = token;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(`${await base()}${path}`, { method, headers: attemptHeaders, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
      const text = await response.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new SampleApiError('service_unreachable', '服务响应格式异常，请稍后重试', response.status);
      }
      const quota = profileQuotaMessage(response.status, data);
      if (quota) throw new SampleApiError('PROFILE_QUOTA_EXCEEDED', quota, response.status, data);
      if (!response.ok) {
        const error = data.error || data.detail || data;
        if (authenticated && isAuthFailure(response.status, error)) {
          if (attempt === 0) {
            if (usedEpoch === principalEpoch) resetPrincipal();
            token = (await getPrincipal()).token;
            usedEpoch = principalEpoch;
            continue;
          }
          throw new SampleApiError('authentication_required', '访问凭证已失效，请刷新页面后重试', response.status, data);
        }
        throw new SampleApiError(error.code || 'request_failed', error.message || error.reason || data.message || '服务端未接受请求', response.status, data);
      }
      return { status: response.status, body: data as T };
    } finally { window.clearTimeout(timer); }
  }
  throw new SampleApiError('authentication_required', '访问凭证已失效，请刷新页面后重试', 401);
}
export function resetPrincipal() { auth = null; principalEpoch += 1; }
export function getPrincipal() {
  if (!auth) auth = sampleRequest<{ token: string; principal_id: string }>('/system/session', {}, 'POST')
    .then(value => {
      if (!value.token || !value.principal_id) throw new Error('可信请求主体不可用');
      return value;
    }).catch(error => { auth = null; throw error; });
  return auth;
}
export async function instanceId(): Promise<string> {
  const h = await sampleRequest<{ server_instance_id: string }>('/system/health');
  if (!h.server_instance_id) throw new Error('服务实例不可证明');
  return h.server_instance_id;
}
export const feedbackAction = <T>(sid: string, action: string, body: unknown) =>
  sampleRequest<T>(`/feedback-sessions/${encodeURIComponent(sid)}/${action}`, body, 'POST', true);
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('非有限 JSON 数值');
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('非法 JSON 值');
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}
export async function messageHash(session: FeedbackSession, request: MessageRequest): Promise<string> {
  const principal = await getPrincipal();
  const content = canonicalJson({ method: 'POST', route: `/api/v1/feedback-sessions/${session.feedback_session_id}/messages`,
    scope: { principal_id: principal.principal_id, session_id: session.feedback_session_id, profile_id: session.profile_id,
      source_episode_id: session.source_episode_id, source_note_id: session.source_note_id }, body: request });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

export function getEpisodeHistorySummary(
  profileId: string,
  episodeId: string,
): Promise<EpisodeHistorySummaryResponse> {
  return sampleRequest<EpisodeHistorySummaryResponse>(
    `/profiles/${encodeURIComponent(profileId)}/episodes/${encodeURIComponent(episodeId)}/history-summary`,
    undefined,
    'GET',
    true,
  );
}

