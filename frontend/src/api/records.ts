// 整病程显式删除（SPEC §6.5 第三行）：POST /workbench/records/delete。
// 请求体严格对齐后端 WorkbenchDeleteRequest（app/domain/command.py）：
// command_id / workflow_id / profile_id / episode_id / expected_version / target / confirmation。
// 界面完成中文二次确认后，请求仍按接口契约附带固定令牌。
import { apiPost, CONFIRM_TIMEOUT_MS } from '../lib/client';

export type DeleteEpisodeResult =
  | 'deleted'
  | 'idempotent_replay'
  | 'validation_failed'
  | 'state_conflict'
  | 'persistence_failed'
  | 'deleting';

export interface DeleteEpisodeResponse {
  result: DeleteEpisodeResult;
  profile_id?: string;
  episode_id?: string;
  command_id?: string;
  message?: string;
  error?: { code?: string; message?: string };
  violations?: string[];
}

export interface DeleteEpisodeArgs {
  command_id: string;
  workflow_id: string;
  profile_id: string;
  episode_id: string;
  expected_version: number;
}

export async function deleteEpisodeRecord(args: DeleteEpisodeArgs): Promise<DeleteEpisodeResponse> {
  return apiPost<DeleteEpisodeResponse>('/workbench/records/delete', {
    command_id: args.command_id,
    workflow_id: args.workflow_id,
    profile_id: args.profile_id,
    episode_id: args.episode_id,
    expected_version: args.expected_version,
    target: 'episode',
    confirmation: 'DELETE-EPISODE',
  }, CONFIRM_TIMEOUT_MS);
}
