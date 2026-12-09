// 手动隔离浏览器入口：仅 synthetic 数据和唯一测试数据库。
import { openIsolatedFeedbackDb, stageIsolatedCreate, saveIsolatedCreateResponse, clearIsolatedCreateResponse } from './feedbackIsolatedDb';
import type { FeedbackCreateIntentV1 } from './feedbackLocal';
import type { FeedbackSession } from '../api/feedback';

async function run() {
  const name = `feedback-isolated-test-${crypto.randomUUID()}`;
  const first = await openIsolatedFeedbackDb(indexedDB, name);
  const second = await openIsolatedFeedbackDb(indexedDB, name);
  const intent: FeedbackCreateIntentV1 = { schema_version: 'feedback_create_intent.v1', key: 'active', request: { command_id: '00000000-0000-4000-8000-000000000001', expected_version: 0, profile_id: 'synthetic-profile', source_episode_id: null, source_note_id: null }, principal_id: 'synthetic-principal', server_instance_id: 'synthetic-instance', created_at: null, legacy_original: null, phase: 'intent', response: null };
  const candidates = await Promise.allSettled([stageIsolatedCreate(first, intent), stageIsolatedCreate(second, { ...intent, request: { ...intent.request, command_id: '00000000-0000-4000-8000-000000000002' } })]);
  if (candidates.filter(r => r.status === 'fulfilled').length !== 1) throw new Error('CAS failed');
  const read = <T,>(db: IDBDatabase, store: string, key: string) => new Promise<T>((resolve, reject) => { const tx = db.transaction(store); const request = tx.objectStore(store).get(key); request.onsuccess = () => resolve(request.result as T); request.onerror = () => reject(request.error); });
  const persisted = await read<FeedbackCreateIntentV1>(first, 'feedback_create_intents', 'active');
  const abort = first.transaction(['feedback_create_intents', 'feedback_sessions'], 'readwrite');
  const aborted = new Promise<void>(resolve => { abort.onabort = () => resolve(); });
  abort.objectStore('feedback_create_intents').delete('active');
  abort.objectStore('feedback_sessions').add({ session: { feedback_session_id: 'aborted-session' } });
  abort.abort();
  await aborted;
  if (!(await read(first, 'feedback_create_intents', 'active')) || await read(first, 'feedback_sessions', 'aborted-session')) throw new Error('abort did not roll back');
  const session = { feedback_session_id: 'synthetic-session', workflow_id: 'synthetic-workflow', profile_id: 'synthetic-profile', source_episode_id: null, source_note_id: null, identity_fingerprint: 'synthetic-identity', version: 1 } as FeedbackSession;
  const body = { result: 'created', version: 1, session };
  await saveIsolatedCreateResponse(first, persisted, body, session);
  const saved = await read<FeedbackCreateIntentV1>(second, 'feedback_create_intents', 'active');
  if (saved.phase !== 'response_saved') throw new Error('response not saved');
  await clearIsolatedCreateResponse(second, saved);
  if (await read(first, 'feedback_create_intents', 'active')) throw new Error('intent not cleared');
  first.close(); second.close();
  const reopened = await openIsolatedFeedbackDb(indexedDB, name);
  if (!(await read(reopened, 'feedback_sessions', 'synthetic-session'))) throw new Error('session not persisted');
  reopened.close();
  document.body.textContent = 'PASS isolated IDB CAS response reopen';
}
const heartbeat = setInterval(() => undefined, 50);
void run().catch(error => { document.body.textContent = `FAIL ${String(error)}`; }).finally(() => clearInterval(heartbeat));
