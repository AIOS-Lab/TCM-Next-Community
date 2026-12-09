// 组件单元层：真实面板事件驱动；网络与IndexedDB边界使用替身，不代表真实集成。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FeedbackPanel from './FeedbackPanel';
import { createHash, webcrypto } from 'node:crypto';
import * as api from '../../api/feedback';
import * as local from '../../lib/feedbackLocal';
import { openFeedbackAnalysis, snapshotFromState, useWorkbenchStore } from '../../store/useWorkbenchStore';

vi.mock('../../api/feedback', async importOriginal => ({ ...await importOriginal<typeof import('../../api/feedback')>(), instanceId: vi.fn(), getPrincipal: vi.fn(), sampleRequest: vi.fn(), sampleResponse: vi.fn(), resetPrincipal: vi.fn(), feedbackAction: vi.fn(), messageHash: vi.fn() }));
vi.mock('../../lib/feedbackLocal', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/feedbackLocal')>(), recoverAnalysisOutcome: vi.fn(), listLocalFeedback: vi.fn(), createLocalFeedback: vi.fn(), getFrozen: vi.fn(), saveUiDraft: vi.fn(), stageAnalysis: vi.fn(), saveAnalysisOutcome: vi.fn(), markUncertain: vi.fn(), archiveMessage: vi.fn(), saveSession: vi.fn(), stageMessage: vi.fn(), saveMessageResponse: vi.fn(), runFeedbackOperation: vi.fn(), recoverFeedbackOperation: vi.fn(), readStoredFeedbackCreateIntent: vi.fn(), stageStoredFeedbackCreateIntent: vi.fn(), saveStoredFeedbackCreateResponse: vi.fn(), applyStoredFeedbackCreate: vi.fn() }));
const profile = { profile_id: 'p1', name: '测试档案', gender: 'unknown', birth_year: null } as api.Profile;
const session = { source_revision: { schema_version: 'source_episode_revision.v1', profile_id: 'p1', episode_id: 'source', metadata_sha256: 'a'.repeat(64) }, feedback_session_id: 's1', profile_id: 'p1', workflow_id: 'w1', source_episode_id: 'source', source_note_id: null, identity_fingerprint: 'identity', version: 1, summary_version: 1, updated_at: 1, status: 'open', messages: [], candidate_changes: [] } as unknown as api.FeedbackSession;
const record = () => ({ schema_version: 'local_feedback.v2', principal_id: 'principal', session: { ...session, source_revision: { schema_version: 'source_episode_revision.v1', profile_id: 'p1', episode_id: 'source', metadata_sha256: 'a'.repeat(64) } }, server_instance_id: 'instance', message_delivery: null, draft_text: '' } as local.LocalFeedback);
beforeEach(() => {
  vi.clearAllMocks(); vi.mocked(local.recoverAnalysisOutcome).mockImplementation(async r => { if (r.analysis_phase !== 'response_saved') throw new Error('分析结果未知，只读保留原命令，不重发'); return { ...r, analysis_outcome: (r.analysis_outcome as { body?: unknown })?.body ? r.analysis_outcome : { status: 202, body: r.analysis_outcome } }; }); localStorage.clear(); useWorkbenchStore.getState().reset();
  vi.mocked(api.instanceId).mockResolvedValue('instance');
  vi.mocked(api.sampleResponse).mockImplementation(async (...args) => ({ status: 202, body: await api.sampleRequest(...args) }));
  vi.mocked(api.getPrincipal).mockResolvedValue({ principal_id: 'principal' } as Awaited<ReturnType<typeof api.getPrincipal>>);
  vi.mocked(local.listLocalFeedback).mockResolvedValue([]);
  vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/system/clinical-runtime' ? {} : path === '/system/feedback-write-capability' ? { feedback_write_capability: { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true, principal_id: 'principal', server_instance_id: 'instance' } } : { session } as never);
  vi.mocked(local.applyStoredFeedbackCreate).mockResolvedValue(record());
  vi.mocked(local.readStoredFeedbackCreateIntent).mockResolvedValue(null);
  vi.mocked(local.stageStoredFeedbackCreateIntent).mockImplementation(async intent => intent);
  vi.mocked(local.saveStoredFeedbackCreateResponse).mockImplementation(async (intent, response) => ({ ...intent, phase: 'response_saved', response }));
  vi.mocked(local.applyStoredFeedbackCreate).mockResolvedValue(record());
  vi.mocked(local.runFeedbackOperation).mockImplementation(async r => r);
  vi.stubGlobal('fetch', vi.fn(async () => ({ status: 201, json: async () => ({ session }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
// Read-only IDB Adapter fixture with the actual field contract; the gate is real.
function seedAnalysisProof(r: local.LocalFeedback, patch: Record<string, unknown> = {}) {
  vi.stubGlobal('crypto', webcrypto);
  const hash = (value: unknown) => createHash('sha256').update(api.canonicalJson(value)).digest('hex');
  r.session = { ...r.session, schema_version: 'feedback_session.v1', identity_fingerprint: 'a'.repeat(64), status: 'frozen', frozen_snapshot_id: 'frozen', scope_choice: 'new_episode', target_episode_id: 'target' };
  const s = r.session;
  const envelope = { schema_version: 'sample_fact_envelope.v1', envelope_id: 'env', profile_id: 'p1', episode_id: 'target', facts: [], unobserved_keys: [], confirmed_at: 1, confirmed_by: 'principal' };
  const frozen: any = { input_snapshot_id: 'frozen', session_id: 's1', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', identity_fingerprint: s.identity_fingerprint, scope_choice: 'new_episode', source_revision: s.source_revision,
    state: 'frozen', runtime_manifest_ref: 'manifest', execution_binding: null, chief_complaint_binding: null, fact_envelope: envelope, fact_envelope_hash: hash(envelope),
    input: { schema_version: 'workbench_input.v3', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', feedback_session_id: 's1', source_episode_id: 'source', chief_complaint: '', facts: [], confirmed_execution_report: null, captured_at: 1, captured_config_revision: 'manifest', ...patch },
    receipt: { receipt_id: 'receipt', command_id: '8ae05013-d886-41ca-94c5-fcbd05d92022', session_version: s.version, summary_version: s.summary_version, selected_hash: hash([]),
      scope_hash: hash({ identity_fingerprint: s.identity_fingerprint, session_id: 's1', profile_id: 'p1', source_episode_id: 'source', source_note_id: null, source_revision: s.source_revision, scope_choice: 'new_episode', target_episode_id: 'target' }), source_revision: s.source_revision, execution_binding_sha256: hash(null), confirmed_at: 1 } };
  r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', channel: 'workbench', encounter_type: 'follow_up', expected_state: 'DRAFT', expected_version: s.version, context_hint: 'reality', chief_complaint: frozen.input.chief_complaint, facts: {}, input: frozen.input,
    frozen_input_ref: { input_snapshot_id: 'frozen', confirmation_receipt_id: 'receipt', fact_envelope_hash: frozen.fact_envelope_hash } };
  r.operation_intent = null; r.analysis_phase = 'response_saved';
  r.analysis_binding = { schema_version: 'feedback_analysis_binding.v1', session_id: 's1', profile_id: 'p1', source_episode_id: 'source', source_note_id: null, target_episode_id: 'target', scope_choice: 'new_episode', workflow_id: 'w1', principal_id: 'principal', server_instance_id: 'instance', identity_fingerprint: s.identity_fingerprint, session_version: s.version, input_snapshot_id: 'frozen', confirmation_receipt_id: 'receipt', fact_envelope_hash: frozen.fact_envelope_hash };
  const ref = { generation_id: 'gen-analysis', run_id: 'run-analysis', reasoning_record_uri: 'viking://resources/test/profiles/p1/episodes/target/reasoning/r.json', review_record_uri: 'viking://resources/test/profiles/p1/episodes/target/reviews/r.json', reasoning_round: 1, review_version: 1 };
  r.analysis_outcome = { status: 202, body: { command_id: 'analysis', workflow_id: 'w1', result: 'accepted', current_state: 'AWAITING_OPERATOR_CONFIRMATION', current_version: 9,
    data: { generation_id: 'gen-analysis', awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION', inference: { _ledger_ref: ref }, review: { decision: 'pass', review_version: 1 } } } };
  vi.mocked(local.getFrozen).mockResolvedValue(frozen);
  vi.stubGlobal('indexedDB', { open: () => {
    const request: any = {};
    queueMicrotask(() => { request.result = { objectStoreNames: { contains: () => true }, close() {}, transaction: () => {
      const tx: any = {}; let pending = 0;
      tx.objectStore = (name: string) => ({ getAll: () => {
        const read: any = {}; pending++;
        queueMicrotask(() => { read.result = [structuredClone(name === 'feedback_sessions' ? r : frozen)]; read.onsuccess(); pending--;
          queueMicrotask(() => { if (!pending) tx.oncomplete?.(); }); }); return read;
      } }); return tx;
    } }; request.onsuccess(); }); return request;
  } });
  return frozen;
}
async function openPanel(r?: local.LocalFeedback) {
  if (r) vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
  render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
  await waitFor(() => expect(screen.queryByText('暂无本地会话。点击新建交流后才创建临时会话。') || screen.queryByText('已读取本地暂存；未自动重发任何请求。')).toBeTruthy());
}
describe('反馈生产调用路径', () => {
  it('已保存成功分析无需恢复展示即可新起交流，旧执行报告不复制', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen';
    r.analysis_phase = 'response_saved';
    r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' };
    r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'accepted', data: {} };
    r.ui_draft = { edit_revision: 1, updated_at: 1, execution_state: 'executed', execution_description: '旧执行描述' };
    await openPanel(r);
    fireEvent.click(screen.getByText('新建独立反馈'));
    await waitFor(() => expect(local.applyStoredFeedbackCreate).toHaveBeenCalled());
    expect((screen.getByLabelText('实际执行描述') as HTMLInputElement).value).toBe('');
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it('关闭墓碑阻止旧分析缓存恢复，当前现场不变且不发模型请求', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen';
    r.analysis_phase = 'response_saved';
    r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' };
    r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'accepted', data: {} };
    localStorage.setItem('tcm-next.recoverable-closed.v1.w1', JSON.stringify({ version: 1, workflowId: 'w1', closed: true }));
    await openPanel(r);
    const workflow = useWorkbenchStore.getState().workflowId;
    fireEvent.click(screen.getByText('恢复已记录分析展示'));
    expect((await screen.findByRole('alert')).textContent).toContain('已归档');
    expect(useWorkbenchStore.getState().workflowId).toBe(workflow);
    expect(local.getFrozen).not.toHaveBeenCalled();
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it('同scope新起独立交流不继承旧执行描述和状态', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen'; r.analysis_phase = 'response_saved';
    r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' };
    r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'rejected' };
    r.ui_draft = { edit_revision: 1, updated_at: 1, execution_state: 'executed', execution_description: '旧交流执行描述', scope_choice: 'new_episode' };
    vi.mocked(local.getFrozen).mockResolvedValue({ input_snapshot_id: 'frozen', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', receipt: { session_version: 1 }, input: {} } as unknown as api.FrozenInput);
    await openPanel(r);
    fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByText('新建独立反馈'));
    await waitFor(() => expect(local.applyStoredFeedbackCreate).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByLabelText('实际执行描述') as HTMLInputElement).value).toBe(''));
    expect((screen.getByLabelText('实际执行状态') as HTMLSelectElement).value).toBe('unknown');
    expect((screen.getByText('关联分析记录').closest('fieldset')!.querySelector('select') as HTMLSelectElement).value).toBe('continue');
  });
  it.each(['resolve', 'reject'])('旧关闭等待草稿%s后不关闭新档案', async outcome => {
    const r = record();
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    let resolve!: (value: local.LocalFeedback) => void; let reject!: (reason: Error) => void;
    vi.mocked(local.saveUiDraft).mockReturnValue(new Promise((done, fail) => { resolve = done; reject = fail; }));
    const onClose = vi.fn();
    const view = render(<FeedbackPanel profile={profile} sourceEpisode="source" onClose={onClose} />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    fireEvent.click(screen.getByLabelText('关闭反馈'));
    await waitFor(() => expect(local.saveUiDraft).toHaveBeenCalled());
    vi.mocked(local.listLocalFeedback).mockResolvedValue([]);
    view.rerender(<FeedbackPanel profile={{ ...profile, profile_id: 'other' }} sourceEpisode="source" onClose={onClose} />);
    await screen.findByText('暂无本地会话。点击新建交流后才创建临时会话。');
    await act(async () => { if (outcome === 'resolve') resolve(r); else reject(new Error('本地失败')); });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('A到B再回A旧归档不覆盖新输入且旧finally不释放新操作锁', async () => {
    const r = record(); r.message_delivery = { phase: 'response_saved', request: { text: '旧原话' } } as local.Delivery;
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    let finishOld!: (value: local.LocalFeedback) => void;
    vi.mocked(local.archiveMessage).mockReturnValue(new Promise(done => { finishOld = done; }));
    const view = render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    fireEvent.click(screen.getByText('查看发送结果'));
    await waitFor(() => expect(local.archiveMessage).toHaveBeenCalled());
    vi.mocked(local.listLocalFeedback).mockResolvedValue([]);
    view.rerender(<FeedbackPanel profile={{ ...profile, profile_id: 'other' }} sourceEpisode="source" embedded />);
    await screen.findByText('暂无本地会话。点击新建交流后才创建临时会话。');
    const fresh = { ...r, message_delivery: null, draft_text: '回到A的新输入' };
    vi.mocked(local.listLocalFeedback).mockResolvedValue([fresh]);
    view.rerender(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    let finishNew!: (value: local.LocalFeedback) => void;
    vi.mocked(local.runFeedbackOperation).mockReturnValue(new Promise(done => { finishNew = done; }));
    vi.mocked(local.saveSession).mockResolvedValue(fresh);
    fireEvent.click(screen.getByText('确认关联'));
    await waitFor(() => expect(local.runFeedbackOperation).toHaveBeenCalled());
    await act(async () => { finishOld({ ...r, message_delivery: null }); });
    expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).value).toBe('回到A的新输入');
    expect((screen.getByText('确认关联').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    await act(async () => { finishNew(fresh); });
    await waitFor(() => expect((screen.getByText('确认关联').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(false));
  });
  it.each([false, true])('创建迟到完成仅清原意图，保留较新意图=%s', async newer => {
    vi.mocked(local.listLocalFeedback).mockResolvedValue([]);
    let finish!: (value: local.LocalFeedback) => void;
    vi.mocked(local.applyStoredFeedbackCreate).mockReturnValue(new Promise(done => { finish = done; }));
    const view = render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('暂无本地会话。点击新建交流后才创建临时会话。');
    fireEvent.click(screen.getByText('新建反馈'));
    await waitFor(() => expect(local.applyStoredFeedbackCreate).toHaveBeenCalled());
    const original = vi.mocked(local.stageStoredFeedbackCreateIntent).mock.calls[0][0];
    view.rerender(<FeedbackPanel profile={{ ...profile, profile_id: 'other' }} sourceEpisode="source" embedded />);
    await screen.findByText('暂无本地会话。点击新建交流后才创建临时会话。');
    if (newer) local.saveFeedbackCreateIntent({ ...original.request, command_id: 'newer-command', profile_id: 'other', principal_id: 'principal', server_instance_id: 'instance', created_at: 1 });
    await act(async () => { finish(record()); });
    expect(local.getFeedbackCreateIntent()?.command_id || null).toBe(newer ? 'newer-command' : null);
    expect(screen.queryByLabelText('记录本次近况')).toBeNull();
  });
  it.each(['recover', 'messages', 'scope', 'execution-report', 'complete', 'freeze'])('%s迟到不污染切换后的档案与输入', async action => {
    const r = record();
    r.session.messages = [{ message_id: 'm1', role: 'operator', text: '原话', recorded_at: 1 }];
    r.session.scope_choice = 'continue';
    if (action === 'recover') r.message_delivery = { phase: 'response_saved', request: { text: '原话' } } as local.Delivery;
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    let resolve!: (value: any) => void;
    const pending = new Promise<any>(done => { resolve = done; });
    vi.mocked(local.archiveMessage).mockReturnValue(pending);
    vi.mocked(local.runFeedbackOperation).mockReturnValue(pending);
    vi.mocked(fetch).mockImplementation(async () => { const value = await pending; return { status: 200, json: async () => value } as Response; });
    vi.mocked(local.saveSession).mockImplementation(async (_previous, next) => ({ ...r, session: next }));
    vi.mocked(local.saveMessageResponse).mockResolvedValue({ ...r, message_delivery: { phase: 'response_saved', request: { text: '原话' } } as local.Delivery });
    vi.mocked(local.stageMessage).mockImplementation(async () => ({ ...r, message_delivery: { phase: 'intent', request: { text: '原话' } } as local.Delivery }));
    vi.mocked(api.messageHash).mockResolvedValue('hash');
    const view = render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    if (action === 'messages') { fireEvent.change(screen.getByLabelText('记录本次近况'), { target: { value: '原话' } }); fireEvent.click(screen.getByText('暂存并发送原话')); }
    if (action === 'recover') fireEvent.click(screen.getByText('查看发送结果'));
    if (action === 'scope') fireEvent.click(screen.getByText('确认关联'));
    if (action === 'execution-report') {
      fireEvent.change(screen.getByLabelText('从本次原话选择诉求'), { target: { value: 'm1' } });
      fireEvent.change(screen.getByLabelText('实际执行描述'), { target: { value: '未执行' } });
      fireEvent.click(screen.getByText('保存实际执行'));
    }
    if (action === 'complete' || action === 'freeze') {
      if (action === 'complete') fireEvent.click(screen.getByLabelText('操作者原话'));
      fireEvent.click(screen.getByLabelText(/已逐项核对/));
      fireEvent.click(screen.getByText(action === 'complete' ? '仅保存本次勾选反馈' : '核对并保存分析资料'));
    }
    await waitFor(() => expect(action === 'recover' ? local.archiveMessage : action === 'messages' ? fetch : local.runFeedbackOperation).toHaveBeenCalled());
    const other = { ...r, session: { ...r.session, profile_id: 'other', feedback_session_id: 's2' }, draft_text: '新档案输入', message_delivery: null };
    vi.mocked(local.listLocalFeedback).mockResolvedValue([other]);
    vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/system/clinical-runtime' ? {} : { session: other.session } as never);
    view.rerender(<FeedbackPanel profile={{ ...profile, profile_id: 'other' }} sourceEpisode="source" embedded />);
    await act(async () => {
      resolve(action === 'recover' ? { ...r, message_delivery: null } : action === 'messages' ? { session: { ...r.session, version: 2 }, result: 'completed', feedback_id: 'old-feedback', frozen_input: {} } : { ...r, session: { ...r.session, version: 2 } });
      await pending;
    });
    await waitFor(() => expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).value).toBe('新档案输入'));
    if (action === 'messages') expect(local.saveMessageResponse).toHaveBeenCalledWith('s1', expect.anything(), expect.anything());
    if (action === 'scope' || action === 'execution-report' || action === 'freeze') expect(local.runFeedbackOperation).toHaveBeenCalledWith(r, action, expect.objectContaining({ expected_version: 1 }), expect.anything());
    expect(screen.queryByText(/old-feedback/)).toBeNull();
    expect(screen.getAllByText('原话').length).toBeGreaterThan(0);
  });
  it.each(['新编辑', '原话'])('恢复归档期间同scope新编辑%s不得被清空', async newText => {
    const r = record(); r.draft_text = '原话'; r.message_delivery = { phase: 'response_saved', request: { text: '原话' } } as local.Delivery;
    let resolve!: (value: local.LocalFeedback) => void;
    vi.mocked(local.archiveMessage).mockReturnValue(new Promise(done => { resolve = done; }));
    await openPanel(r); fireEvent.click(screen.getByText('查看发送结果'));
    await waitFor(() => expect(local.archiveMessage).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('记录本次近况'), { target: { value: '中间编辑' } });
    fireEvent.change(screen.getByLabelText('记录本次近况'), { target: { value: newText } });
    await act(async () => { resolve({ ...r, message_delivery: null, draft_text: '' }); });
    await waitFor(() => expect((screen.getByText('暂存并发送原话').closest('button') as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).value).toBe(newText);
  });
  it('创建意图写失败时不发送创建请求', async () => {
    await openPanel();
    const failure = vi.mocked(local.stageStoredFeedbackCreateIntent).mockRejectedValueOnce(new Error('quota'));
    fireEvent.click(screen.getByText('新建反馈'));
    await screen.findByRole('alert');
    expect(vi.mocked(api.sampleRequest).mock.calls.filter(([path]) => path === '/feedback-sessions')).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    failure.mockImplementation(async intent => intent);
  });
  it('创建请求失败后保留原持久命令ID，显式操作仍不重发', async () => {
    await openPanel();
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    vi.mocked(local.stageStoredFeedbackCreateIntent).mockImplementation(async intent => {
      vi.mocked(local.readStoredFeedbackCreateIntent).mockResolvedValue(intent); return intent;
    });
    fireEvent.click(screen.getByText('新建反馈')); await screen.findByRole('alert');
    const original = vi.mocked(local.stageStoredFeedbackCreateIntent).mock.calls[0][0];
    fireEvent.click(screen.getByText('新建反馈'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('已有创建意图'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await local.readStoredFeedbackCreateIntent()).toEqual(original);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string).command_id).toBe(original.request.command_id);
  });
  it('恢复表单编辑且失焦保存携带原revision，不恢复核对确认', async () => {
    const r = record(); r.ui_draft = { edit_revision: 7, updated_at: 1, chief_source_snippet: '原片段', execution_description: '原执行描述' };
    vi.mocked(local.saveUiDraft).mockResolvedValue({ ...r, ui_draft: { ...r.ui_draft, edit_revision: 8 } });
    await openPanel(r);
    expect((screen.getByLabelText('实际执行描述') as HTMLInputElement).value).toBe('原执行描述');
    fireEvent.change(screen.getByLabelText('实际执行描述'), { target: { value: '新执行描述' } });
    fireEvent.blur(screen.getByLabelText('实际执行描述'));
    await waitFor(() => expect(local.saveUiDraft).toHaveBeenCalledWith('s1', expect.objectContaining({ execution_description: '新执行描述' }), 7));
    expect((screen.getByLabelText(/已逐项核对/) as HTMLInputElement).checked).toBe(false);
  });
  it('已保存原话响应恢复归档后清空输入，不将已收录原话再次解锁发送', async () => {
    const r = record();
    r.draft_text = '已经收录的原话';
    r.message_delivery = { phase: 'response_saved', request: { text: r.draft_text } } as local.Delivery;
    vi.mocked(local.archiveMessage).mockResolvedValue({ ...r, draft_text: '', message_delivery: null });
    await openPanel(r);
    fireEvent.click(screen.getByText('查看发送结果'));
    await waitFor(() => expect(local.archiveMessage).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).value).toBe(''));
    expect((screen.getByText('暂存并发送原话').closest('button') as HTMLButtonElement).disabled).toBe(true);
    expect(api.feedbackAction).not.toHaveBeenCalled();
  });
  it('已保存原话响应归档失败仍保留输入和恢复入口，不重发', async () => {
    const r = record();
    r.draft_text = '尚待本地归档的原话';
    r.message_delivery = { phase: 'response_saved', request: { text: r.draft_text } } as local.Delivery;
    vi.mocked(local.archiveMessage).mockRejectedValue(new Error('本地归档事务失败'));
    await openPanel(r);
    fireEvent.click(screen.getByText('查看发送结果'));
    expect((await screen.findByRole('alert')).textContent).toContain('本地归档事务失败');
    expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).value).toBe(r.draft_text);
    expect(screen.getByText('查看发送结果')).toBeTruthy();
    expect(api.feedbackAction).not.toHaveBeenCalled();
  });
  it('已保存分析响应显式恢复展示，不重发且来源不是目标病程', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen'; r.analysis_phase = 'response_saved'; r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' }; r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'accepted', data: {} };
    seedAnalysisProof(r, { source_episode_id: 'source' });
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).toBe('w1'));
    expect(useWorkbenchStore.getState().encounterContext?.kind).toBe('follow_up');
    expect((useWorkbenchStore.getState().encounterContext as { sourceEpisodeId: string }).sourceEpisodeId).toBe('source');
    expect(useWorkbenchStore.getState().profileInput.age).toBe('');
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it.each([
    ['p1', 42, undefined, 42],
    ['other', 42, undefined, ''],
    ['p1', '', undefined, ''],
    ['p1', 42, 43, 43],
    ['p1', 42, null, ''],
  ] as const)('分析展示年龄遵守原画像归属：%s/%s/%s → %s', async (activeProfile, age, frozenAge, expected) => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen'; r.analysis_phase = 'response_saved';
    r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' };
    r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'accepted', data: {} };
    seedAnalysisProof(r, { source_episode_id: 'source', ...(frozenAge === undefined ? {} : { age: frozenAge }) });
    useWorkbenchStore.setState({ profileId: activeProfile, profileInput: { ...useWorkbenchStore.getState().profileInput, name: '已采画像', age } });
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    if (activeProfile !== 'p1') {
      expect((await screen.findByRole('alert')).textContent).toContain('当前分析已变化');
      expect(useWorkbenchStore.getState().profileId).toBe(activeProfile);
      expect(useWorkbenchStore.getState().profileInput.age).toBe(age);
      expect(useWorkbenchStore.getState().workflowId).not.toBe('w1');
      expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
      return;
    }
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).toBe('w1'));
    expect(useWorkbenchStore.getState().profileInput.age).toBe(expected);
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it("恢复分析时当前现场保存失败不得清场或重发", async () => {
    const r = record(); r.session.status = "frozen"; r.session.frozen_snapshot_id = "frozen"; r.analysis_phase = "response_saved";
    r.analysis_command = { command_id: "analysis", workflow_id: "w1", profile_id: "p1", episode_id: "target" };
    r.analysis_outcome = { command_id: "analysis", workflow_id: "w1", result: "accepted", data: {} };
    seedAnalysisProof(r, { source_episode_id: 'source' });
    useWorkbenchStore.setState({ chiefComplaint: "必须保留的现场", profileId: "p1" });
    const oldWorkflow = useWorkbenchStore.getState().workflowId;
    const save = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    try {
      await openPanel(r); fireEvent.click(screen.getByText("恢复已记录分析展示"));
      await screen.findByRole("alert");
      expect(useWorkbenchStore.getState().workflowId).toBe(oldWorkflow);
      expect(useWorkbenchStore.getState().chiefComplaint).toBe("必须保留的现场");
      expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === "/workbench/command")).toBe(false);
    } finally { save.mockRestore(); }
  });
  it('旧实例未关闭分析不能由新实例能力恢复为当前候选', async () => {
    const r = record(); seedAnalysisProof(r);
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    vi.mocked(api.instanceId).mockResolvedValue('instance-new');
    vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/system/clinical-runtime' ? {} : path === '/system/feedback-write-capability' ? { feedback_write_capability: { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true, principal_id: 'principal', server_instance_id: 'instance-new' } } : { session: r.session } as never);
    const before = useWorkbenchStore.getState().workflowId;
    render(<FeedbackPanel profile={profile} sourceEpisode='source' embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('实例');
    fireEvent.click(screen.getByText('恢复已记录分析展示'));
    expect(useWorkbenchStore.getState().workflowId).toBe(before);
    expect(r.server_instance_id).toBe('instance');
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it('目标workflow已保全新候选时旧分析不能从另一workflow覆盖它', async () => {
    const r = record(); seedAnalysisProof(r);
    const data = structuredClone((r.analysis_outcome as any).body.data);
    data.generation_id = 'gen-newer'; data.inference._ledger_ref.generation_id = 'gen-newer';
    useWorkbenchStore.setState({ profileId: 'p1', episodeId: 'target', workflowId: 'w1', generationId: 'gen-newer', result: data,
      phase: 'awaiting', confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 10 }, encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'source', feedbackSessionId: 's1', stage: 'analyze', workflowId: 'w1' } });
    const saved = useWorkbenchStore.getState().strictSavePendingDrafts([{ workflowId: 'w1', profileId: 'p1', episodeId: 'target', patientName: '合成档案', chiefComplaint: '', anchorLabel: '', prescriptionName: '', suggestedDoses: null, step: 3, updatedAt: 1, snapshot: snapshotFromState(useWorkbenchStore.getState()) }]);
    expect(saved.ok).toBe(true);
    const original = localStorage.getItem('tcm-next.pendingDrafts.v1');
    useWorkbenchStore.setState({ workflowId: 'w2', generationId: null, result: null, phase: 'idle', confirmMeta: null, chiefComplaint: 'W2完整现场必须保留' });
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await screen.findByRole('alert');
    expect(useWorkbenchStore.getState().workflowId).toBe('w2');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('W2完整现场必须保留');
    expect(localStorage.getItem('tcm-next.pendingDrafts.v1')).toBe(original);
  });
  it('同workflow已显示原候选时原位幂等保留新增事实和临时草稿', async () => {
    const r = record(); seedAnalysisProof(r);
    const data = (r.analysis_outcome as any).body.data;
    const facts: any = { extra: { factKey: '合成额外核对', factVal: '新增原文', status: 'confirmed', source: 'operator_input' } };
    const temporary: any = [{ draftId: 'synthetic-increment', timestamp: 1, chiefComplaint: '尚未保存的增量原文', profileInput: useWorkbenchStore.getState().profileInput, anchor: null, step: 1, confirmedFacts: {} }];
    useWorkbenchStore.setState({ profileId: 'p1', episodeId: 'target', workflowId: 'w1', generationId: data.generation_id, result: data, phase: 'awaiting', confirmMeta: { state: data.awaiting_state, version: 9 }, confirmedFacts: facts, temporaryDrafts: temporary,
      encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'source', feedbackSessionId: 's1', stage: 'analyze', workflowId: 'w1' } });
    const epoch = useWorkbenchStore.getState().navigationEpoch;
    const save = vi.spyOn(useWorkbenchStore.getState(), 'strictSavePendingDrafts').mockReturnValue({ ok: false, reason: 'write_failed' });
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await waitFor(() => expect(screen.getByText(/服务端已受理分析/)).toBeTruthy());
    expect(useWorkbenchStore.getState().confirmedFacts).toEqual(facts);
    expect(useWorkbenchStore.getState().temporaryDrafts).toEqual(temporary);
    expect(useWorkbenchStore.getState().navigationEpoch).toBe(epoch);
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
  });
  it.each(['failed', 'saved'])('不同workflow只有临时草稿时交接先保全：%s', async outcome => {
    const r = record(); seedAnalysisProof(r);
    useWorkbenchStore.setState({ workflowId: 'w2', chiefComplaint: 'W2仅存于临时草稿的原文' });
    useWorkbenchStore.getState().freezeCurrentDraft();
    const prior = snapshotFromState(useWorkbenchStore.getState());
    expect(prior.chiefComplaint).toBe('');
    expect(prior.temporaryDrafts).toHaveLength(1);
    const save = vi.spyOn(useWorkbenchStore.getState(), 'strictSaveActiveEncounter');
    if (outcome === 'failed') save.mockReturnValue({ ok: false, reason: 'write_failed' });
    try {
      const result = await openFeedbackAnalysis({ record: r, response: r.analysis_outcome as { status: number; body: local.AnalysisOutcome },
        capability: { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true, principal_id: 'principal', server_instance_id: 'instance' } }, {});
      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0][0].temporaryDrafts).toEqual(prior.temporaryDrafts);
      if (outcome === 'failed') {
        expect(result).toEqual({ status: 'blocked', reason: 'save_failed' });
        expect(useWorkbenchStore.getState().workflowId).toBe('w2');
        expect(useWorkbenchStore.getState().temporaryDrafts).toEqual(prior.temporaryDrafts);
      } else {
        expect(result.status).toBe('opened');
        expect(useWorkbenchStore.getState().workflowId).toBe('w1');
        const preserved = Object.keys(localStorage).map(key => JSON.parse(localStorage.getItem(key)!))
          .filter(row => row?.workflowId === 'w2' && Array.isArray(row.temporaryDrafts));
        expect(preserved).toHaveLength(2); // 全局与作用域快照均可回读。
        for (const snapshot of preserved) expect(snapshot.temporaryDrafts).toEqual(prior.temporaryDrafts);
      }
    } finally { save.mockRestore(); }
  });
  it('同工作流已有新候选时旧分析展示不得逆冲，完整原记录仍保留', async () => {
    const r = record(); seedAnalysisProof(r);
    const data = (r.analysis_outcome as { body: { data: Record<string, unknown> } }).body.data;
    useWorkbenchStore.setState({ profileId: 'p1', episodeId: 'target', workflowId: 'w1', generationId: 'gen-newer',
      result: { ...data, generation_id: 'gen-newer' } as any, phase: 'awaiting', confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 10 } });
    const before = structuredClone(r);
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await screen.findByRole('alert');
    expect(useWorkbenchStore.getState().generationId).toBe('gen-newer');
    expect(useWorkbenchStore.getState().confirmMeta?.version).toBe(10);
    expect(r).toEqual(before);
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it('已保存失败分析可查看失败并新起独立交流，不重发', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen'; r.analysis_phase = 'response_saved'; r.analysis_command = { command_id: 'analysis', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target' }; r.analysis_outcome = { command_id: 'analysis', workflow_id: 'w1', result: 'rejected', message: '分析未受理' };
    vi.mocked(local.getFrozen).mockResolvedValue({ input_snapshot_id: 'frozen', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', receipt: { session_version: 1 }, input: {} } as unknown as api.FrozenInput);
    await openPanel(r); fireEvent.click(screen.getByText('恢复已记录分析展示'));
    await screen.findByRole('alert');
    expect(screen.getByText('新建独立反馈')).toBeTruthy();
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
  });
  it('迟到分析响应仅保留在原会话，不能覆盖新档案本人', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen';
    vi.mocked(local.getFrozen).mockResolvedValue({ input_snapshot_id: 'frozen', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', receipt: { session_version: 1 }, input: {} } as unknown as api.FrozenInput);
    const staged = { ...r, analysis_command: { command_id: 'analysis' }, analysis_phase: 'intent' as const };
    vi.mocked(local.stageAnalysis).mockResolvedValue(staged);
    vi.mocked(local.saveAnalysisOutcome).mockResolvedValue({ ...staged, analysis_phase: 'response_saved' });
    let resolve!: (value: unknown) => void;
    vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/workbench/command' ? new Promise(done => { resolve = done; }) : path === '/system/clinical-runtime' ? {} : path === '/system/feedback-write-capability' ? { feedback_write_capability: { schema_version: 'feedback_write_capability.v1', protocol: 2, enforced: true, principal_id: 'principal', server_instance_id: 'instance' } } : { session: r.session } as never);
    await openPanel(r); fireEvent.click(screen.getByText('开始分析'));
    await waitFor(() => expect(resolve).toBeTypeOf('function'));
    useWorkbenchStore.setState({ profileId: 'other', workflowId: 'other-workflow' });
    resolve({ result: 'accepted', data: {} });
    await screen.findByRole('alert');
    expect(local.saveAnalysisOutcome).toHaveBeenCalled();
    expect(useWorkbenchStore.getState().profileId).toBe('other');
    expect(useWorkbenchStore.getState().workflowId).toBe('other-workflow');
  });
  it('冻结成功后可显式提交分析，先交接持久命令再发送且保存响应', async () => {
    const r = record(); r.session.scope_choice = 'continue';
    const frozen = { input_snapshot_id: 'frozen', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', receipt: { session_version: 2, receipt_id: 'receipt' }, fact_envelope_hash: 'hash', input: {} } as unknown as api.FrozenInput;
    const frozenRecord = { ...r, session: { ...r.session, status: 'frozen' as const, version: 2, frozen_snapshot_id: 'frozen' } };
    vi.mocked(local.runFeedbackOperation).mockResolvedValue(frozenRecord);
    vi.mocked(local.getFrozen).mockResolvedValue(frozen);
    vi.mocked(local.stageAnalysis).mockImplementation(async (record, command) => ({ ...record, analysis_command: command, analysis_phase: 'intent', operation_intent: null }));
    vi.mocked(local.saveAnalysisOutcome).mockImplementation(async (record, outcome) => ({ ...record, analysis_outcome: { status: 202, body: outcome }, analysis_phase: 'response_saved' }));
    const initialRequest = vi.mocked(api.sampleRequest).getMockImplementation()!;
    vi.mocked(api.sampleRequest).mockImplementation(async (path, body, ...rest) => {
      if (path === '/workbench/command') {
        expect(local.stageAnalysis).toHaveBeenCalledTimes(1);
        return { command_id: (body as any).command_id, workflow_id: 'w1', result: 'accepted' } as never;
      }
      if (path.startsWith('/feedback-sessions/')) return { session: vi.mocked(local.runFeedbackOperation).mock.calls.length ? frozenRecord.session : r.session } as never;
      return initialRequest(path, body, ...rest);
    });
    await openPanel(r);
    fireEvent.click(screen.getByLabelText(/已逐项核对/)); fireEvent.click(screen.getByText('核对并保存分析资料'));
    await screen.findByText('已保存核对内容，可以开始分析。');
    expect((screen.getByText('开始分析') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText('开始分析'));
    await waitFor(() => expect(local.saveAnalysisOutcome).toHaveBeenCalledTimes(1));
    expect(local.stageAnalysis).toHaveBeenCalledWith(frozenRecord, expect.objectContaining({ frozen_input_ref: { input_snapshot_id: 'frozen', confirmation_receipt_id: 'receipt', fact_envelope_hash: 'hash' } }));
    expect(vi.mocked(api.sampleRequest).mock.calls.filter(([path]) => path === '/workbench/command')).toHaveLength(1);
  });
  it('重载未知分析意图只读，显式点击也零分析发送', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen'; r.analysis_command = { command_id: 'original' }; r.analysis_phase = 'intent';
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('分析结果未知');
    fireEvent.click(screen.getByText('开始分析'));
    expect(local.stageAnalysis).not.toHaveBeenCalled();
    expect(vi.mocked(api.sampleRequest).mock.calls.filter(([path]) => path === '/workbench/command')).toHaveLength(0);
  });
  it('等待冻结快照期间切换档案本人，阻止分析请求和工作台覆盖', async () => {
    const r = record(); r.session.status = 'frozen'; r.session.frozen_snapshot_id = 'frozen';
    let resolve!: (value: api.FrozenInput) => void;
    vi.mocked(local.getFrozen).mockReturnValue(new Promise(done => { resolve = done; }));
    await openPanel(r); fireEvent.click(screen.getByText('开始分析'));
    await waitFor(() => expect(local.getFrozen).toHaveBeenCalled());
    useWorkbenchStore.setState({ profileId: 'other', workflowId: 'other-workflow' });
    resolve({ input_snapshot_id: 'frozen', workflow_id: 'w1', profile_id: 'p1', episode_id: 'target', receipt: { session_version: 1 }, input: {} } as unknown as api.FrozenInput);
    await screen.findByRole('alert');
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/workbench/command')).toBe(false);
    expect(useWorkbenchStore.getState().profileId).toBe('other');
  });
});

// 保留新增门禁覆盖，与原有功能回归并存。
describe('默认关闭的生产操作接线', () => {
const profile = { profile_id: 'p1', name: '合成档案', gender: 'unknown', version: 1 } as api.Profile;
const session = { source_revision: { schema_version: 'source_episode_revision.v1', profile_id: 'p1', episode_id: 'source', metadata_sha256: 'a'.repeat(64) }, feedback_session_id: 's1', profile_id: 'p1', workflow_id: 'w1', source_episode_id: 'source', source_note_id: null, target_episode_id: 'source', scope_choice: 'continue', identity_fingerprint: 'identity', version: 1, summary_version: 1, updated_at: 1, status: 'open', messages: [], candidate_changes: [] } as unknown as api.FeedbackSession;
const record = (): local.LocalFeedback => ({ schema_version: 'local_feedback.v2', principal_id: 'principal', session: { ...session }, server_instance_id: 'instance', message_delivery: null, operation_intent: null, draft_text: '' });
const capability: local.FeedbackWriteCapability = { schema_version: 'feedback_write_capability.v1', protocol: 2, principal_id: 'principal', server_instance_id: 'instance', enforced: true };
function enableCapability() {
  vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/system/feedback-write-capability' ? { feedback_write_capability: capability } : { session } as never);
}
beforeEach(() => {
  vi.clearAllMocks(); vi.mocked(local.recoverAnalysisOutcome).mockImplementation(async r => { if (r.analysis_phase !== 'response_saved') throw new Error('分析结果未知，只读保留原命令，不重发'); return { ...r, analysis_outcome: (r.analysis_outcome as { body?: unknown })?.body ? r.analysis_outcome : { status: 202, body: r.analysis_outcome } }; }); localStorage.clear();
  vi.mocked(api.instanceId).mockResolvedValue('instance');
  vi.mocked(api.getPrincipal).mockResolvedValue({ principal_id: 'principal', token: 'synthetic-token' });
  vi.mocked(local.listLocalFeedback).mockResolvedValue([]);
  vi.mocked(api.sampleRequest).mockImplementation(async path => path === '/system/clinical-runtime' ? {} : { session } as never);
});
afterEach(cleanup);

  it('服务端未提供能力时旧记录只读，创建与反馈写请求均为零', async () => {
    vi.mocked(local.listLocalFeedback).mockResolvedValue([record()]);
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('只读');
    expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('新建独立反馈'));
    await waitFor(() => expect(api.feedbackAction).not.toHaveBeenCalled());
    expect(local.runFeedbackOperation).not.toHaveBeenCalled();
    expect(vi.mocked(api.sampleRequest).mock.calls.some(([path]) => path === '/feedback-sessions')).toBe(false);
  });
  it('即使能力成立，缺主体/schema的旧记录仍明确只读而不补猜', async () => {
    enableCapability(); const old = record(); delete old.schema_version; delete old.principal_id;
    vi.mocked(local.listLocalFeedback).mockResolvedValue([old]);
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('旧本地记录');
    expect((screen.getByLabelText('记录本次近况') as HTMLTextAreaElement).disabled).toBe(true);
    expect(local.runFeedbackOperation).not.toHaveBeenCalled();
  });
  it('合成可信能力下 scope 事件进入生产持久编排器，不走旧 feedbackAction', async () => {
    enableCapability(); const r = record(); vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    vi.mocked(local.runFeedbackOperation).mockResolvedValue({ ...r, session: { ...session, version: 2 } });
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    fireEvent.click(screen.getByText('确认关联'));
    await waitFor(() => expect(local.runFeedbackOperation).toHaveBeenCalledWith(r, 'scope', expect.objectContaining({ expected_version: 1, target_episode_id: 'source', choice: 'continue' }), expect.objectContaining({ send: expect.any(Function), read: expect.any(Function), capability: expect.any(Function) })));
    expect(api.feedbackAction).not.toHaveBeenCalled();
  });
  it('重载 intent 只读且零重发，不用 GET 相同版本推断未执行', async () => {
    enableCapability(); const r = record();
    r.operation_intent = { phase: 'intent', request: { command_id: 'original' } } as unknown as local.FeedbackOperationIntentV1;
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    expect((await screen.findByRole('alert')).textContent).toContain('结果未知');
    expect(local.runFeedbackOperation).not.toHaveBeenCalled(); expect(local.recoverFeedbackOperation).not.toHaveBeenCalled();
    expect(api.feedbackAction).not.toHaveBeenCalled();
  });
  it('重载 response_saved 只调用生产 GET 恢复编排，不进入发送编排', async () => {
    enableCapability(); const r = record();
    r.operation_intent = { phase: 'response_saved', action: 'scope', response_status: 200, response_body: { session } } as unknown as local.FeedbackOperationIntentV1;
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]); vi.mocked(local.recoverFeedbackOperation).mockResolvedValue({ ...r, operation_intent: null });
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('仅通过 GET 核验已保存响应，未重发写请求。');
    expect(local.recoverFeedbackOperation).toHaveBeenCalledTimes(1); expect(local.runFeedbackOperation).not.toHaveBeenCalled();
    expect(api.feedbackAction).not.toHaveBeenCalled();
  });
  it('能力成立时创建经过持久意图、首响应与GET核验后解锁', async () => {
    enableCapability(); render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('暂无本地会话。点击新建交流后才创建临时会话。');
    fireEvent.click(screen.getByText('新建反馈'));
    await screen.findByText('会话已暂存，尚未创建正式病程。');
    expect(local.stageStoredFeedbackCreateIntent).toHaveBeenCalledTimes(1);
    expect(local.saveStoredFeedbackCreateResponse).toHaveBeenCalledWith(expect.anything(), { status: 201, body: { session: expect.anything() } }, expect.anything());
    expect(local.applyStoredFeedbackCreate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  });
  it('保留表单revision并不恢复人工核对确认', async () => {
    enableCapability(); const r = record(); r.ui_draft = { edit_revision: 7, updated_at: 1, execution_description: '原描述' };
    vi.mocked(local.listLocalFeedback).mockResolvedValue([r]);
    vi.mocked(local.saveUiDraft).mockResolvedValue({ ...r, ui_draft: { ...r.ui_draft, edit_revision: 8 } });
    render(<FeedbackPanel profile={profile} sourceEpisode="source" embedded />);
    await screen.findByText('已读取本地暂存；未自动重发任何请求。');
    fireEvent.change(screen.getByLabelText('实际执行描述'), { target: { value: '新描述' } }); fireEvent.blur(screen.getByLabelText('实际执行描述'));
    await waitFor(() => expect(local.saveUiDraft).toHaveBeenCalledWith('s1', expect.objectContaining({ execution_description: '新描述' }), 7));
    expect((screen.getByLabelText(/已逐项核对/) as HTMLInputElement).checked).toBe(false);
  });


});
