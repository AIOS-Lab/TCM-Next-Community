import { type IsolatedFeedbackIntent, type LocalFeedback, type FeedbackOperationIntentV1, type FeedbackWriteCapability, type FeedbackOperationTransport, type FeedbackCreateIntentV1, type StoredCreateIntent, type FeedbackCreateIntent } from './types';
import { assertJsonValue, writableRecord, sameOperation, verifyOperationSession, requireFeedbackWriteCapability, verifyFeedbackSourceRevision } from './validation';
import { canonicalJson, type FeedbackSession, type FrozenInput } from '../../api/feedback';
import { transaction, writableStore, mutate, SESSION, FROZEN, CREATE_ACTIVE } from './db';
import { withLocalIntentAdmission } from './intentGate';
import { withIntentNavigationLock } from '../intentNavigationLock';

export function updateIsolatedFeedbackIntent(
  db: IDBDatabase, storeName: string, key: string,
  expectedRevision: number | null, next: IsolatedFeedbackIntent,
): Promise<IsolatedFeedbackIntent> {
  if (db.name === 'TCMNextLocal') return Promise.reject(new Error('隔离原语禁止访问生产数据库'));
  let requestJson: string;
  try {
    assertJsonValue(next.request);
    if (next.response !== undefined) assertJsonValue(next.response);
    next = structuredClone(next);
    requestJson = canonicalJson(next.request);
  } catch (error) { return Promise.reject(error); }
  if (next.key !== key || !next.command_id || !next.server_instance_id ||
      next.revision !== (expectedRevision === null ? 0 : expectedRevision + 1)) {
    return Promise.reject(new Error('意图标识或版本无效'));
  }
  return new Promise((resolve, reject) => {
    let failure: unknown;
    let tx: IDBTransaction;
    try { tx = db.transaction(storeName, 'readwrite'); } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve(next);
    tx.onabort = () => reject(failure || tx.error || new Error('意图事务未提交'));
    const store = writableStore(tx, storeName);
    const request = store.get(key);
    request.onsuccess = () => {
      const current = request.result as IsolatedFeedbackIntent | undefined;
      let currentRequestJson: string | undefined;
      try { if (current) { assertJsonValue(current.request); currentRequestJson = canonicalJson(current.request); } }
      catch (error) { failure = error; tx.abort(); return; }
      if (expectedRevision === null ? Boolean(current) : !current || current.revision !== expectedRevision ||
        current.command_id !== next.command_id || current.server_instance_id !== next.server_instance_id ||
        currentRequestJson !== requestJson || current.phase === 'response_saved' ||
        (current.phase === 'uncertain' && next.phase !== 'uncertain')) {
        failure = new Error('意图冲突，不允许覆盖'); tx.abort(); return;
      }
      if ((expectedRevision === null && next.phase !== 'intent') ||
          (next.phase === 'response_saved' && next.response === undefined)) {
        failure = new Error('意图状态无效'); tx.abort(); return;
      }
      store.put(next);
    };
    request.onerror = () => { failure = request.error; tx.abort(); };
  });
}

export function stageFeedbackOperation(record: LocalFeedback, action: FeedbackOperationIntentV1['action'], request: Record<string, unknown>, capability: FeedbackWriteCapability) {
  assertJsonValue(request);
  const original = structuredClone(request);
  return withLocalIntentAdmission({ profileIds: [record.session.profile_id] }, () => mutate(record.session.feedback_session_id, (current, store) => {
    if (!current) throw new Error('本地会话不存在');
    writableRecord(current, capability); sameOperation(current, record);
    if (current.operation_intent || current.message_delivery || current.analysis_command ||
        original.expected_version !== current.session.version || typeof original.command_id !== 'string' || !original.command_id) {
      throw new Error('存在未决操作或请求版本不符，不发送');
    }
    current.operation_intent = {
      schema_version: 'feedback_operation_intent.v1', action, command_id: original.command_id,
      request: original, session_id: current.session.feedback_session_id, profile_id: current.session.profile_id!,
      source_episode_id: current.session.source_episode_id, target_episode_id: current.session.target_episode_id,
      workflow_id: current.session.workflow_id, principal_id: current.principal_id!, server_instance_id: current.server_instance_id,
      expected_version: current.session.version, phase: 'intent', response_status: null, response_body: null,
    };
    store.put(current); return current;
  }));
}

export function saveFeedbackOperationResponse(record: LocalFeedback, status: number, body: Record<string, unknown>, capability: FeedbackWriteCapability) {
  assertJsonValue(body);
  const original = structuredClone(body);
  return withIntentNavigationLock(() => mutate(record.session.feedback_session_id, (current, store) => {
    if (!current) throw new Error('本地会话不存在');
    writableRecord(current, capability); sameOperation(current, record);
    if (current.operation_intent?.phase !== 'intent' || !Number.isInteger(status)) throw new Error('原意图不可保存响应');
    current.operation_intent = { ...current.operation_intent, phase: 'response_saved', response_status: status, response_body: original };
    store.put(current); return current;
  }));
}

export function applyFeedbackOperation(record: LocalFeedback, remote: FeedbackSession, capability: FeedbackWriteCapability) {
  const verified = verifyOperationSession(record, remote);
  const next = structuredClone(remote);
  return withIntentNavigationLock(() => transaction<LocalFeedback>(verified.action === 'freeze' ? [SESSION, FROZEN] : [SESSION], 'readwrite', (tx, done, fail) => {
    const store = writableStore(tx, SESSION); const read = store.get(record.session.feedback_session_id);
    read.onerror = () => fail(read.error);
    read.onsuccess = () => {
      try {
        const current = read.result as LocalFeedback;
        if (!current) throw new Error('本地会话不存在');
        writableRecord(current, capability); sameOperation(current, record); verifyOperationSession(current, next);
        const commit = () => {
          current.session = next;
          // freeze 是分析交接唯一未决凭据，不能提前删除。
          if (verified.action !== 'freeze') current.operation_intent = null;
          store.put(current); done(current);
        };
        if (verified.action !== 'freeze') { commit(); return; }
        const frozen = structuredClone(verified.response_body!.frozen_input as FrozenInput);
        const snapshots = writableStore(tx, FROZEN); const existing = snapshots.get(frozen.input_snapshot_id);
        existing.onerror = () => fail(existing.error);
        existing.onsuccess = () => {
          try {
            if (existing.result && canonicalJson(existing.result) !== canonicalJson(frozen)) throw new Error('冻结同键内容冲突');
            if (!existing.result) snapshots.add(frozen);
            commit();
          } catch (error) { fail(error); }
        };
      } catch (error) { fail(error); }
    };
  }));
}

export async function runFeedbackOperation(record: LocalFeedback, action: FeedbackOperationIntentV1['action'], request: Record<string, unknown>, transport: FeedbackOperationTransport) {
  const capability = await transport.capability();
  const staged = await stageFeedbackOperation(record, action, request, capability);
  const response = await transport.send(staged.session.feedback_session_id, action, structuredClone(staged.operation_intent!.request));
  const saved = await saveFeedbackOperationResponse(staged, response.status, response.body, capability);
  return recoverFeedbackOperation(saved, transport);
}

export async function recoverFeedbackOperation(record: LocalFeedback, transport: FeedbackOperationTransport) {
  const capability = await transport.capability(); writableRecord(record, capability);
  const intent = record.operation_intent;
  if (!intent || intent.phase !== 'response_saved') throw new Error('结果未知，只读保留原请求，不重发');
  const remote = await transport.read(record.session.feedback_session_id);
  const refreshed = await transport.capability();
  return applyFeedbackOperation(record, remote, refreshed);
}

export function stageStoredFeedbackCreateIntent(intent: FeedbackCreateIntentV1, capability: FeedbackWriteCapability) {
  const original = structuredClone(intent);
  requireFeedbackWriteCapability(capability, intent.principal_id, intent.server_instance_id);
  return withLocalIntentAdmission({ profileIds: [intent.request.profile_id] }, () => transaction<FeedbackCreateIntentV1>([SESSION], 'readwrite', (tx, done, fail) => {
    const store = writableStore(tx, SESSION); const request = store.get(CREATE_ACTIVE);
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      if (request.result || getFeedbackCreateIntent()) { fail(new Error('已有创建意图，只读保留，不重发')); return; }
      if (original.phase !== 'intent' || original.schema_version !== 'feedback_create_intent.v1' || original.request.expected_version !== 0 || !original.request.command_id) { fail(new Error('创建原请求无效')); return; }
      store.add({ session: { feedback_session_id: CREATE_ACTIVE }, create_intent: original } satisfies StoredCreateIntent); done(original);
    };
  }));
}

export function saveStoredFeedbackCreateResponse(intent: FeedbackCreateIntentV1, body: Record<string, unknown>, capability: FeedbackWriteCapability) {
  const original = structuredClone(body);
  return withIntentNavigationLock(() => transaction<FeedbackCreateIntentV1>([SESSION], 'readwrite', (tx, done, fail) => {
    requireFeedbackWriteCapability(capability, intent.principal_id, intent.server_instance_id);
    const store = writableStore(tx, SESSION); const request = store.get(CREATE_ACTIVE);
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      if (canonicalJson(request.result?.create_intent || null) !== canonicalJson(intent) || intent.phase !== 'intent') { fail(new Error('创建首响应与原意图冲突')); return; }
      const next: FeedbackCreateIntentV1 = { ...intent, phase: 'response_saved', response: original };
      store.put({ session: { feedback_session_id: CREATE_ACTIVE }, create_intent: next } satisfies StoredCreateIntent); done(next);
    };
  }));
}

export function applyStoredFeedbackCreate(intent: FeedbackCreateIntentV1, remote: FeedbackSession, capability: FeedbackWriteCapability) {
  requireFeedbackWriteCapability(capability, intent.principal_id, intent.server_instance_id);
  const response = intent.response as { status?: number; body?: { session?: FeedbackSession } } | null;
  if (intent.phase !== 'response_saved' || !response || ![200, 201].includes(response.status || 0) || !response.body?.session || canonicalJson(response.body.session) !== canonicalJson(remote) ||
      remote.profile_id !== intent.request.profile_id || remote.source_episode_id !== intent.request.source_episode_id || remote.source_note_id !== null || !remote.feedback_session_id || !remote.workflow_id || !remote.identity_fingerprint) throw new Error('创建响应与 GET 关联核验失败');
  verifyFeedbackSourceRevision(remote);
  return withIntentNavigationLock(() => transaction<LocalFeedback>([SESSION], 'readwrite', (tx, done, fail) => {
    const store = writableStore(tx, SESSION); const request = store.get(CREATE_ACTIVE);
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      if (canonicalJson(request.result?.create_intent || null) !== canonicalJson(intent)) { fail(new Error('创建意图已变化')); return; }
      const existing = store.get(remote.feedback_session_id);
      existing.onerror = () => fail(existing.error);
      existing.onsuccess = () => {
        const record: LocalFeedback = { schema_version: 'local_feedback.v2', principal_id: intent.principal_id, session: structuredClone(remote), server_instance_id: intent.server_instance_id, message_delivery: null, operation_intent: null, draft_text: '' };
        if (existing.result && canonicalJson(existing.result) !== canonicalJson(record)) { fail(new Error('创建会话本地同键冲突')); return; }
        if (!existing.result) store.add(record);
        store.delete(CREATE_ACTIVE); done(record);
      };
    };
  }));
}

export const FEEDBACK_CREATE_INTENT_KEY = 'tcm-next.feedbackCreateIntent.v1';

export function saveFeedbackCreateIntent(intent: FeedbackCreateIntent): void {
  const serialized = JSON.stringify(intent);
  localStorage.setItem(FEEDBACK_CREATE_INTENT_KEY, serialized);
  if (localStorage.getItem(FEEDBACK_CREATE_INTENT_KEY) !== serialized) throw new Error('创建意图未确认保存，未发送请求');
}

export function getFeedbackCreateIntent(): FeedbackCreateIntent | null {
  const raw = localStorage.getItem(FEEDBACK_CREATE_INTENT_KEY);
  if (!raw) return null;
  const intent = JSON.parse(raw) as FeedbackCreateIntent;
  if (!intent || typeof intent.command_id !== 'string' || !intent.command_id || intent.expected_version !== 0 || typeof intent.profile_id !== 'string' || typeof intent.principal_id !== 'string' || typeof intent.server_instance_id !== 'string' || !(intent.source_episode_id === null || typeof intent.source_episode_id === 'string') || intent.source_note_id !== null) throw new Error('本地创建意图不可核验，未发送新请求');
  return intent;
}

export async function migrateLegacyCreateIntent(capability: FeedbackWriteCapability): Promise<'none' | 'migrated' | 'readonly'> {
  let legacyRaw: string | null;
  try {
    legacyRaw = localStorage.getItem(FEEDBACK_CREATE_INTENT_KEY);
  } catch {
    return 'readonly';
  }
  if (legacyRaw === null) return 'none';
  let legacy: FeedbackCreateIntent;
  try {
    legacy = getFeedbackCreateIntent() as FeedbackCreateIntent;
  } catch {
    return 'readonly';
  }
  // 合同 §5.4：created_at 缺失或非法不补猜，旧键保留只读。
  if (typeof legacy.created_at !== 'number' || !Number.isFinite(legacy.created_at)) return 'readonly';
  requireFeedbackWriteCapability(capability, legacy.principal_id, legacy.server_instance_id);
  const intent: FeedbackCreateIntentV1 = {
    schema_version: 'feedback_create_intent.v1', key: 'active',
    request: { command_id: legacy.command_id, expected_version: 0, profile_id: legacy.profile_id,
      source_episode_id: legacy.source_episode_id, source_note_id: null },
    principal_id: legacy.principal_id, server_instance_id: legacy.server_instance_id,
    created_at: legacy.created_at, legacy_original: legacyRaw, phase: 'uncertain', response: null,
  };
  try {
    await transaction<void>([SESSION], 'readwrite', (tx, done, fail) => {
      const store = writableStore(tx, SESSION);
      const request = store.get(CREATE_ACTIVE);
      request.onerror = () => fail(request.error);
      request.onsuccess = () => {
        const existing = request.result?.create_intent as FeedbackCreateIntentV1 | undefined;
        if (existing) {
          // 已有创建槽：必须逐字段一致；不一致时双方保留，交人工核验。
          if (canonicalJson(existing) !== canonicalJson(intent)) return fail(new Error('legacy_conflict'));
          done(); return;
        }
        store.add({ session: { feedback_session_id: CREATE_ACTIVE }, create_intent: intent } satisfies StoredCreateIntent);
        const back = store.get(CREATE_ACTIVE);
        back.onerror = () => fail(back.error);
        back.onsuccess = () => {
          if (canonicalJson(back.result?.create_intent || null) !== canonicalJson(intent)) return fail(new Error('legacy_readback_mismatch'));
          done();
        };
      };
    });
  } catch {
    // 写入失败或回读不一致：IDB 事务已回滚，旧键保持原样。
    return 'readonly';
  }
  // 只有事务提交成功后才删旧键；期间被其他窗口改动则保留。
  try {
    if (localStorage.getItem(FEEDBACK_CREATE_INTENT_KEY) !== legacyRaw) return 'readonly';
    localStorage.removeItem(FEEDBACK_CREATE_INTENT_KEY);
  } catch {
    return 'readonly';
  }
  return 'migrated';
}

export function clearFeedbackCreateIntent(): void {
  try {
    localStorage.removeItem(FEEDBACK_CREATE_INTENT_KEY);
  } catch {
    // 忽略异常
  }
}
