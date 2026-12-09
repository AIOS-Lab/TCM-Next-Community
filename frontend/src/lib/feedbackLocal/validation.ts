import { type LocalFeedback, type AnalysisBinding, type AppliedAnalysisCandidate, type FeedbackWriteCapability } from './types';
import { type FrozenInput, canonicalJson, type FeedbackSession } from '../../api/feedback';

export function analysisBinding(record: LocalFeedback, frozen: FrozenInput, command: Record<string, unknown>): AnalysisBinding {
  const s = record.session;
  const required = [s.feedback_session_id, s.profile_id, s.target_episode_id, s.workflow_id, record.principal_id,
    record.server_instance_id, s.identity_fingerprint, frozen.input_snapshot_id, frozen.receipt?.receipt_id, frozen.fact_envelope_hash, command.command_id];
  if (record.schema_version !== 'local_feedback.v2' || required.some(v => typeof v !== 'string' || !v) ||
      !Number.isInteger(s.version) || s.version < 0 || !['continue', 'new_episode'].includes(s.scope_choice || '') ||
      frozen.session_id !== s.feedback_session_id || frozen.profile_id !== s.profile_id || frozen.workflow_id !== s.workflow_id ||
      frozen.episode_id !== s.target_episode_id || frozen.scope_choice !== s.scope_choice || frozen.identity_fingerprint !== s.identity_fingerprint ||
      frozen.receipt.session_version !== s.version || frozen.input_snapshot_id !== s.frozen_snapshot_id ||
      canonicalJson(frozen.source_revision) !== canonicalJson(s.source_revision) ||
      (s.scope_choice === 'continue' && s.target_episode_id !== s.source_episode_id) ||
      command.profile_id !== s.profile_id || command.workflow_id !== s.workflow_id || command.episode_id !== s.target_episode_id ||
      command.channel !== 'workbench' || command.encounter_type !== 'follow_up' || command.expected_state !== 'DRAFT' ||
      command.expected_version !== s.version || command.context_hint !== 'reality' || canonicalJson(command.facts) !== '{}' ||
      canonicalJson(command.input) !== canonicalJson(frozen.input) || command.chief_complaint !== (frozen.input?.chief_complaint || '') ||
      canonicalJson(command.frozen_input_ref) !== canonicalJson({ input_snapshot_id: frozen.input_snapshot_id,
        confirmation_receipt_id: frozen.receipt.receipt_id, fact_envelope_hash: frozen.fact_envelope_hash })) throw new Error('分析绑定或完整原请求不匹配，保留冻结记录');
  verifyFeedbackSourceRevision(s);
  return { schema_version: 'feedback_analysis_binding.v1', session_id: s.feedback_session_id, profile_id: s.profile_id!,
    source_episode_id: s.source_episode_id, source_note_id: s.source_note_id, target_episode_id: s.target_episode_id!,
    scope_choice: s.scope_choice!, workflow_id: s.workflow_id, principal_id: record.principal_id!, server_instance_id: record.server_instance_id,
    identity_fingerprint: s.identity_fingerprint, session_version: s.version, input_snapshot_id: frozen.input_snapshot_id,
    confirmation_receipt_id: frozen.receipt.receipt_id, fact_envelope_hash: frozen.fact_envelope_hash };
}

export function match(record: LocalFeedback | undefined, version: number): asserts record is LocalFeedback {
  if (!record || record.session.version !== version) throw new Error('本地版本冲突，请重新打开会话');
}

export function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('分析证明对象不完整');
  assertJsonValue(value); return value as Record<string, unknown>;
}

export async function jsonSha256(value: unknown): Promise<string> {
  assertJsonValue(value);
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

export const validLocalId = (value: unknown) => typeof value === 'string' && !value.includes('..') && /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._-]{0,127}$/.test(value);

export async function verifyExecutionBinding(record: LocalFeedback, frozen: FrozenInput) {
  if (frozen.execution_binding === null) return;
  const binding = jsonObject(frozen.execution_binding), report = jsonObject(binding.report), s = record.session;
  const required = ['state', 'actual_description', 'reported_at', 'started_at', 'stopped_at'];
  const allowed = new Set([...required, 'recommendation_id', 'run_id', 'target_version']);
  const time = (value: unknown) => Number.isInteger(value) && Number(value) >= 0;
  if (canonicalJson(Object.keys(binding).sort()) !== canonicalJson(['message_id', 'report', 'report_sha256', 'version']) ||
      required.some(key => !Object.prototype.hasOwnProperty.call(report, key)) || Object.keys(report).some(key => !allowed.has(key)) ||
      !['not_reported', 'not_executed', 'partially_executed', 'executed', 'changed', 'unknown'].includes(String(report.state)) || typeof report.actual_description !== 'string' ||
      !time(report.reported_at) || (report.started_at !== null && !time(report.started_at)) || (report.stopped_at !== null && !time(report.stopped_at)) ||
      (report.started_at !== null && report.stopped_at !== null && Number(report.started_at) > Number(report.stopped_at)) ||
      ['recommendation_id', 'run_id'].some(key => Object.prototype.hasOwnProperty.call(report, key) && report[key] !== null && !validLocalId(report[key])) ||
      (Object.prototype.hasOwnProperty.call(report, 'target_version') && report.target_version !== null && typeof report.target_version !== 'string') ||
      !validLocalId(binding.message_id) || !Number.isInteger(binding.version) || Number(binding.version) < 1 || binding.version !== s.execution_report_version || binding.message_id !== s.execution_report_message_id ||
      !Array.isArray(s.messages) || !s.messages.some(message => message.message_id === binding.message_id && message.role === 'operator') ||
      canonicalJson(report) !== canonicalJson(s.execution_report) || !/^[a-f0-9]{64}$/.test(String(binding.report_sha256)) || binding.report_sha256 !== await jsonSha256(report)) throw new Error('冻结执行报告结构或来源不可核验');
}

export async function verifyAnalysisFrozen(record: LocalFeedback, frozen: FrozenInput) {
  const binding = analysisBinding(record, frozen, record.analysis_command!);
  if (canonicalJson(binding) !== canonicalJson(record.analysis_binding)) throw new Error('完整分析绑定不可核验');
  const s = record.session, input = jsonObject(frozen.input), envelope = jsonObject(frozen.fact_envelope);
  const receipt = jsonObject(frozen.receipt);
  if (!['frozen', 'promoted_to_analysis'].includes(s.status) || frozen.state !== 'frozen' ||
      input.schema_version !== 'workbench_input.v3' || input.profile_id !== s.profile_id || input.episode_id !== s.target_episode_id || input.workflow_id !== s.workflow_id || input.feedback_session_id !== s.feedback_session_id || input.source_episode_id !== s.source_episode_id ||
      envelope.schema_version !== 'sample_fact_envelope.v1' || envelope.profile_id !== s.profile_id || envelope.episode_id !== s.target_episode_id || envelope.confirmed_by !== record.principal_id ||
      !Array.isArray(envelope.facts) || canonicalJson(input.facts) !== canonicalJson(envelope.facts) ||
      !Number.isInteger(envelope.confirmed_at) || Number(envelope.confirmed_at) < 0 || receipt.confirmed_at !== envelope.confirmed_at || input.captured_at !== receipt.confirmed_at ||
      canonicalJson(input.confirmed_execution_report) !== canonicalJson(frozen.execution_binding === null ? null : jsonObject(frozen.execution_binding).report) ||
      typeof frozen.runtime_manifest_ref !== 'string' || !frozen.runtime_manifest_ref || input.captured_config_revision !== frozen.runtime_manifest_ref ||
      !/^[a-f0-9]{64}$/.test(s.identity_fingerprint) || !/^[a-f0-9]{64}$/.test(frozen.fact_envelope_hash) ||
      canonicalJson(receipt.source_revision) !== canonicalJson(s.source_revision) || receipt.summary_version !== s.summary_version ||
      typeof receipt.command_id !== 'string' || !receipt.command_id ||
      ['selected_hash', 'scope_hash', 'execution_binding_sha256'].some(k => typeof receipt[k] !== 'string' || !/^[a-f0-9]{64}$/.test(receipt[k] as string))) throw new Error('冻结对象语义不可核验');
  const scope = { identity_fingerprint: s.identity_fingerprint, session_id: s.feedback_session_id, profile_id: s.profile_id,
    source_episode_id: s.source_episode_id, source_note_id: s.source_note_id, source_revision: s.source_revision,
    scope_choice: s.scope_choice, target_episode_id: s.target_episode_id };
  await verifyExecutionBinding(record, frozen);
  const hashes = await Promise.all([jsonSha256(envelope), jsonSha256(scope), jsonSha256(frozen.execution_binding)]);
  if (hashes[0] !== frozen.fact_envelope_hash || hashes[1] !== receipt.scope_hash || hashes[2] !== receipt.execution_binding_sha256) throw new Error('冻结摘要不可核验');
}

export function verifyAnalysisCandidate(record: LocalFeedback, dataValue: unknown) {
  const data = jsonObject(dataValue), inference = jsonObject(data.inference), review = jsonObject(data.review);
  const ref = jsonObject(inference._ledger_ref);
  const fields = ['generation_id', 'run_id', 'reasoning_record_uri', 'review_record_uri', 'reasoning_round', 'review_version'];
  const scopeOf = (uri: unknown, kind: string): string | null => {
    if (typeof uri !== 'string' || !uri.startsWith('viking://') || /[?#%\\\s]/.test(uri)) return null;
    const parts = uri.slice('viking://'.length).split('/');
    if (parts.length < 7 || !['user', 'resources'].includes(parts[0]) || parts.some(part => !validLocalId(part))) return null;
    const tail = parts.slice(-6);
    if (tail[0] !== 'profiles' || tail[1] !== record.session.profile_id || tail[2] !== 'episodes' || tail[3] !== record.session.target_episode_id || tail[4] !== kind || !tail[5].endsWith('.json') || !validLocalId(tail[5].slice(0, -5))) return null;
    return parts.slice(0, -6).join('/');
  };
  const reasoningScope = scopeOf(ref.reasoning_record_uri, 'reasoning');
  const reviewScope = scopeOf(ref.review_record_uri, 'reviews');
  if (typeof data.generation_id !== 'string' || !data.generation_id || ref.generation_id !== data.generation_id ||
      canonicalJson(Object.keys(ref).sort()) !== canonicalJson(fields.sort()) || typeof ref.run_id !== 'string' || !ref.run_id ||
      !reasoningScope || reasoningScope !== reviewScope ||
      !Number.isInteger(ref.reasoning_round) || Number(ref.reasoning_round) < 1 || !Number.isInteger(ref.review_version) || Number(ref.review_version) < 1 ||
      (review.review_version !== undefined && review.review_version !== ref.review_version)) throw new Error('成功分析候选引用不可核验');
  return { data, inference, review };
}

export function verifyAnalysisSuccess(record: LocalFeedback, value: unknown) {
  const response = jsonObject(value), body = jsonObject(response.body);
  if (![200, 202].includes(Number(response.status)) || !Number.isInteger(response.status) ||
      !['accepted', 'idempotent_replay'].includes(String(body.result)) || body.command_id !== record.analysis_command?.command_id || body.workflow_id !== record.session.workflow_id ||
      !Number.isInteger(body.current_version) || Number(body.current_version) < 1 || typeof body.current_state !== 'string' || !body.current_state) throw new Error('已保存分析不是完整成功结果');
  const candidate = verifyAnalysisCandidate(record, body.data);
  if (body.current_state !== candidate.data.awaiting_state) throw new Error('分析成功状态与结果不一致');
  return { ...candidate, body };
}

export function verifyAppliedCandidate(record: LocalFeedback, value: AppliedAnalysisCandidate) {
  requireFeedbackWriteCapability(value.capability, record.principal_id || '', record.server_instance_id);
  const original = verifyAnalysisSuccess(record, record.analysis_outcome);
  verifyAnalysisCandidate(record, { generation_id: value.generation_id, inference: value.inference, review: value.review });
  if (value.profile_id !== record.session.profile_id || value.episode_id !== record.session.target_episode_id || value.workflow_id !== record.session.workflow_id ||
      !Number.isInteger(value.state_version) || value.state_version < Number(original.body.current_version)) throw new Error('当前候选身份或版本不一致');
  if (value.generation_id === original.data.generation_id && canonicalJson(value.inference) === canonicalJson(original.inference) && canonicalJson(value.review) === canonicalJson(original.review)) return;
  const inspection = value.draftInspection, draft = inspection?.draft, receipt = inspection?.receipt;
  if (inspection?.result !== 'inspected' || inspection.schema_version !== 'draft_inspect.v1' || inspection.status !== 'present' || inspection.restorable !== true || inspection.delete_status_known !== true || inspection.block_reason !== null || !draft || !receipt ||
      receipt.schema_version !== 'draft_receipt.v1' || !receipt.draft_id || receipt.draft_id !== draft.draft_id ||
      inspection.scope?.profile_id !== value.profile_id || inspection.scope.episode_id !== value.episode_id ||
      receipt.scope.profile_id !== value.profile_id || receipt.scope.episode_id !== value.episode_id || receipt.scope.workflow_id !== value.workflow_id ||
      draft.profile_id !== value.profile_id || draft.episode_id !== value.episode_id || draft.workflow_id !== value.workflow_id ||
      receipt.state_version !== value.state_version || draft.state_version !== value.state_version ||
      receipt.generation_id !== value.generation_id || draft.generation_id !== value.generation_id || receipt.status !== 'pending' || draft.status !== 'pending' ||
      canonicalJson(draft.inference) !== canonicalJson(value.inference) || canonicalJson(draft.review) !== canonicalJson(value.review)) throw new Error('当前候选没有同源公开草稿证明');
}

export function assertJsonValue(value: unknown): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) throw new Error('非法 JSON 数组');
      assertJsonValue(value[i]);
    }
    return;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const item of Object.values(value)) assertJsonValue(item);
    return;
  }
  throw new Error('非法 JSON 值');
}

export function requireFeedbackWriteCapability(value: unknown, principal: string, instance: string): FeedbackWriteCapability {
  const c = value as Partial<FeedbackWriteCapability> | null;
  if (!c || c.schema_version !== 'feedback_write_capability.v1' || c.protocol !== 2 || c.enforced !== true ||
      !principal || !instance || c.principal_id !== principal || c.server_instance_id !== instance) {
    throw new Error('服务端写协议与旧页隔离能力尚不可证明：只读，不迁移、不发送');
  }
  return c as FeedbackWriteCapability;
}

export function verifyFeedbackSourceRevision(session: FeedbackSession, other = session.source_revision) {
  const revision = session.source_revision;
  if (!Object.prototype.hasOwnProperty.call(session, 'source_revision')) throw new Error('旧会话缺来源基准，只读保留');
  if (session.source_episode_id === null) {
    if (revision !== null || other !== null) throw new Error('无来源会话的来源基准非法');
    return;
  }
  if (!revision || revision.schema_version !== 'source_episode_revision.v1' || revision.profile_id !== session.profile_id ||
      revision.episode_id !== session.source_episode_id || !/^[a-f0-9]{64}$/.test(revision.metadata_sha256) ||
      other === undefined || canonicalJson(revision) !== canonicalJson(other)) throw new Error('来源基准缺失或变化，只读保留');
}

export function writableRecord(record: LocalFeedback, capability: FeedbackWriteCapability) {
  requireFeedbackWriteCapability(capability, record.principal_id || '', record.server_instance_id);
  if (record.schema_version !== 'local_feedback.v2' || !record.principal_id) throw new Error('旧本地记录缺少主体或协议绑定，仅可只读');
  verifyFeedbackSourceRevision(record.session);
}

export function sameOperation(current: LocalFeedback, expected: LocalFeedback) {
  if (canonicalJson(current) !== canonicalJson(expected)) {
    throw new Error('本地操作冲突，保留原意图');
  }
}

export function verifyOperationSession(record: LocalFeedback, remote: FeedbackSession) {
  const intent = record.operation_intent;
  if (!intent || intent.phase !== 'response_saved' || intent.response_status !== 200 || !intent.response_body) {
    throw new Error('操作结果未知，仅可只读，不重发');
  }
  const old = record.session;
  verifyFeedbackSourceRevision(old, remote.source_revision);
  if (intent.schema_version !== 'feedback_operation_intent.v1' || intent.session_id !== old.feedback_session_id ||
      intent.profile_id !== old.profile_id || intent.workflow_id !== old.workflow_id || intent.source_episode_id !== old.source_episode_id ||
      intent.principal_id !== record.principal_id || intent.server_instance_id !== record.server_instance_id ||
      intent.command_id !== intent.request.command_id || intent.expected_version !== intent.request.expected_version) throw new Error('持久意图绑定不可证明，只读保留');
  if (remote.feedback_session_id !== old.feedback_session_id || remote.identity_fingerprint !== old.identity_fingerprint ||
      remote.profile_id !== old.profile_id || remote.workflow_id !== old.workflow_id || remote.source_episode_id !== old.source_episode_id ||
      remote.source_note_id !== old.source_note_id || remote.version <= intent.expected_version ||
      (old.version !== intent.expected_version && !(intent.action === 'freeze' && canonicalJson(old) === canonicalJson(remote)))) throw new Error('GET 会话关联核验失败');
  const body = intent.response_body;
  if (intent.action === 'scope' || intent.action === 'execution-report') {
    if (canonicalJson(body.session) !== canonicalJson(remote)) throw new Error('首响应与 GET 会话不一致');
  }
  if (intent.action === 'scope' && (remote.scope_choice !== intent.request.choice || remote.target_episode_id !== intent.request.target_episode_id)) throw new Error('归属响应不匹配');
  if (intent.action === 'complete' && (!body.feedback_id || remote.status !== 'operator_completed')) throw new Error('完成响应未核实');
  if (intent.action === 'discard' && (!['discarded', 'idempotent_replay'].includes(String(body.result)) || remote.status !== 'discarded')) throw new Error('丢弃响应未核实');
  if (intent.action !== 'scope' && (remote.scope_choice !== old.scope_choice || remote.target_episode_id !== old.target_episode_id)) throw new Error('会话归属意外变化');
  if (intent.action === 'freeze') {
    const frozen = body.frozen_input as FrozenInput | undefined;
    if (frozen) verifyFeedbackSourceRevision(old, frozen.source_revision);
    if (!frozen || remote.status !== 'frozen' || frozen.session_id !== old.feedback_session_id || frozen.profile_id !== old.profile_id ||
        frozen.workflow_id !== old.workflow_id || frozen.identity_fingerprint !== old.identity_fingerprint || frozen.episode_id !== remote.target_episode_id ||
        frozen.scope_choice !== remote.scope_choice || frozen.input_snapshot_id !== remote.frozen_snapshot_id ||
        frozen.receipt.session_version !== remote.version || !frozen.receipt.receipt_id || !frozen.fact_envelope_hash) throw new Error('冻结三元组或作用域不匹配');
  }
  return intent;
}
