// 本地适配器单元层：事务替身验证生产CAS分支，不代表浏览器IndexedDB集成。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { canonicalJson } from '../api/feedback';
import { recoverAnalysisOutcome, inspectLocalOperationIntents, stageFeedbackOperation } from './feedbackLocal';
import { stageAnalysis, stageStoredFeedbackCreateIntent, saveStoredFeedbackCreateResponse, applyStoredFeedbackCreate, type FeedbackCreateIntentV1, runFeedbackOperation, recoverFeedbackOperation, requireFeedbackWriteCapability, type FeedbackWriteCapability, saveFeedbackCreateIntent, saveUiDraft, saveAnalysisOutcome, updateIsolatedFeedbackIntent, isolatedFeedbackRecovery, type IsolatedFeedbackIntent, type LocalFeedback, type FeedbackCreateIntent } from './feedbackLocal';
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
function database(record: LocalFeedback) {
  const put = vi.fn();
  const tx: any = { objectStore: () => ({ get: () => { const req: any = {}; queueMicrotask(() => { req.result = record; req.onsuccess(); queueMicrotask(() => tx.oncomplete?.()); }); return req; }, put }), abort: () => tx.onabort?.() };
  vi.stubGlobal('indexedDB', { open: () => { const req: any = {}; queueMicrotask(() => { req.result = { transaction: () => tx, close: vi.fn() }; req.onsuccess(); }); return req; } });
  return put;
}
describe('删除低层HTTP传输合同（fetch替身，不是业务集成）', () => {
  it('完整盘点使用已有长任务超时，并从真实解析路径保留零意图拒绝body', async () => {
    const { sampleResponse, SampleApiError } = await import('../api/feedback');
    const { COMMAND_TIMEOUT_MS, DELETION_TIMEOUT_MS } = await import('./client');
    const body = { profile_id: 'p', command_id: 'c', no_deletion_intent: true, error: { code: 'workflow_busy' } };
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 409 }));
    vi.stubGlobal('fetch', fetch);
    const timer = vi.spyOn(window, 'setTimeout');
    let error: unknown;
    try { await sampleResponse('/profiles/p/delete-preview', { expected_version: 1 }, 'POST'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SampleApiError);
    expect((error as InstanceType<typeof SampleApiError>).body).toEqual(body);
    // 整档案删除是分钟级长任务，使用专门的长超时，且不得短于普通命令超时。
    expect(DELETION_TIMEOUT_MS).toBeGreaterThanOrEqual(COMMAND_TIMEOUT_MS);
    expect(timer.mock.calls.some(call => call[1] === DELETION_TIMEOUT_MS)).toBe(true);
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe('/api/v1/profiles/p/delete-preview');
  });
});

describe('生产操作编排调用链（本地 Adapter 合成回归，非浏览器集成）', () => {
  const capability: FeedbackWriteCapability = { schema_version: 'feedback_write_capability.v1', protocol: 2, principal_id: 'operator-test', server_instance_id: 'instance-test', enforced: true };
  function fixture() {
    let stored = { schema_version: 'local_feedback.v2', principal_id: 'operator-test', server_instance_id: 'instance-test', message_delivery: null, operation_intent: null,
      session: { schema_version: 'feedback_session.v1', feedback_session_id: 'session-test', identity_fingerprint: 'identity-test', profile_id: 'profile-test', workflow_id: 'workflow-test', source_episode_id: 'source-test', source_revision: { schema_version: 'source_episode_revision.v1', profile_id: 'profile-test', episode_id: 'source-test', metadata_sha256: 'a'.repeat(64) }, source_note_id: null, target_episode_id: null, scope_choice: null, version: 1, status: 'open' },
    } as unknown as LocalFeedback;
    let held = false;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, _options: unknown, work: (lock: object) => unknown) => {
      expect(held).toBe(false); held = true;
      try { return await work({}); } finally { held = false; }
    } } });
    vi.stubGlobal('indexedDB', { open: () => {
      const req: any = {};
      queueMicrotask(() => {
        req.result = { objectStoreNames: { contains: (name: string) => ['feedback_sessions', 'feedback_frozen_inputs'].includes(name) }, close() {}, transaction: () => {
          const tx: any = {}; let pending = structuredClone(stored); let aborted = false;
          tx.abort = () => { aborted = true; tx.onabort?.(); };
          tx.objectStore = () => ({ get: () => {
            const read: any = {}; queueMicrotask(() => {
              read.result = structuredClone(stored); read.onsuccess();
              queueMicrotask(() => { if (!aborted) { stored = pending; tx.oncomplete?.(); } });
            }); return read;
          }, getAll: () => {
            const read: any = {}; queueMicrotask(() => {
              read.result = [structuredClone(stored)]; read.onsuccess();
              queueMicrotask(() => { if (!aborted) tx.oncomplete?.(); });
            }); return read;
          }, put: (value: LocalFeedback) => { pending = structuredClone(value); } });
          return tx;
        } }; req.onsuccess();
      }); return req;
    } });
    const remote = { ...stored.session, version: 2, scope_choice: 'continue' as const, target_episode_id: 'source-test' };
    const send = vi.fn(async () => { expect(held).toBe(false); expect(stored.operation_intent?.phase).toBe('intent'); return { status: 200, body: { session: remote } }; });
    const read = vi.fn(async () => { expect(held).toBe(false); expect(stored.operation_intent?.phase).toBe('response_saved'); return remote; });
    const transport = { capability: async () => capability, send, read };
    return { record: structuredClone(stored), get: () => structuredClone(stored), transport };
  }
  const request = { command_id: 'command-test', expected_version: 1, choice: 'continue', target_episode_id: 'source-test' };
  it('先提交原请求再发送，首响应落盘后 GET，最后清除原意图；网络位于锁外', async () => {
    const f = fixture();
    const result = await runFeedbackOperation(f.record, 'scope', request, f.transport);
    expect(result.session.version).toBe(2); expect(f.get().operation_intent).toBeNull();
    expect(f.transport.send).toHaveBeenCalledTimes(1); expect(f.transport.read).toHaveBeenCalledTimes(1);
  });
  it('响应丢失后重载只读保留，不重复网络写', async () => {
    const f = fixture(); f.transport.send.mockRejectedValueOnce(new Error('响应丢失'));
    await expect(runFeedbackOperation(f.record, 'scope', request, f.transport)).rejects.toThrow('响应丢失');
    expect(f.get().operation_intent?.request).toEqual(request);
    await expect(recoverFeedbackOperation(f.get(), f.transport)).rejects.toThrow('结果未知');
    expect(f.transport.send).toHaveBeenCalledTimes(1); expect(f.transport.read).not.toHaveBeenCalled();
  });
  it('GET 失败保留首响应，重载仅重试 GET 并清除，不重发', async () => {
    const f = fixture(); f.transport.read.mockRejectedValueOnce(new Error('GET 失败'));
    await expect(runFeedbackOperation(f.record, 'scope', request, f.transport)).rejects.toThrow('GET 失败');
    expect(f.get().operation_intent?.phase).toBe('response_saved');
    await recoverFeedbackOperation(f.get(), f.transport);
    expect(f.transport.send).toHaveBeenCalledTimes(1); expect(f.transport.read).toHaveBeenCalledTimes(2);
  });
  it.each(['execution-report', 'freeze', 'complete', 'discard'] as const)('%s 原请求提交后网络失败只读保留，恢复零重发', async action => {
    const f = fixture(); f.transport.send.mockRejectedValueOnce(new Error('连接断开'));
    await expect(runFeedbackOperation(f.record, action, request, f.transport)).rejects.toThrow('连接断开');
    expect(f.get().operation_intent?.action).toBe(action);
    expect(f.get().operation_intent?.request).toEqual(request);
    await expect(recoverFeedbackOperation(f.get(), f.transport)).rejects.toThrow('结果未知');
    expect(f.transport.send).toHaveBeenCalledTimes(1);
  });
  it('非200首响应原样保存，不用GET状态相同解除未知副作用', async () => {
    const f = fixture();
    f.transport.send.mockResolvedValueOnce({ status: 503, body: { code: 'dependency_unready' } } as never);
    await expect(runFeedbackOperation(f.record, 'scope', request, f.transport)).rejects.toThrow('操作结果未知');
    expect(f.get().operation_intent).toMatchObject({ phase: 'response_saved', response_status: 503, response_body: { code: 'dependency_unready' } });
    expect(f.transport.send).toHaveBeenCalledTimes(1);
  });
  it('能力缺失、旧记录或主体改变均零发送', async () => {
    expect(() => requireFeedbackWriteCapability(undefined, 'operator-test', 'instance-test')).toThrow('只读');
    const f = fixture(); f.record.principal_id = 'another';
    await expect(runFeedbackOperation(f.record, 'scope', request, f.transport)).rejects.toThrow();
    expect(f.transport.send).not.toHaveBeenCalled();
  });
});

describe('持久创建与冻结分析交接（事务替身，非真实IDB集成）', () => {
  const capability: FeedbackWriteCapability = { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true, principal_id: 'principal', server_instance_id: 'instance' };
  function stores(initial: Record<string, Record<string, unknown>> = {}) {
    let data = structuredClone(initial);
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n: string, _o: unknown, work: (lock: object) => unknown) => work({}) } });
    vi.stubGlobal('indexedDB', { open: () => {
      const open: any = {};
      queueMicrotask(() => {
        open.result = { objectStoreNames: { contains: (name: string) => ['feedback_sessions', 'feedback_frozen_inputs'].includes(name) }, close() {}, transaction: () => {
          const pending = structuredClone(data); let jobs = 0; let aborted = false;
          const tx: any = { abort: () => { aborted = true; tx.onabort?.(); } };
          tx.objectStore = (name: string) => {
            const rows = pending[name] ||= {};
            return { get: (key: string) => {
              const request: any = {}; jobs++;
              queueMicrotask(() => { request.result = structuredClone(rows[key]); request.onsuccess(); jobs--;
                queueMicrotask(() => { if (!jobs && !aborted) { data = pending; tx.oncomplete?.(); } }); });
              return request;
            }, getAll: () => {
              const request: any = {}; jobs++;
              queueMicrotask(() => { request.result = structuredClone(Object.values(rows)); request.onsuccess(); jobs--;
                queueMicrotask(() => { if (!jobs && !aborted) tx.oncomplete?.(); }); });
              return request;
            }, put: (value: any) => { rows[value.session?.feedback_session_id || value.input_snapshot_id] = structuredClone(value); },
            add: (value: any) => { const key = value.session?.feedback_session_id || value.input_snapshot_id; if (rows[key]) throw new Error('同键冲突'); rows[key] = structuredClone(value); },
            delete: (key: string) => { delete rows[key]; } };
          }; return tx;
        } }; open.onsuccess();
      }); return open;
    } });
    return () => structuredClone(data);
  }
  function completedAnalysis() {
    vi.stubGlobal('crypto', webcrypto);
    const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const session: any = { schema_version: 'feedback_session.v1', feedback_session_id: 's', identity_fingerprint: 'a'.repeat(64), profile_id: 'p', workflow_id: 'w', source_episode_id: null,
      source_note_id: null, source_revision: null, target_episode_id: 'e', scope_choice: 'new_episode', frozen_snapshot_id: 'f', version: 2, status: 'frozen', summary_version: 0 };
    const envelope = { schema_version: 'sample_fact_envelope.v1', envelope_id: 'env', profile_id: 'p', episode_id: 'e', facts: [], unobserved_keys: [], confirmed_at: 1, confirmed_by: 'principal' };
    const frozen: any = { session_id: 's', input_snapshot_id: 'f', profile_id: 'p', workflow_id: 'w', identity_fingerprint: session.identity_fingerprint, source_revision: null,
      episode_id: 'e', scope_choice: 'new_episode', state: 'frozen', runtime_manifest_ref: 'manifest', execution_binding: null, chief_complaint_binding: null,
      fact_envelope: envelope, fact_envelope_hash: hash(envelope), input: { schema_version: 'workbench_input.v3', workflow_id: 'w', profile_id: 'p', episode_id: 'e', feedback_session_id: 's', source_episode_id: null, chief_complaint: '合成原文', facts: [], confirmed_execution_report: null, captured_at: 1, captured_config_revision: 'manifest' },
      receipt: { receipt_id: 'r', command_id: '8ae05013-d886-41ca-94c5-fcbd05d92022', session_version: 2, summary_version: 0, selected_hash: hash([]),
        scope_hash: hash({ identity_fingerprint: session.identity_fingerprint, session_id: 's', profile_id: 'p', source_episode_id: null, source_note_id: null, source_revision: null, scope_choice: 'new_episode', target_episode_id: 'e' }), source_revision: null, execution_binding_sha256: hash(null), confirmed_at: 1 } };
    const command = { command_id: 'original-analysis', workflow_id: 'w', profile_id: 'p', episode_id: 'e', channel: 'workbench', encounter_type: 'follow_up', expected_state: 'DRAFT', expected_version: 2, context_hint: 'reality', chief_complaint: '合成原文', facts: {}, input: frozen.input,
      frozen_input_ref: { input_snapshot_id: 'f', confirmation_receipt_id: 'r', fact_envelope_hash: frozen.fact_envelope_hash } };
    const reference = { generation_id: 'gen-one', run_id: 'run-one', reasoning_record_uri: 'viking://resources/users/test/profiles/p/episodes/e/reasoning/r.json', review_record_uri: 'viking://resources/users/test/profiles/p/episodes/e/reviews/r.json', reasoning_round: 1, review_version: 1 };
    const data = { generation_id: 'gen-one', awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION', inference: { _ledger_ref: reference, syndrome: '合成候选' }, review: { review_version: 1, decision: 'pass' } };
    const response = { status: 202, body: { command_id: command.command_id, workflow_id: 'w', result: 'accepted', current_state: data.awaiting_state, current_version: 9, data } };
    const record: LocalFeedback = { schema_version: 'local_feedback.v2', principal_id: 'principal', server_instance_id: 'instance', session, message_delivery: null, operation_intent: null,
      analysis_command: command, analysis_phase: 'response_saved', analysis_outcome: response,
      analysis_binding: { schema_version: 'feedback_analysis_binding.v1', session_id: 's', profile_id: 'p', source_episode_id: null, source_note_id: null, target_episode_id: 'e', scope_choice: 'new_episode', workflow_id: 'w', principal_id: 'principal', server_instance_id: 'instance', identity_fingerprint: session.identity_fingerprint, session_version: 2, input_snapshot_id: 'f', confirmation_receipt_id: 'r', fact_envelope_hash: frozen.fact_envelope_hash } };
    const applied = { profile_id: 'p', episode_id: 'e', workflow_id: 'w', generation_id: data.generation_id, state_version: 9, inference: data.inference, review: data.review, capability: structuredClone(capability) };
    return { record, frozen, response, applied };
  }
  it.each(['missing_binding', 'wrong_target', 'wrong_version', 'wrong_principal', 'wrong_ref', 'failed_outcome', 'incomplete_outcome', 'changed_facts', 'changed_scope_hash', 'missing_frozen'])('已应用例外完整校验%s，坏记录零改写', async fault => {
    const f = completedAnalysis();
    if (fault === 'missing_binding') delete (f.record.analysis_binding as any).input_snapshot_id;
    if (fault === 'wrong_target') f.record.analysis_binding!.target_episode_id = 'other';
    if (fault === 'wrong_version') f.record.analysis_binding!.session_version = 3;
    if (fault === 'wrong_principal') f.record.analysis_binding!.principal_id = 'other';
    if (fault === 'wrong_ref') (f.record.analysis_command!.frozen_input_ref as any).input_snapshot_id = 'other';
    if (fault === 'failed_outcome') f.response.body.result = 'rejected';
    if (fault === 'incomplete_outcome') delete (f.response.body as any).data;
    if (fault === 'changed_facts') f.frozen.fact_envelope.facts = [{ status: 'observed', value: '未确认' }];
    if (fault === 'changed_scope_hash') f.frozen.receipt.scope_hash = 'b'.repeat(64);
    const read = stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: fault === 'missing_frozen' ? {} : { f: f.frozen } });
    const original = read();
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: f.applied } as any)).toEqual({ status: 'unknown' });
    expect(read()).toEqual(original);
  });
  it.each(['execution_structure', 'query_uri', 'fragment_uri', 'escaped_uri', 'wrong_instance'])('独立反证完整分析证明%s', async fault => {
    const f = completedAnalysis();
    if (fault === 'execution_structure') {
      f.frozen.execution_binding = { report: null };
      f.frozen.receipt.execution_binding_sha256 = createHash('sha256').update(canonicalJson(f.frozen.execution_binding)).digest('hex');
    }
    const ref = f.applied.inference._ledger_ref;
    if (fault === 'query_uri') ref.reasoning_record_uri = 'viking://resources/test/profiles/other/episodes/other/reasoning/x.json?hint=/profiles/p/episodes/e/';
    if (fault === 'fragment_uri') ref.review_record_uri = 'viking://resources/test/profiles/other/episodes/other/reviews/x.json#/profiles/p/episodes/e/';
    if (fault === 'escaped_uri') ref.reasoning_record_uri = 'viking://resources/test/profiles/p/episodes/e/reasoning/../other/r.json';
    const applied = { ...f.applied, capability: { ...capability, server_instance_id: fault === 'wrong_instance' ? 'new-instance' : 'instance' } };
    const read = stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } }); const original = read();
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: applied } as any)).toEqual({ status: 'unknown' });
    expect(read()).toEqual(original);
  });
  it.each(['valid', 'message', 'version', 'inner_hash'])('完整非空执行报告正常通过并拒绝错来源：%s', async fault => {
    const f = completedAnalysis();
    const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
    const report = { state: 'executed', actual_description: '合成执行反馈原文', reported_at: 3, started_at: 1, stopped_at: 2 };
    f.record.session.messages = [{ message_id: 'execution-message', role: 'operator', text: '合成执行反馈原文' }] as any;
    f.record.session.execution_report = report as any;
    f.record.session.execution_report_message_id = 'execution-message';
    f.record.session.execution_report_version = 1;
    f.frozen.execution_binding = { report, message_id: 'execution-message', version: 1, report_sha256: hash(report) };
    f.frozen.input.confirmed_execution_report = report;
    if (fault === 'message') f.frozen.execution_binding.message_id = 'wrong-message';
    if (fault === 'version') f.frozen.execution_binding.version = 2;
    if (fault === 'inner_hash') f.frozen.execution_binding.report_sha256 = 'b'.repeat(64);
    f.frozen.receipt.execution_binding_sha256 = hash(f.frozen.execution_binding);
    const read = stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } });
    const before = read();
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: f.applied })).toEqual({ status: fault === 'valid' ? 'clear' : 'unknown' });
    expect(read()).toEqual(before);
  });
  it('同三元组不同候选或正文不能借已应用例外放行', async () => {
    const f = completedAnalysis(); stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } });
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: f.applied } as any)).toEqual({ status: 'clear' });
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: { ...f.applied, generation_id: 'gen-other' } } as any)).toEqual({ status: 'unknown' });
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: { ...f.applied, inference: { ...f.applied.inference, syndrome: '旧引用伪装的新正文' } } } as any)).toEqual({ status: 'unknown' });
  });
  it.each(['valid', 'draft_id', 'version', 'generation', 'scope', 'reference', 'deleting'])('当前新候选的公开草稿证明%s', async fault => {
    const f = completedAnalysis(); stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } });
    const inference = structuredClone(f.applied.inference); Object.assign(inference._ledger_ref, { generation_id: 'gen-two', run_id: 'run-two', review_version: 2 });
    const review = { review_version: 2, decision: 'pass' };
    const draft: any = { schema_version: 'pending_draft.v1', draft_id: 'draft-two', profile_id: 'p', episode_id: 'e', workflow_id: 'w', generation_id: 'gen-two', state_version: 10, status: 'pending', inference: structuredClone(inference), review };
    const receipt: any = { schema_version: 'draft_receipt.v1', draft_id: 'draft-two', state_version: 10, generation_id: 'gen-two', status: 'pending', scope: { profile_id: 'p', episode_id: 'e', workflow_id: 'w' } };
    const draftInspection: any = { result: 'inspected', schema_version: 'draft_inspect.v1', status: 'present', restorable: true, delete_status_known: true, block_reason: null, scope: { profile_id: 'p', episode_id: 'e' }, draft, receipt };
    if (fault === 'draft_id') receipt.draft_id = 'wrong';
    if (fault === 'version') receipt.state_version = 9;
    if (fault === 'generation') receipt.generation_id = 'other';
    if (fault === 'scope') receipt.scope.profile_id = 'other';
    if (fault === 'reference') draft.inference._ledger_ref.run_id = 'unrelated';
    if (fault === 'deleting') { draftInspection.restorable = false; draftInspection.block_reason = 'deleting'; }
    const applied = { ...f.applied, generation_id: 'gen-two', state_version: 10, inference, review, draftInspection };
    expect(await inspectLocalOperationIntents({ allowAppliedAnalysis: applied })).toEqual({ status: fault === 'valid' ? 'clear' : 'unknown' });
  });
  it('关闭墓碑不能豁免坏绑定，合法完整已关闭记录可跨实例但不跨主体', async () => {
    const f = completedAnalysis(); const read = stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } });
    localStorage.setItem('tcm-next.recoverable-closed.v1.w', JSON.stringify({ version: 1, workflowId: 'w', closed: true }));
    expect(await inspectLocalOperationIntents({ principalId: 'principal', serverInstanceId: 'new-instance' })).toEqual({ status: 'clear' });
    expect(await inspectLocalOperationIntents({ principalId: 'other', serverInstanceId: 'new-instance' })).toEqual({ status: 'unknown' });
    const broken = read(); delete (broken.feedback_sessions.s as any).analysis_binding.fact_envelope_hash;
    stores(broken); expect(await inspectLocalOperationIntents()).toEqual({ status: 'unknown' });
  });
  it('完整原命令展示交接可放行，持久原记录任一变化不得豁免', async () => {
    const f = completedAnalysis(); stores({ feedback_sessions: { s: f.record as any }, feedback_frozen_inputs: { f: f.frozen } });
    expect(await inspectLocalOperationIntents({ allowAnalysisHandoff: { record: f.record, response: f.response, capability: f.applied.capability } } as any)).toEqual({ status: 'clear' });
    expect(await inspectLocalOperationIntents({ allowAnalysisHandoff: { record: { ...f.record, draft_text: '另一标签编辑' }, response: f.response, capability: f.applied.capability } } as any)).toEqual({ status: 'unknown' });
  });
  it('新操作CAS涵盖UI草稿而非只比较session/operation', async () => {
    const expected = completedAnalysis().record; delete expected.analysis_command; delete expected.analysis_binding; delete expected.analysis_outcome; delete expected.analysis_phase;
    const current = { ...expected, ui_draft: { edit_revision: 1, updated_at: 1, draft_text: '另一窗口新编辑' } };
    const read = stores({ feedback_sessions: { s: current as any }, feedback_frozen_inputs: {} }); const original = read();
    await expect(stageFeedbackOperation(expected, 'complete', { command_id: 'new-operation', expected_version: 2 }, capability)).rejects.toThrow('本地操作冲突');
    expect(read()).toEqual(original);
  });
  it('持久确认槽阻断新反馈创建，原槽与IDB均保持', async () => {
    const { writeConfirmIntent, readConfirmIntent } = await import('./confirmIntent');
    const read = stores();
    expect(writeConfirmIntent({ schema_version: 'confirm_intent.v1', command_id: 'original-confirm',
      request_body: { profile_id: 'p', episode_id: 'e', workflow_id: 'w' }, scope: { profile_id: 'p', episode_id: 'e', workflow_id: 'w' }, phase: 'uncertain', created_at: 1, updated_at: 1 }).ok).toBe(true);
    const original = readConfirmIntent();
    const intent: FeedbackCreateIntentV1 = { schema_version: 'feedback_create_intent.v1', key: 'active', phase: 'intent', response: null,
      principal_id: 'principal', server_instance_id: 'instance', created_at: 1, legacy_original: null,
      request: { command_id: 'new-create', expected_version: 0, profile_id: 'other', source_episode_id: null, source_note_id: null } };
    await expect(stageStoredFeedbackCreateIntent(intent, capability)).rejects.toThrow('未决操作');
    expect(readConfirmIntent()).toEqual(original);
    expect(read()).toEqual({});
  });

  it('残留删档意图仅阻断相关档案及未指定范围的检查', async () => {
    localStorage.setItem('tcm-next.profile-delete-intent.v1.A', JSON.stringify({
      profile_id: 'A', server_deleted: false, request: { command_id: 'original-delete' },
    }));
    expect(await inspectLocalOperationIntents({ profileIds: [null, 'B'] })).toEqual({ status: 'clear' });
    expect(await inspectLocalOperationIntents({ profileIds: ['A'] })).toEqual({ status: 'pending' });
    expect(await inspectLocalOperationIntents()).toEqual({ status: 'pending' });
  });

  it('本地目录完整空态可放行，损坏会话不可冒充空态', async () => {
    const { inspectLocalOperationIntents } = await import('./feedbackLocal');
    expect(await inspectLocalOperationIntents()).toEqual({ status: 'clear' });
    const read = stores({ feedback_sessions: { bad: { session: { feedback_session_id: 'bad' } } } });
    const original = read();
    expect(await inspectLocalOperationIntents()).toEqual({ status: 'unknown' });
    expect(read()).toEqual(original);
  });

  it.each([200, 201])('创建首响应%s保存后GET完全一致才原子安装会话并清除原意图', async status => {
    const read = stores();
    const intent: FeedbackCreateIntentV1 = { schema_version: 'feedback_create_intent.v1', key: 'active', phase: 'intent', response: null,
      principal_id: 'principal', server_instance_id: 'instance', created_at: 1, legacy_original: null,
      request: { command_id: 'create', expected_version: 0, profile_id: 'p', source_episode_id: null, source_note_id: null } };
    const remote = { feedback_session_id: 's', workflow_id: 'w', identity_fingerprint: 'i', profile_id: 'p', source_episode_id: null, source_note_id: null, source_revision: null } as any;
    const staged = await stageStoredFeedbackCreateIntent(intent, capability);
    const saved = await saveStoredFeedbackCreateResponse(staged, { status, body: { session: remote } }, capability);
    expect(() => applyStoredFeedbackCreate(saved, { ...remote, workflow_id: 'wrong' }, capability)).toThrow();
    expect(read().feedback_sessions.__feedback_create_active__).toBeTruthy();
    const result = await applyStoredFeedbackCreate(saved, remote, capability);
    expect(result.principal_id).toBe('principal'); expect(read().feedback_sessions.__feedback_create_active__).toBeUndefined();
    expect(read().feedback_sessions.s).toEqual(result);
  });
  it.each([false, true])('冻结→分析原子交接，篡改快照=%s时保留freeze且不提交analysis', async tampered => {
    const session: any = { schema_version: 'feedback_session.v1', feedback_session_id: 's', identity_fingerprint: 'i', profile_id: 'p', workflow_id: 'w', source_episode_id: null,
      source_note_id: null, source_revision: null, target_episode_id: 'e', scope_choice: 'new_episode', frozen_snapshot_id: 'f', version: 2, status: 'frozen' };
    const frozen = { session_id: 's', input_snapshot_id: 'f', profile_id: 'p', workflow_id: 'w', identity_fingerprint: 'i', source_revision: null,
      episode_id: 'e', scope_choice: 'new_episode', receipt: { session_version: 2, receipt_id: 'r' }, fact_envelope_hash: 'h', input: { chief_complaint: '头痛' } };
    const record: LocalFeedback = { schema_version: 'local_feedback.v2', principal_id: 'principal', server_instance_id: 'instance', session, message_delivery: null,
      operation_intent: { schema_version: 'feedback_operation_intent.v1', action: 'freeze', command_id: 'c', request: { command_id: 'c', expected_version: 1 },
        session_id: 's', profile_id: 'p', source_episode_id: null, target_episode_id: 'e', workflow_id: 'w', principal_id: 'principal', server_instance_id: 'instance',
        expected_version: 1, phase: 'response_saved', response_status: 200, response_body: { frozen_input: frozen } } };
    const read = stores({ feedback_sessions: { s: record as any }, feedback_frozen_inputs: { f: { ...frozen, fact_envelope_hash: tampered ? 'wrong' : 'h' } } });
    const command = { command_id: 'analysis', workflow_id: 'w', profile_id: 'p', episode_id: 'e', channel: 'workbench', encounter_type: 'follow_up', expected_state: 'DRAFT', expected_version: 2, context_hint: 'reality', chief_complaint: '头痛', facts: {}, input: frozen.input, frozen_input_ref: { input_snapshot_id: 'f', confirmation_receipt_id: 'r', fact_envelope_hash: 'h' } };
    if (tampered) {
      await expect(stageAnalysis(record, command)).rejects.toThrow('不匹配');
      expect((read().feedback_sessions.s as any).operation_intent).toEqual(record.operation_intent);
      expect((read().feedback_sessions.s as any).analysis_command).toBeUndefined();
    } else {
      const staged = await stageAnalysis(record, command);
      expect(staged.operation_intent).toBeNull(); expect(staged.analysis_phase).toBe('intent'); expect(staged.analysis_command).toEqual(command);
      const saved = await saveAnalysisOutcome(staged, { command_id: 'analysis', workflow_id: 'w', result: 'accepted' });
      const closed = vi.fn(async () => { throw new Error('workflow_closed'); });
      await expect(recoverAnalysisOutcome(saved, closed)).rejects.toThrow('workflow_closed');
      expect(closed).toHaveBeenCalledWith(command);
      expect((read().feedback_sessions.s as any).analysis_outcome).toEqual(saved.analysis_outcome);
      const remote = { status: 202, body: { command_id: 'analysis', workflow_id: 'w', result: 'accepted', data: { restored: true } } };
      const inspect = vi.fn(async () => remote);
      expect((await recoverAnalysisOutcome(saved, inspect)).analysis_outcome).toEqual(remote);
      await expect(recoverAnalysisOutcome(saved, async () => ({ ...remote, body: { ...remote.body, workflow_id: 'other' } }))).rejects.toThrow('不可核验');
      await expect(stageAnalysis(record, command)).rejects.toThrow();
      expect((read().feedback_sessions.s as any).analysis_command).toEqual(command);
    }
  });
});

describe('隔离意图事务原语（事务替身）', () => {
  function mockDatabase() {
    let stored: IsolatedFeedbackIntent | undefined;
    let queue = Promise.resolve();
    const db = { name: 'test-only', transaction: () => {
      const tx: any = { error: null };
      let aborted = false;
      tx.abort = () => { aborted = true; tx.onabort?.(); };
      tx.objectStore = () => ({
        get: () => {
          const request: any = {};
          queue = queue.then(() => new Promise<void>(resolve => queueMicrotask(() => {
            request.result = stored && structuredClone(stored);
            request.onsuccess();
            if (!aborted) tx.oncomplete?.();
            resolve();
          })));
          return request;
        },
        put: (value: IsolatedFeedbackIntent) => { stored = structuredClone(value); },
      });
      return tx;
    } } as unknown as IDBDatabase;
    return { db, read: () => stored };
  }
  const intent: IsolatedFeedbackIntent = { key: 'create', command_id: 'c1', server_instance_id: 'i1', request: { profile_id: 'p1' }, phase: 'intent', revision: 0 };
  it('先提交意图，竞争创建只允许一个成功', async () => {
    const { db, read } = mockDatabase();
    const result = await Promise.allSettled([updateIsolatedFeedbackIntent(db, 'intents', 'create', null, intent), updateIsolatedFeedbackIntent(db, 'intents', 'create', null, { ...intent, command_id: 'c2' })]);
    expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(read()).toEqual(intent);
  });
  it('保存响应并拒绝旧版本或变更原请求覆盖', async () => {
    const { db, read } = mockDatabase();
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', null, intent);
    await expect(updateIsolatedFeedbackIntent(db, 'intents', 'create', 0, { ...intent, revision: 1, request: { profile_id: 'p2' } })).rejects.toThrow('意图冲突');
    const saved: IsolatedFeedbackIntent = { ...intent, phase: 'response_saved', revision: 1, response: { id: 's1' } };
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', 0, saved);
    await expect(updateIsolatedFeedbackIntent(db, 'intents', 'create', 0, { ...intent, revision: 1 })).rejects.toThrow('意图冲突');
    expect(read()).toEqual(saved);
  });
  it('uncertain 不可重新转为 intent 或覆盖响应', async () => {
    const { db, read } = mockDatabase();
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', null, intent);
    const uncertain: IsolatedFeedbackIntent = { ...intent, phase: 'uncertain', revision: 1 };
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', 0, uncertain);
    await expect(updateIsolatedFeedbackIntent(db, 'intents', 'create', 1, { ...intent, revision: 2 })).rejects.toThrow('意图冲突');
    expect(read()).toEqual(uncertain);
  });
  it('事务中止不报告保存成功', async () => {
    const db = { name: 'test-only', transaction: () => {
      const tx: any = { error: new Error('写入失败') };
      tx.objectStore = () => ({ get: () => {
        const request: any = {};
        queueMicrotask(() => { request.result = undefined; request.onsuccess(); queueMicrotask(() => tx.onabort()); });
        return request;
      }, put: () => undefined });
      return tx;
    } } as unknown as IDBDatabase;
    await expect(updateIsolatedFeedbackIntent(db, 'intents', 'create', null, intent)).rejects.toThrow('写入失败');
  });
  it('崩溃后未保存响应一律只读，已保存响应只可核验', () => {
    expect(isolatedFeedbackRecovery(intent)).toBe('read_only');
    expect(isolatedFeedbackRecovery({ ...intent, phase: 'uncertain' })).toBe('read_only');
    const saved: IsolatedFeedbackIntent = { ...intent, phase: 'response_saved', response: { status: 200 } };
    expect(isolatedFeedbackRecovery(saved)).toBe('response_requires_verification');
    expect(isolatedFeedbackRecovery({ ...saved, response: undefined })).toBe('read_only');
  });
  it('对象字段顺序不同视为相同请求，但同键不同值不能覆盖', async () => {
    const { db, read } = mockDatabase();
    const first = { ...intent, request: { a: 1, b: { x: 2, y: 3 } } };
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', null, first);
    const saved: IsolatedFeedbackIntent = { ...first, request: { b: { y: 3, x: 2 }, a: 1 }, revision: 1, phase: 'response_saved', response: { status: 200 } };
    await updateIsolatedFeedbackIntent(db, 'intents', 'create', 0, saved);
    expect(read()).toEqual(saved);
  });
  it('提交前复制请求，后续修改不会改变持久意图', async () => {
    const { db, read } = mockDatabase();
    const request = { nested: { value: 'original' } };
    const pending = updateIsolatedFeedbackIntent(db, 'intents', 'create', null, { ...intent, request });
    request.nested.value = 'changed';
    await pending;
    expect(read()?.request).toEqual({ nested: { value: 'original' } });
  });
  it.each([new Date(), new Map(), { value: NaN }, { value: undefined }, Array(1)])('拒绝非 JSON 请求 %o', async bad => {
    const { db, read } = mockDatabase();
    await expect(updateIsolatedFeedbackIntent(db, 'intents', 'create', null, { ...intent, request: { bad } })).rejects.toThrow();
    expect(read()).toBeUndefined();
  });
  it('拒绝访问生产数据库', async () => {
    await expect(updateIsolatedFeedbackIntent({ name: 'TCMNextLocal' } as IDBDatabase, 'intents', 'create', null, intent)).rejects.toThrow('禁止访问');
  });
});
describe('反馈本地保存适配器', () => {
  it('旧expected_revision被拒绝，不写入覆盖其他窗口', async () => {
    const put = database({ session: {}, ui_draft: { edit_revision: 4, updated_at: 1, chief_source_snippet: '其他窗口' } } as LocalFeedback);
    await expect(saveUiDraft('s', { chief_source_snippet: '旧窗口' }, 3)).rejects.toThrow('另一窗口');
    expect(put).not.toHaveBeenCalled();
  });
  it('匹配revision才递增，调用方patch不能改写revision', async () => {
    const put = database({ session: {}, ui_draft: { edit_revision: 4, updated_at: 1 } } as LocalFeedback);
    const saved = await saveUiDraft('s', { chief_source_snippet: '新片段', edit_revision: 99 }, 4);
    expect(saved.ui_draft?.edit_revision).toBe(5); expect(put).toHaveBeenCalledOnce();
  });
  it.each([{ command_id: 'wrong', workflow_id: 'w1' }, { command_id: 'c1', workflow_id: 'wrong' }])('分析响应身份不匹配时禁止保存：%o', async identity => {
    const record = { session: { version: 1, workflow_id: 'w1' }, analysis_command: { command_id: 'c1', workflow_id: 'w1' }, analysis_phase: 'intent', message_delivery: null, server_instance_id: 'instance' } as unknown as LocalFeedback;
    const put = database(record);
    await expect(saveAnalysisOutcome(record, { ...identity, result: 'accepted' })).rejects.toThrow('分析响应');
    expect(put).not.toHaveBeenCalled();
  });
  it('写后读回不一致时拒绝确认创建意图', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
    expect(() => saveFeedbackCreateIntent({ command_id: 'id' } as FeedbackCreateIntent)).toThrow('未确认保存');
  });
});
