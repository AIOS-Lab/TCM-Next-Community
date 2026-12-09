// 右栏就地研析 API（POST /workbench/consult，R3-5 §6.3）。
//
// 契约要点：
// - 请求携带 `command_id`（客户端生成），供服务端做幂等重放判定；
// - 响应不含任何可执行方剂字段（定案 D-2），类型定义见 `ConsultResponse`；
// - 迟到响应由调用方按 workflow 代次守卫**整体丢弃**，不得部分合并（§6.3）。
import { apiGetChecked, apiPost, CONSULT_TIMEOUT_MS } from '../lib/client';
import { genId } from '../lib/id';
import type { ConsultResponse } from '../types/api';

export interface ConsultFactLayers {
  observed?: Record<string, string>;
  denied?: Record<string, string>;
  unknown?: Record<string, string>;
  unobserved?: string[];
}

export interface ConsultArgs {
  workflowId: string;
  profileId?: string | null;
  episodeId?: string | null;
  /** 活动 待确认草稿标识（2026-09-21 SPEC §5.3，存在时携带） */
  draftId?: string | null;
  /** 当前推演代次（§5.4 代次守卫：过期代次被服务端 409 拒绝） */
  generationId?: string | null;
  /** 操作者提问文本 */
  message: string;
  /** 重试同一提问时复用上次的 command_id，命中服务端幂等重放 */
  commandId?: string;
  /**
   * 界面当前显示的待终审方案（研析对象）。
   *
   * 服务端在无活动草稿时可据此恢复目标上下文，使「界面已显示结果」即可继续交流，
   * 不因服务重启丢失进程内状态、或操作者未手动保存草稿而中断。
   */
  currentCandidate?: unknown | null;
  /** 界面当前事实层（observed/denied/unknown/unobserved），同上作为上下文来源 */
  factLayers?: ConsultFactLayers | null;
  /** 界面当前审验结论（可选，供席位了解已发生的质控意见） */
  currentReview?: unknown | null;
  /** 界面当前审验决定（可选） */
  currentDecision?: string | null;
}

export function consultCommand(args: ConsultArgs): Promise<ConsultResponse> {
  return apiPost<ConsultResponse>(
    '/workbench/consult',
    {
      command_id: args.commandId ?? genId('cst'),
      workflow_id: args.workflowId,
      profile_id: args.profileId ?? null,
      episode_id: args.episodeId ?? null,
      draft_id: args.draftId ?? null,
      generation_id: args.generationId ?? null,
      message: args.message,
      current_candidate: args.currentCandidate ?? null,
      fact_layers: args.factLayers ?? null,
      current_review: args.currentReview ?? null,
      current_decision: args.currentDecision ?? null,
    },
    CONSULT_TIMEOUT_MS,
  );
}

export type { ConsultResponse };

export async function consultRoundReadonly(args: {
  scope: import('../types/api').RoundDiscussionScope;
  profileId: string; episodeId: string; message: string; commandId: string;
}) {
  const { scope } = args;
  const target = { workflow_id: scope.workflowId, run_id: scope.runId, generation: scope.generation,
    reasoning_version: scope.reasoningVersion, review_version: scope.reviewVersion };
  const response = await apiPost<typeof target & { result: 'discussed' | 'idempotent_replay'; reply: string; references: string[] }>(
    '/workbench/consult', { ...target, mode: 'round_readonly', profile_id: args.profileId,
      episode_id: args.episodeId, message: args.message, command_id: args.commandId }, CONSULT_TIMEOUT_MS,
  );
  if (!response || !['discussed', 'idempotent_replay'].includes(response.result) || typeof response.reply !== 'string' ||
      Object.keys(target).some(key => response[key as keyof typeof target] !== target[key as keyof typeof target])) {
    throw new Error('暂未取得本轮讨论答复');
  }
  return response;
}

export type ConsultHistoryScope = { profileId: string; episodeId: string; workflowId: string } & (
  { runId: string; generation: number } | { runId?: never; generation?: never }
);

export type ConsultHistoryItem = {
  command_id: string; message: string; reply: string; references: string[];
  reasoning_version: number; review_version: number; created_at_ms: number;
};

export async function readConsultHistory(target: ConsultHistoryScope) {
  const query = new URLSearchParams({ profile_id: target.profileId, episode_id: target.episodeId, workflow_id: target.workflowId });
  if (target.runId !== undefined) {
    query.set('run_id', target.runId);
    query.set('generation', String(target.generation));
  }
  const response = await apiGetChecked<{ items: ConsultHistoryItem[] }>(`/workbench/consult/history?${query}`, undefined, true);
  return response.items;
}
