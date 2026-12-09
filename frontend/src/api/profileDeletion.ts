import { sampleRequest } from './feedback';

export interface BatchProfileDeletePreviewRequest {
  profile_ids: string[];
  expected_versions: Record<string, number>;
}

export interface BatchProfileDeleteRequest extends BatchProfileDeletePreviewRequest {
  confirmation_token: string;
  batch_command_id: string;
}

// §3.1 规定逐档删除/保留摘要，但未固定摘要内部字段。
export interface BatchProfileDeletePreview {
  profiles: Array<{ profile_id: string; deletes: unknown; retains: unknown; [key: string]: unknown }>;
  confirmation_token: string;
  expires_at: string | number;
}

export type BatchProfileDeleteState = 'accepted' | 'running' | 'partial' | 'deleted' | 'released' | 'recovery_verification_required';
export interface BatchProfileDeleteStatus {
  batch_id: string;
  state: BatchProfileDeleteState;
  phase: string;
  profiles: Array<{
    profile_id: string;
    command_id: string;
    state: string;
    completed_items: number;
    total_items: number;
    error_code: string | null;
  }>;
  timings_ms: { preview_ms: number | null; freeze_ms: number | null; item_ms: number | null; commit_rebuild_ms: number | null };
}

export function postBatchProfileDeletePreview(request: BatchProfileDeletePreviewRequest): Promise<BatchProfileDeletePreview> {
  return sampleRequest('/profiles/batch-delete-preview', request, 'POST', true);
}

export function postBatchProfileDelete(request: BatchProfileDeleteRequest): Promise<BatchProfileDeleteStatus> {
  return sampleRequest('/profiles/batch-delete', request, 'POST', true);
}

export function getBatchProfileDeleteStatus(batchId: string): Promise<BatchProfileDeleteStatus> {
  return sampleRequest(`/profiles/batch-delete-commands/${encodeURIComponent(batchId)}`, undefined, 'GET', true);
}
