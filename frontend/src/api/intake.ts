import { apiPostWithStatus } from '../lib/client';

export interface IntakeFact {
  fact_id: string;
  key: string;
  state: 'observed' | 'denied' | 'unknown' | 'unobserved';
  value_kind: 'enum' | 'multi_enum' | 'text' | 'none';
  value: string | string[] | null;
  time_scope: 'current' | 'history';
  original_text?: string;
  time_text?: string;
  time_precision?: 'instant' | 'day' | 'relative' | 'unknown';
  source: { kind: 'operator' | 'confirmed_candidate' | 'legacy'; origin_id?: string; confirmed_by?: string };
  captured_at: string;
  fact_revision: number;
}

export type IntakeObservationState = 'observed' | 'denied' | 'unknown' | 'unobserved';
export interface SafetyScreenItem {
  state: IntakeObservationState | 'none' | 'present' | 'unconfirmed';
  values: string[];
  original_text: string | null;
  confirmed_by: string | null;
}
export type SafetyScreen = Partial<Record<'chronic_diseases' | 'allergies' | 'surgery_history', SafetyScreenItem>>;
export interface TimeProcess {
  onset_time: string | null;
  time_interval_to_now: string | null;
  time_precision: 'instant' | 'day' | 'relative' | 'unknown';
  time_source: 'operator_stated' | 'operator_confirmed_relative' | 'unknown';
  progression_trend: 'worsening' | 'fluctuating' | 'improving' | 'sudden' | 'unchanged' | 'unknown';
  past_treatments: { state: IntakeObservationState; items: Array<{ description: string; timing_text: string | null; response_text: string | null }> };
  original_text: string | null;
  confirmed_by: string | null;
  described_at: string | null;
}

export interface QuickSensations {
  triggers: string[];
  sensations: string[];
  patterns: string[];
}

export type TemporalOverride = { mode: 'solar_term' | 'season'; value: string } | { mode: 'unrestricted' };

export interface PreflightRequest {
  request_id: string;
  encounter_id: string;
  profile_id: string | null;
  intake: {
    safety_screen?: SafetyScreen;
    quick_sensations?: QuickSensations;
    temporal_override?: TemporalOverride;
    time_process?: TimeProcess;
    chief_complaint: string;
    menu_ids: string[];
    profile_context: Record<string, unknown>;
  };
}

export interface PreflightResponse {
  request_id: string;
  encounter_id?: string;
  status: 'allow' | 'blocked';
  result?: 'emergency_stop' | 'requires_clarification';
  intake_ref?: string;
  supplement_response_deadline_ms?: number;
  reason?: string;
  message?: string;
  code?: string;
  violations?: unknown[];
  clarification_prompt?: unknown;
}

export interface SupplementQuestion {
  target_key: string;
  topic: string;
  depends_on_keys: string[];
  question: string;
  answer_mode: 'choice' | 'text';
  choices: string[];
}

export interface SupplementRequest {
  request_id: string;
  encounter_id: string;
  profile_id: string | null;
  intake_ref: string;
  input_revision: number;
  facts: IntakeFact[];
  requested_target_keys: string[];
}

export interface SupplementResponse {
  request_id: string;
  encounter_id: string;
  input_revision: number;
  status: 'ok' | 'failed';
  code?: string;
  retryable?: boolean;
  message?: string;
  questions: SupplementQuestion[];
}

export async function postPreflight(payload: PreflightRequest) {
  return apiPostWithStatus<PreflightResponse>('/workbench/genui/preflight', payload, 30000);
}

export async function postSupplement(payload: SupplementRequest, deadlineMs: number) {
  return apiPostWithStatus<SupplementResponse>('/workbench/genui/supplement', payload, Math.max(1000, deadlineMs));
}

export interface AnalysisInvalidationRequest {
  command_id: string; workflow_id: string; profile_id: string; episode_id: string;
  target_reasoning_version: number; target_review_version: number; input_snapshot_id: string;
}
export interface AnalysisInvalidationResponse {
  result: string; input_snapshot_id?: string; code?: string; message?: string;
  error?: { code?: string; message?: string };
}
export async function postAnalysisInvalidation(payload: AnalysisInvalidationRequest) {
  return apiPostWithStatus<AnalysisInvalidationResponse>(
    '/workbench/analysis/invalidate', payload, 30000,
  );
}
