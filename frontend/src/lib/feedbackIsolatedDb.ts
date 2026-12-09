// 隔离试验模块：不连接生产数据库，不负责发送请求或授权恢复。
import { canonicalJson, type FeedbackSession, type FrozenInput } from '../api/feedback';
import type { FeedbackCreateIntentV1, FeedbackOperationIntentV1 } from './feedbackLocal';

const SESSION = 'feedback_sessions';
const FROZEN = 'feedback_frozen_inputs';
const CREATE = 'feedback_create_intents';
export interface IsolatedCommandIntent {
  schema_version: 'feedback_command_intent.v1'; action: 'message' | 'analysis';
  command_id: string; request: Record<string, unknown>; session_id: string; profile_id: string;
  source_episode_id: string | null; target_episode_id: string | null; workflow_id: string;
  principal_id: string; server_instance_id: string; expected_version: number;
  phase: 'intent' | 'response_saved' | 'uncertain'; response_status: number | null; response_body: Record<string, unknown> | null;
}
type SessionRecord = {
  session: FeedbackSession; principal_id: string; server_instance_id: string;
  operation_intent?: FeedbackOperationIntentV1 | null;
  message_delivery?: unknown; analysis_command?: Record<string, unknown> | null; analysis_phase?: 'intent' | 'response_saved' | 'uncertain';
  command_intent?: IsolatedCommandIntent | null;
};

export function openIsolatedFeedbackDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  if (!/^feedback-isolated-test-[a-zA-Z0-9-]+$/.test(name)) return Promise.reject(new Error('仅允许隔离测试数据库'));
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION)) db.createObjectStore(SESSION, { keyPath: 'session.feedback_session_id' });
      if (!db.objectStoreNames.contains(FROZEN)) db.createObjectStore(FROZEN, { keyPath: 'input_snapshot_id' });
      if (!db.objectStoreNames.contains(CREATE)) db.createObjectStore(CREATE, { keyPath: 'key' });
    };
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('隔离数据库打开受阻'));
  });
}

function transact(db: IDBDatabase, names: string[], work: (tx: IDBTransaction, fail: (error: unknown) => void) => void): Promise<void> {
  if (!db.name.startsWith('feedback-isolated-test-')) return Promise.reject(new Error('仅允许隔离测试数据库'));
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try { tx = db.transaction(names, 'readwrite'); } catch (error) { reject(error); return; }
    let failure: unknown;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure || tx.error || new Error('事务中止'));
    const fail = (error: unknown) => { failure = error; tx.abort(); };
    try { work(tx, fail); } catch (error) { fail(error); }
  });
}
function assertJson(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
  if (typeof value !== 'object' || seen.has(value)) throw new Error('无效 JSON');
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) throw new Error('无效 JSON 数组');
      assertJson(value[index], seen);
    }
  } else if (Object.getPrototypeOf(value) === Object.prototype) {
    for (const key of Object.keys(value)) assertJson((value as Record<string, unknown>)[key], seen);
  } else throw new Error('无效 JSON 对象');
  seen.delete(value);
}
const validId = (v: unknown) => typeof v === 'string' && v.length <= 128 && /^[a-zA-Z0-9\u4e00-\u9fa5][a-zA-Z0-9\u4e00-\u9fa5._-]*$/.test(v) && !v.includes('..');
const validUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
function same(a: unknown, b: unknown) { assertJson(a); assertJson(b); return canonicalJson(a) === canonicalJson(b); }
function assertOperationShape(i: FeedbackOperationIntentV1) {
  const nullable = (value: unknown) => value === null || validId(value);
  if (!i || i.schema_version !== 'feedback_operation_intent.v1' || !['scope', 'execution-report', 'freeze', 'complete', 'discard'].includes(i.action) ||
    !validUuid(i.command_id) || !validId(i.session_id) || !validId(i.profile_id) || !validId(i.workflow_id) || !validId(i.principal_id) || !validId(i.server_instance_id) ||
    !nullable(i.source_episode_id) || !nullable(i.target_episode_id) || !Number.isSafeInteger(i.expected_version) || i.expected_version < 1 ||
    !i.request || typeof i.request !== 'object' || Array.isArray(i.request) || !['intent', 'response_saved', 'uncertain'].includes(i.phase) ||
    (i.phase === 'response_saved' ? !Number.isInteger(i.response_status) || !i.response_body || typeof i.response_body !== 'object' || Array.isArray(i.response_body) : i.response_status !== null || i.response_body !== null)) throw new Error('操作意图格式无效');
  assertJson(i.request);
  if (i.response_body) assertJson(i.response_body);
}
function assertIntent(r: SessionRecord | undefined, i: FeedbackOperationIntentV1) {
  assertOperationShape(i);
  const s = r?.session;
  if (!r || !s || s.feedback_session_id !== i.session_id || s.profile_id !== i.profile_id ||
    s.source_episode_id !== i.source_episode_id || s.target_episode_id !== i.target_episode_id ||
    s.workflow_id !== i.workflow_id || s.version !== i.expected_version ||
    r.principal_id !== i.principal_id || r.server_instance_id !== i.server_instance_id ||
    i.request.command_id !== i.command_id || i.request.expected_version !== i.expected_version) throw new Error('会话或意图不匹配');
}
export function stageIsolatedCreate(db: IDBDatabase, intent: FeedbackCreateIntentV1) {
  const copy = structuredClone(intent);
  if (copy.key !== 'active' || copy.schema_version !== 'feedback_create_intent.v1' || copy.phase !== 'intent' || copy.response !== null || !copy.request || copy.request.expected_version !== 0 || !validUuid(copy.request.command_id) || !validId(copy.request.profile_id) || !(copy.request.source_episode_id === null || validId(copy.request.source_episode_id)) || copy.request.source_note_id !== null || !validId(copy.principal_id) || !validId(copy.server_instance_id) || copy.legacy_original !== null || copy.created_at !== null) return Promise.reject(new Error('创建意图无效'));
  try { assertJson(copy); } catch (error) { return Promise.reject(error); }
  return transact(db, [CREATE], tx => { tx.objectStore(CREATE).add(copy); });
}
export function saveIsolatedCreateResponse(db: IDBDatabase, intent: FeedbackCreateIntentV1, body: Record<string, unknown>, session: FeedbackSession) {
  const original = structuredClone(intent); const response = structuredClone(body); const next = structuredClone(session);
  return transact(db, [CREATE, SESSION], (tx, fail) => {
    const creates = tx.objectStore(CREATE); const sessions = tx.objectStore(SESSION); const get = creates.get('active');
    get.onsuccess = () => { try {
      if (original.phase !== 'intent' || !same(get.result, original) || response.result !== 'created' || response.version !== 1 || !same(response.session, next) || next.version !== 1 || !next.feedback_session_id || !next.workflow_id || !next.identity_fingerprint || next.profile_id !== original.request.profile_id || next.source_episode_id !== original.request.source_episode_id || next.source_note_id !== original.request.source_note_id) throw new Error('创建响应不匹配');
      const existing = sessions.get(next.feedback_session_id);
      existing.onsuccess = () => { try {
        const record: SessionRecord = { session: next, principal_id: original.principal_id, server_instance_id: original.server_instance_id };
        if (existing.result && !same(existing.result, record)) throw new Error('本地创建会话冲突');
        if (!existing.result) sessions.add(record);
        creates.put({ ...original, phase: 'response_saved', response });
      } catch (error) { fail(error); } };
    } catch (error) { fail(error); } };
  });
}
export function clearIsolatedCreateResponse(db: IDBDatabase, intent: FeedbackCreateIntentV1) {
  const original = structuredClone(intent);
  return transact(db, [CREATE, SESSION], (tx, fail) => {
    const creates = tx.objectStore(CREATE); const get = creates.get('active');
    get.onsuccess = () => { try {
      if (original.phase !== 'response_saved' || !same(get.result, original)) throw new Error('创建意图冲突');
      const session = original.response?.session as FeedbackSession | undefined;
      if (!session?.feedback_session_id) throw new Error('创建响应缺少会话');
      const record = tx.objectStore(SESSION).get(session.feedback_session_id);
      record.onsuccess = () => { try {
        if (!record.result || record.result.principal_id !== original.principal_id || record.result.server_instance_id !== original.server_instance_id || !same(record.result.session, session)) throw new Error('创建会话不匹配');
        creates.delete('active');
      } catch (error) { fail(error); } };
    } catch (error) { fail(error); } };
  });
}
function assertCommand(record: SessionRecord | undefined, intent: IsolatedCommandIntent) {
  const s = record?.session;
  assertJson(intent);
  if (!record || !s || intent.schema_version !== 'feedback_command_intent.v1' || !['message', 'analysis'].includes(intent.action) ||
    !validUuid(intent.command_id) || !validId(intent.session_id) || !validId(intent.profile_id) || !validId(intent.workflow_id) || !validId(intent.principal_id) || !validId(intent.server_instance_id) ||
    !Number.isSafeInteger(intent.expected_version) || intent.expected_version < 1 || !intent.request || Array.isArray(intent.request) || typeof intent.request !== 'object' || intent.request.command_id !== intent.command_id ||
    s.feedback_session_id !== intent.session_id || s.profile_id !== intent.profile_id || s.workflow_id !== intent.workflow_id || s.source_episode_id !== intent.source_episode_id || s.target_episode_id !== intent.target_episode_id || s.version !== intent.expected_version || record.principal_id !== intent.principal_id || record.server_instance_id !== intent.server_instance_id ||
    !['intent', 'response_saved', 'uncertain'].includes(intent.phase) || (intent.phase === 'response_saved' ? !Number.isInteger(intent.response_status) || !intent.response_body : intent.response_status !== null || intent.response_body !== null)) throw new Error('命令意图不匹配');
  if (intent.action === 'message' && (intent.request.expected_version !== intent.expected_version || !validId(intent.request.message_id) || typeof intent.request.text !== 'string' || !intent.request.text)) throw new Error('消息请求无效');
  if (intent.action === 'analysis' && (s.status !== 'frozen' || intent.request.workflow_id !== s.workflow_id || intent.request.profile_id !== s.profile_id || intent.request.episode_id !== s.target_episode_id)) throw new Error('分析请求无效');
}
export function stageIsolatedCommand(db: IDBDatabase, intent: IsolatedCommandIntent) {
  const copy = structuredClone(intent);
  return transact(db, [SESSION], (tx, fail) => {
    const store = tx.objectStore(SESSION); const get = store.get(copy.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertCommand(record, copy);
      if (copy.phase !== 'intent' || record!.operation_intent || record!.message_delivery || record!.analysis_command || record!.command_intent) throw new Error('本地意图冲突');
      record!.command_intent = copy; store.put(record);
    } catch (error) { fail(error); } };
  });
}
export function saveIsolatedCommandResponse(db: IDBDatabase, intent: IsolatedCommandIntent, status: number, body: Record<string, unknown>) {
  const original = structuredClone(intent); const response = structuredClone(body);
  return transact(db, [SESSION], (tx, fail) => {
    const store = tx.objectStore(SESSION); const get = store.get(original.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertCommand(record, original); assertJson(response);
      if (original.phase !== 'intent' || !same(record!.command_intent, original) || !Number.isInteger(status) || status < 100 || status > 599) throw new Error('命令响应冲突');
      if (status >= 200 && status < 300) {
        if (original.action === 'analysis' && (response.command_id !== original.command_id || response.workflow_id !== original.workflow_id || typeof response.result !== 'string')) throw new Error('分析响应不匹配');
        if (original.action === 'message') {
          const session = response.session as FeedbackSession | undefined;
          if (!session || session.feedback_session_id !== original.session_id || session.profile_id !== original.profile_id || session.workflow_id !== original.workflow_id || session.source_episode_id !== original.source_episode_id || session.source_note_id !== record!.session.source_note_id || session.target_episode_id !== original.target_episode_id || session.identity_fingerprint !== record!.session.identity_fingerprint || session.version <= original.expected_version || response.version !== session.version || response.summary_version !== session.summary_version || !Array.isArray(session.messages) || !session.messages.some(m => m.message_id === original.request.message_id && m.text === original.request.text)) throw new Error('消息响应不匹配');
        }
      }
      record!.command_intent = { ...original, phase: 'response_saved', response_status: status, response_body: response }; store.put(record);
    } catch (error) { fail(error); } };
  });
}
// 持久 intent 不能证明未发送；恢复端不得据此重试写请求。
export function isolatedCommandRecovery(intent: IsolatedCommandIntent, principal: string, instance: string): 'read_only' | 'response_requires_verification' {
  return intent.phase === 'response_saved' && intent.response_body !== null && intent.principal_id === principal && intent.server_instance_id === instance ? 'response_requires_verification' : 'read_only';
}
export function stageIsolatedOperation(db: IDBDatabase, intent: FeedbackOperationIntentV1) {
  const copy = structuredClone(intent);
  return transact(db, [SESSION], (tx, fail) => {
    const store = tx.objectStore(SESSION); const get = store.get(copy.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertIntent(record, copy);
      if (copy.schema_version !== 'feedback_operation_intent.v1' || copy.phase !== 'intent' || copy.response_body !== null || copy.response_status !== null || record!.operation_intent || record!.message_delivery || record!.analysis_command || record!.command_intent) throw new Error('本地意图冲突');
      record!.operation_intent = copy; store.put(record);
    } catch (error) { fail(error); } };
  });
}
export function saveIsolatedOperationResponse(db: IDBDatabase, intent: FeedbackOperationIntentV1, status: number, body: Record<string, unknown>) {
  const original = structuredClone(intent); const response = structuredClone(body);
  return transact(db, [SESSION], (tx, fail) => {
    const store = tx.objectStore(SESSION); const get = store.get(original.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertIntent(record, original);
      if (original.phase !== 'intent' || !same(record!.operation_intent, original) || !Number.isInteger(status) || status < 100 || status > 599) throw new Error('响应意图不匹配');
      assertJson(response);
      if (status >= 200 && status < 300) {
        if (original.action === 'freeze') {
          const f = response.frozen_input as FrozenInput | undefined;
          if (status !== 200 || !f || f.session_id !== original.session_id || f.profile_id !== original.profile_id || f.workflow_id !== original.workflow_id || f.episode_id !== original.target_episode_id || f.identity_fingerprint !== record!.session.identity_fingerprint || f.scope_choice !== record!.session.scope_choice || !validId(f.input_snapshot_id) || !validId(f.receipt?.receipt_id) || !Number.isSafeInteger(f.receipt?.session_version) || f.receipt.session_version <= original.expected_version || typeof f.fact_envelope_hash !== 'string' || !/^[0-9a-f]{64}$/.test(f.fact_envelope_hash) || !f.input || !f.fact_envelope || !validId(f.runtime_manifest_ref)) throw new Error('冻结响应无效');
        }
        if (original.action === 'complete' && (response.result !== 'recorded' || !validId(response.feedback_id) || !Number.isSafeInteger(response.version) || Number(response.version) <= original.expected_version)) throw new Error('完成响应无效');
        if (original.action === 'discard' && (response.result !== 'discarded' || response.id !== original.session_id || !Number.isSafeInteger(response.version) || Number(response.version) <= original.expected_version)) throw new Error('丢弃响应无效');
        if (original.action === 'scope' || original.action === 'execution-report') {
          const s = response.session as FeedbackSession | undefined;
          if (!s || s.feedback_session_id !== original.session_id || s.profile_id !== original.profile_id || s.source_episode_id !== original.source_episode_id || s.workflow_id !== original.workflow_id || s.identity_fingerprint !== record!.session.identity_fingerprint || s.version <= original.expected_version || response.version !== s.version || response.summary_version !== s.summary_version) throw new Error('会话响应无效');
          if (original.action === 'scope' && (s.scope_choice !== original.request.choice || s.target_episode_id !== original.request.target_episode_id)) throw new Error('归属响应无效');
          if (original.action === 'execution-report' && (s.scope_choice !== record!.session.scope_choice || s.target_episode_id !== original.target_episode_id)) throw new Error('执行报告归属无效');
        }
      }
      record!.operation_intent = { ...original, phase: 'response_saved', response_status: status, response_body: response }; store.put(record);
    } catch (error) { fail(error); } };
  });
}
// 仅接收调用方取得的 GET 快照；网络身份、实例与 scope 的真实性仍需调用方独立验证。
export function verifyAndClearIsolatedOperation(db: IDBDatabase, intent: FeedbackOperationIntentV1, remote: FeedbackSession, principal: string, instance: string) {
  const original = structuredClone(intent); const next = structuredClone(remote);
  return transact(db, [SESSION], (tx, fail) => {
    const store = tx.objectStore(SESSION); const get = store.get(original.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertIntent(record, original);
      if (original.phase !== 'response_saved' || !same(record!.operation_intent, original) || principal !== original.principal_id || instance !== original.server_instance_id ||
        next.feedback_session_id !== original.session_id || next.profile_id !== original.profile_id || next.source_episode_id !== original.source_episode_id || next.source_note_id !== record!.session.source_note_id || next.workflow_id !== original.workflow_id || next.identity_fingerprint !== record!.session.identity_fingerprint) throw new Error('GET 归属无法核验');
      const body = original.response_body!; const status = original.response_status;
      if (status === 200 && (original.action === 'scope' || original.action === 'execution-report')) {
        if (!same(body.session, next)) throw new Error('GET 与已保存响应不一致');
      } else if (status === 200 && original.action === 'complete') {
        if (body.result !== 'recorded' || next.status !== 'operator_completed' || next.version !== body.version) throw new Error('完成终态未证明');
      } else if (status === 200 && original.action === 'discard') {
        if (body.result !== 'discarded' || next.status !== 'discarded' || next.version !== body.version) throw new Error('丢弃终态未证明');
      } else {
        // 候选拒绝的服务端零副作用保证在本原型中尚不可证明。
        throw new Error('响应不能解除未决意图');
      }
      record!.session = next; record!.operation_intent = null; store.put(record);
    } catch (error) { fail(error); } };
  });
}
export function saveIsolatedFrozen(db: IDBDatabase, intent: FeedbackOperationIntentV1, session: FeedbackSession, frozen: FrozenInput) {
  const original = structuredClone(intent); const next = structuredClone(session); const snapshot = structuredClone(frozen);
  return transact(db, [SESSION, FROZEN], (tx, fail) => {
    const sessions = tx.objectStore(SESSION); const snapshots = tx.objectStore(FROZEN); const get = sessions.get(original.session_id);
    get.onsuccess = () => { try {
      const record = get.result as SessionRecord | undefined; assertIntent(record, original);
      if (original.action !== 'freeze' || original.phase !== 'response_saved' || original.response_status !== 200 || !same(record!.operation_intent, original) ||
        next.feedback_session_id !== original.session_id || next.profile_id !== original.profile_id || next.workflow_id !== original.workflow_id || next.source_episode_id !== original.source_episode_id || next.target_episode_id !== original.target_episode_id || next.identity_fingerprint !== record!.session.identity_fingerprint || next.version <= original.expected_version || next.status !== 'frozen' ||
        snapshot.session_id !== original.session_id || snapshot.profile_id !== original.profile_id || snapshot.workflow_id !== original.workflow_id || snapshot.episode_id !== original.target_episode_id || snapshot.identity_fingerprint !== next.identity_fingerprint || snapshot.input_snapshot_id !== next.frozen_snapshot_id || snapshot.receipt.session_version !== next.version || !original.response_body || !same(original.response_body.frozen_input, snapshot)) throw new Error('冻结响应或会话不匹配');
      const existing = snapshots.get(snapshot.input_snapshot_id);
      existing.onsuccess = () => { try {
        if (existing.result && !same(existing.result, snapshot)) throw new Error('冻结快照冲突');
        if (!existing.result) snapshots.add(snapshot);
        record!.session = next; sessions.put(record);
      } catch (error) { fail(error); } };
    } catch (error) { fail(error); } };
  });
}
export function handoffIsolatedAnalysis(db: IDBDatabase, freeze: FeedbackOperationIntentV1, command: Record<string, unknown>) {
  const original = structuredClone(freeze); const analysis = structuredClone(command);
  return transact(db, [SESSION, FROZEN], (tx, fail) => {
    const sessions = tx.objectStore(SESSION); const get = sessions.get(original.session_id);
    get.onsuccess = () => { try {
      const r = get.result as SessionRecord | undefined; const s = r?.session;
      assertOperationShape(original);
      if (!r || !s || original.action !== 'freeze' || original.phase !== 'response_saved' || !same(r.operation_intent, original) || r.message_delivery || r.analysis_command || r.command_intent || r.principal_id !== original.principal_id || r.server_instance_id !== original.server_instance_id || s.status !== 'frozen' || s.feedback_session_id !== original.session_id || s.profile_id !== original.profile_id || s.source_episode_id !== original.source_episode_id || s.target_episode_id !== original.target_episode_id || s.workflow_id !== original.workflow_id || !s.frozen_snapshot_id || analysis.workflow_id !== s.workflow_id || analysis.profile_id !== s.profile_id || analysis.episode_id !== s.target_episode_id || typeof analysis.command_id !== 'string' || !analysis.command_id) throw new Error('冻结交接条件不满足');
      const snapshot = tx.objectStore(FROZEN).get(s.frozen_snapshot_id);
      snapshot.onsuccess = () => { try {
        const f = snapshot.result as FrozenInput | undefined;
        const ref = analysis.frozen_input_ref as Record<string, unknown> | undefined;
        if (!f || f.session_id !== s.feedback_session_id || f.profile_id !== s.profile_id || f.workflow_id !== s.workflow_id || f.episode_id !== s.target_episode_id || f.identity_fingerprint !== s.identity_fingerprint || f.receipt.session_version !== s.version || !ref || ref.input_snapshot_id !== f.input_snapshot_id || ref.confirmation_receipt_id !== f.receipt.receipt_id || ref.fact_envelope_hash !== f.fact_envelope_hash) throw new Error('分析冻结引用不匹配');
        r.operation_intent = null; r.analysis_command = analysis; r.analysis_phase = 'intent'; sessions.put(r);
      } catch (error) { fail(error); } };
    } catch (error) { fail(error); } };
  });
}
