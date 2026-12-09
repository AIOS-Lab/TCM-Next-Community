// 自由对话前端类型定义（依据 2026-09-25 自由对话重构大纲）

export interface ChatTopic {
  topic_id: string;
  title: string;
  title_source: 'manual';
  status: 'active' | 'archived';
  created_at: number;
  updated_at: number;
  revision: number;
  session_count?: number;
}

export interface ChatSession {
  session_id: string;
  topic_id?: string | null;
  title: string;
  title_source: 'default' | 'auto' | 'manual';
  status: 'active' | 'archived' | 'deleted';
  created_at: number;
  updated_at: number;
  revision: number;
  message_count?: number;
  turn_count?: number;
  first_message_excerpt?: string;
  last_focus_summary?: string;
  isDraft?: boolean;
}

export interface ChatMentionRef {
  kind: 'session' | 'classic' | 'formula' | 'symptom' | 'draft';
  target_id: string;
  label: string;
  subtitle?: string;
}

export interface ChatMessage {
  message_id: string;
  session_id: string;
  command_id?: string;
  role: 'operator' | 'assistant' | 'system';
  content: string;
  sequence_no: number;
  evidence_refs?: string[];
  prompt_manifest_ref?: string;
  created_at: number;
  isPending?: boolean;
  mentions?: ChatMentionRef[];
  awaitingRefresh?: boolean;
  errorState?: {
    error_code: string;
    message: string;
    retryable: boolean;
    editable: boolean;
  };
}

export interface ClassicArtifact {
  artifact_type: 'classic_reference';
  artifact_id: string;
  evidence_ref: string;
  title: string;
  locator: {
    source_file: string;
    section: string;
    start_offset: number;
    end_offset: number;
  };
  source_ref: string;
  content: string;
  content_hash: string;
  verification: string;
  display?: 'collapsed' | 'expanded';
}

export interface FormulaArtifact {
  artifact_type: 'formula_reference';
  artifact_id: string;
  evidence_ref: string;
  formula_name: string;
  source_name: string;
  composition_text: string;
  indication_text: string;
  contraindication_text?: string;
  preparation_text?: string;
  content_hash: string;
  verification: string;
  advisory: boolean;
  l3_write: boolean;
}

export interface PrescriptionCandidateArtifact {
  artifact_type: 'prescription_candidate';
  artifact_id: string;
  candidate: {
    formula_name?: string;
    prescription_name?: string;
    herbs?: Array<{ name: string; dose_gram?: number; role?: string; source_dose_text?: string }>;
    rationale?: string;
  };
  evidence_refs: string[];
  deterministic_checks?: {
    eighteen_incompatibilities: any[];
    nineteen_mutual_antagonisms: any[];
  };
  review?: {
    decision: 'pass' | 'retry' | 'low_confidence' | 'hard_stop';
    band?: 'green' | 'amber' | 'red';
    opinion?: string;
    classical_note?: string;
    modern_note?: string;
    issues?: any[];
  };
  review_id?: string;
  display_status: 'reviewed' | 'with_warning' | 'blocked';
  advisory: boolean;
  l3_write: boolean;
}

export type ChatArtifact = ClassicArtifact | FormulaArtifact | PrescriptionCandidateArtifact;

export interface ChatCommandResponse {
  result: 'accepted' | 'idempotent_replay';
  command_id: string;
  session_id: string;
  operator_message: ChatMessage;
  assistant_message: ChatMessage;
  retrieval_status: string;
  emergency_action?: string;
  reasoning_path?: string;
  referenced_sessions?: Array<{ session_id: string; title: string }>;
}
