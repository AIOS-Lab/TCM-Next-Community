import { type MessageRequest, type MessageResponse, type FeedbackSession } from '../../api/feedback';
import { type InspectDraftResponse } from '../../api/drafts';
import { type ActiveEncounterSnapshot } from '../../features/workbench/types';
import { CREATE_ACTIVE } from './db';

export interface Delivery {
  server_instance_id: string; request: MessageRequest; request_hash: string;
  phase: 'intent' | 'response_saved' | 'uncertain'; response_status: number | null; response_body: MessageResponse | null;
}

export interface UIDraft {
  edit_revision: number;
  updated_at: number;
  draft_text?: string;
  selected_candidates?: Record<string, 'observed' | 'denied' | 'unknown'>;
  chief_message_id?: string | null;
  chief_source_snippet?: string | null;
  scope_choice?: 'continue' | 'new_episode' | null;
  execution_state?: string | null;
  execution_description?: string | null;
}

export interface LocalFeedback {
  schema_version?: 'local_feedback.v2';
  principal_id?: string;
  operation_intent?: FeedbackOperationIntentV1 | null;
  session: FeedbackSession; message_delivery: Delivery | null;
  // 未发送编辑文本：不推进服务端 session，不作为已确认事实。
  draft_text?: string; server_instance_id: string;
  ui_draft?: UIDraft | null;
  analysis_command?: Record<string, unknown>; analysis_outcome?: unknown;
  analysis_phase?: 'intent' | 'response_saved' | 'uncertain';
  analysis_binding?: AnalysisBinding;
}

export interface AnalysisBinding {
  schema_version: 'feedback_analysis_binding.v1'; session_id: string; profile_id: string;
  source_episode_id: string | null; source_note_id: string | null; target_episode_id: string;
  scope_choice: 'continue' | 'new_episode'; workflow_id: string; principal_id: string;
  server_instance_id: string; identity_fingerprint: string; session_version: number;
  input_snapshot_id: string; confirmation_receipt_id: string; fact_envelope_hash: string;
}

export interface AppliedAnalysisCandidate {
  profile_id: string; episode_id: string; workflow_id: string;
  generation_id: string | null; state_version: number; inference: unknown; review: unknown;
  capability: FeedbackWriteCapability | null;
  draftInspection?: InspectDraftResponse;
}

export interface AnalysisHandoffEvidence {
  record: LocalFeedback;
  capability: FeedbackWriteCapability;
  response: { status: number; body: AnalysisOutcome };
  draftInspection?: InspectDraftResponse;
}

export interface LocalIntentGateOptions {
  profileIds?: (string | null)[];
  ignoreRecord?: LocalFeedback;
  allowAppliedAnalysis?: AppliedAnalysisCandidate;
  allowAnalysisHandoff?: AnalysisHandoffEvidence;
  principalId?: string;
  serverInstanceId?: string;
}

export interface LocalIntentGateResult {
  status: 'clear' | 'pending' | 'unknown';
  handoff_snapshot?: ActiveEncounterSnapshot;
}

export interface AnalysisOutcome {
  command_id: string; workflow_id: string; result: string; message?: string;
  current_state?: string; current_version?: number; data?: Record<string, unknown>;
}

export interface FeedbackCreateIntentV1 {
  schema_version: 'feedback_create_intent.v1'; key: 'active';
  request: { command_id: string; expected_version: 0; profile_id: string; source_episode_id: string | null; source_note_id: null };
  principal_id: string; server_instance_id: string; created_at: number | null; legacy_original: string | null;
  phase: 'intent' | 'response_saved' | 'uncertain'; response: Record<string, unknown> | null;
}

export interface FeedbackOperationIntentV1 {
  schema_version: 'feedback_operation_intent.v1'; action: 'scope' | 'execution-report' | 'freeze' | 'complete' | 'discard';
  command_id: string; request: Record<string, unknown>; session_id: string; profile_id: string;
  source_episode_id: string | null; target_episode_id: string | null; workflow_id: string;
  principal_id: string; server_instance_id: string; expected_version: number;
  phase: 'intent' | 'response_saved' | 'uncertain'; response_status: number | null; response_body: Record<string, unknown> | null;
}

export interface IsolatedFeedbackIntent {
  key: string;
  command_id: string;
  server_instance_id: string;
  request: Record<string, unknown>;
  phase: 'intent' | 'uncertain' | 'response_saved';
  revision: number;
  response?: unknown;
}

export interface FeedbackWriteCapability {
  schema_version: 'feedback_write_capability.v1'; protocol: 2;
  principal_id: string; server_instance_id: string;
  enforced: true;
}

export interface FeedbackOperationTransport {
  send: (sid: string, action: FeedbackOperationIntentV1['action'], request: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  read: (sid: string) => Promise<FeedbackSession>;
  capability: () => Promise<FeedbackWriteCapability>;
}

export interface StoredCreateIntent { session: { feedback_session_id: typeof CREATE_ACTIVE }; create_intent: FeedbackCreateIntentV1 }

export interface FeedbackCreateIntent {
  command_id: string;
  expected_version: number;
  profile_id: string;
  source_episode_id: string | null;
  source_note_id: null;
  principal_id: string;
  server_instance_id: string;
  created_at: number;
}
