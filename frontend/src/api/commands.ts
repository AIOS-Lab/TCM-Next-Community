import type { QuickSensations, TemporalOverride } from './intake';
// 工作台命令与操作者终审（POST /workbench/command、/workbench/confirm）。
// 请求体严格对齐后端 CommandRequest / ConfirmRequest 契约字段。
import { apiPost, apiPostWithStatus, COMMAND_TIMEOUT_MS, CONFIRM_TIMEOUT_MS } from '../lib/client';
import { genCommandId, genId } from '../lib/id';
import type { CommandResponse } from '../types/api';
import type { IntakeFact, SafetyScreen, TimeProcess } from './intake';

export interface InputFactV2 {
  fact_key: string;
  value: string | null;
  status: 'observed' | 'denied' | 'unknown' | 'unobserved';
  source: 'operator_stated' | 'operator_confirmed';
  declared: boolean;
}

export interface InputSnapshotV2 {
  schema_version: 'workbench_input.v2';
  input_revision: number;
  encounter_type: 'first_visit' | 'follow_up';
  profile_snapshot: {
    name: string;
    gender: 'male' | 'female' | 'unknown';
    age: number | null;
    phone?: string;
    chronic_diseases: string[];
    allergies: string[];
    surgery_history: 'none' | 'has' | 'uncollected';
    surgery_detail: string;
    pregnancy_status?: string | null;
    lactation_status?: string | null;
    menstrual_status: string | null;
  };
  entry: { group_id?: string; disease_id: string; plain_label: string; disease_name: string | null } | null;
  chief_complaint: string;
  facts: InputFactV2[];
  safety_screen?: SafetyScreen;
  quick_sensations?: QuickSensations;
  temporal_override?: TemporalOverride;
  intake_ref?: string;
  time_process?: TimeProcess;
  capture_schema?: 'tcm_intake_capture.v1';
  intake_capture?: { current: IntakeFact[]; history: IntakeFact[] };
}

export interface SubmitArgs {
  workflowId: string;
  commandId?: string;
  profileId: string;
  episodeId: string;
  chief: string;
  extra: string;
  facts: Record<string, string>;
  encounterType: 'first_visit' | 'follow_up';
  contextHint?: 'reality' | 'academic';
  expected?: { state: string; version: number };
  input?: InputSnapshotV2;
}

export async function submitCommand(args: SubmitArgs): Promise<CommandResponse> {
  // 补充描述并入主诉，使前门急症/配伍红旗能在 combined 文本上命中（与后端 preflight 一致）。
  const chief_complaint = args.extra ? `${args.chief}\n${args.extra}` : args.chief;
  // 旧页面尚未传递首步结构；只在同一工作流和冻结版本中补入共享状态。
  const state = (await import('../store/useWorkbenchStore')).useWorkbenchStore.getState();
  const input = args.input && state.workflowId === args.workflowId && state.inputRevision === args.input.input_revision
    ? { ...args.input, safety_screen: args.input.safety_screen ?? state.safetyScreen,
        ...(args.input.time_process || !state.timeProcess ? {} : { time_process: state.timeProcess }) }
    : args.input;
  const body = {
    command_id: args.commandId ?? genId('cmd'),
    workflow_id: args.workflowId,
    profile_id: args.profileId,
    episode_id: args.episodeId,
    channel: 'workbench',
    expected_state: args.expected?.state ?? 'DRAFT',
    expected_version: args.expected?.version ?? 1,
    chief_complaint,
    facts: args.facts,
    encounter_type: args.encounterType,
    // 工作台固定现实语境（Master 2026-09-28 产品边界定案，SPEC §6.2）：
    // 不存在「现实 / 学术」二选一，调用方未显式给出时一律按 reality 下发。
    context_hint: args.contextHint ?? 'reality',
    input,
  };
  return apiPost<CommandResponse>('/workbench/command', body, COMMAND_TIMEOUT_MS);
}

export interface ConfirmArgs {
  workflowId: string;
  profileId: string;
  episodeId: string;
  expected_state: string;
  expected_version: number;
  action: 'confirm' | 'reject';
  confirmed_doses?: number;
  operator_memo?: string;
  is_low_confidence_ack?: boolean;
  risk_ack?: boolean;
  risk_ack_text?: string;
  target_review_version?: number;
  target_reasoning_version?: number;
  input_snapshot_id?: string;
  input_digest?: string;
  risk_summary_version?: string;
  run_id?: string;
  generation?: number;
  generation_id?: string;
  /** P4：重试同一命令时复用，命中服务端阶段凭证幂等 */
  commandId?: string;
  /** 重试必须原样发送已持久化载荷，不从当前 UI 重建。 */
  bodyOverride?: Record<string, unknown>;
}

/**
 * 确认命令请求体（P4 合同 §6.1 的 17 键，不含 command_id）。
 *
 * 单独导出是为了让本地「确认意图」与真正发出的请求**同源**：
 * 若两处各自拼装，重试时摘要就会对不上而被判成 `confirm_command_conflict`。
 */
export function buildConfirmBody(
  args: Omit<ConfirmArgs, 'commandId'>,
): Record<string, unknown> {
  return {
    workflow_id: args.workflowId,
    profile_id: args.profileId,
    episode_id: args.episodeId,
    channel: 'workbench',
    expected_state: args.expected_state,
    expected_version: args.expected_version,
    action: args.action,
    confirmed_doses: args.confirmed_doses ?? null,
    operator_memo: args.operator_memo ?? '',
    is_low_confidence_ack: !!args.is_low_confidence_ack,
    risk_ack: !!args.risk_ack,
    risk_ack_text: args.risk_ack_text ?? null,
    target_review_version: args.target_review_version ?? null,
    target_reasoning_version: args.target_reasoning_version ?? null,
    input_snapshot_id: args.input_snapshot_id ?? null,
    input_digest: args.input_digest ?? null,
    risk_summary_version: args.risk_summary_version ?? null,
    ...(args.run_id === undefined ? {} : { run_id: args.run_id }),
    ...(args.generation === undefined ? {} : { generation: args.generation }),
    ...(args.generation_id === undefined ? {} : { generation_id: args.generation_id }),
    trigger_type: 'operator_command',
    occurred_at: Date.now(),
  };
}

export async function confirmCommand(args: ConfirmArgs): Promise<CommandResponse & { transportStatus?: number }> {
  const body = {
    ...(args.bodyOverride ?? buildConfirmBody(args)),
    command_id: args.commandId ?? genCommandId(),
  };
  const response = await apiPostWithStatus<CommandResponse>('/workbench/confirm', body, CONFIRM_TIMEOUT_MS);
  return { ...response.body, transportStatus: response.status };
}

export function runConfirmTarget(candidate: import('../store/analysisRun').EffectiveCandidate) {
  const { confirm } = candidate;
  return {
    run_id: candidate.runId, generation: candidate.generation, generation_id: confirm.generation_id,
    expected_state: confirm.current_state, expected_version: confirm.current_version,
    target_reasoning_version: confirm.reasoning_version, target_review_version: confirm.review_version,
    input_snapshot_id: confirm.input_snapshot_id, input_digest: confirm.input_digest,
    ...(confirm.risk_summary_version ? { risk_summary_version: confirm.risk_summary_version } : {}),
  } satisfies Partial<ConfirmArgs>;
}
