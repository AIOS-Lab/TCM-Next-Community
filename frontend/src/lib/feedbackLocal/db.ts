import { assertLocalValueWritable } from '../profileDeletionLocal';
import { type LocalFeedback, type FeedbackCreateIntentV1 } from './types';
import { type FrozenInput } from '../../api/feedback';

export const SESSION = 'feedback_sessions';

export const FROZEN = 'feedback_frozen_inputs';

export function writableStore(tx: IDBTransaction, name: string): IDBObjectStore {
  const store = tx.objectStore(name);
  return new Proxy(store, { get(target, key) {
    if (key === 'put' || key === 'add') return (value: unknown, id?: IDBValidKey) => {
      try { assertLocalValueWritable(value); } catch (error) { tx.abort(); throw error; }
      return id === undefined ? target[key](value) : target[key](value, id);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

export function openFeedbackDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('TCMNextLocal', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SESSION)) db.createObjectStore(SESSION, { keyPath: 'session.feedback_session_id' });
      if (!db.objectStoreNames.contains(FROZEN)) db.createObjectStore(FROZEN, { keyPath: 'input_snapshot_id' });
    };
    req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
    req.onerror = () => reject(req.error || new Error('本地数据库不可用'));
    req.onblocked = () => reject(new Error('本地数据库升级被其他窗口阻塞，请关闭旧窗口后重试'));
  });
}

export async function transaction<T>(stores: string[], mode: IDBTransactionMode,
  work: (tx: IDBTransaction, done: (value: T) => void, fail: (err: unknown) => void) => void): Promise<T> {
  const db = await openFeedbackDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let output: T; let failure: unknown;
    tx.oncomplete = () => { db.close(); resolve(output); };
    tx.onabort = () => { db.close(); reject(failure || tx.error || new Error('本地事务未提交')); };
    tx.onerror = () => { failure = tx.error; };
    const fail = (err: unknown) => { failure = err; try { tx.abort(); } catch { /* ignore if already aborted */ } };
    try { work(tx, value => { output = value; }, fail); }
    catch (error) { fail(error); }
  });
}

export function mutate<T>(sid: string, operation: (record: LocalFeedback | undefined, store: IDBObjectStore, tx: IDBTransaction) => T, frozen = false) {
  return transaction<T>(frozen ? [SESSION, FROZEN] : [SESSION], 'readwrite', (tx, done, fail) => {
    const store = writableStore(tx, SESSION);
    const req = store.get(sid);
    req.onsuccess = () => {
      try { done(operation(req.result, store, tx)); }
      catch (err) { fail(err); }
    };
    req.onerror = () => fail(req.error || new Error('读取本地会话失败'));
  });
}

export async function readIntentGateRecords(): Promise<{ records: unknown[]; frozen: unknown[] }> {
  if (typeof indexedDB === 'undefined') throw new Error('本地数据库目录不可核验');
  if (typeof indexedDB.databases === 'function') {
    const databases = await indexedDB.databases();
    if (!Array.isArray(databases)) throw new Error('数据库目录格式不可核验');
    if (!databases.some(db => db.name === 'TCMNextLocal')) return { records: [], frozen: [] };
  }
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('TCMNextLocal');
    open.onupgradeneeded = () => { open.transaction?.abort(); reject(new Error('本地库不存在且无目录证明')); };
    open.onerror = () => reject(open.error || new Error('本地库不可读'));
    open.onblocked = () => reject(new Error('本地库被阻塞'));
    open.onsuccess = () => {
      const db = open.result; db.onversionchange = () => db.close();
      try {
        if (!db.objectStoreNames.contains(SESSION) || !db.objectStoreNames.contains(FROZEN)) throw new Error('反馈存储结构缺失');
        const tx = db.transaction([SESSION, FROZEN], 'readonly');
        const snapshot: { records: unknown[]; frozen: unknown[] } = { records: [], frozen: [] };
        for (const [name, key] of [[SESSION, 'records'], [FROZEN, 'frozen']] as const) {
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => { snapshot[key] = request.result; };
          request.onerror = () => reject(request.error || new Error('反馈与冻结副本读取失败'));
        }
        tx.oncomplete = () => { db.close(); resolve(snapshot); };
        tx.onabort = tx.onerror = () => { db.close(); reject(tx.error || new Error('读取事务失败')); };
      } catch (error) { db.close(); reject(error); }
    };
  });
}

export function listLocalFeedback() {
  return transaction<LocalFeedback[]>([SESSION], 'readonly', (tx, done) => {
    const req = writableStore(tx, SESSION).getAll(); req.onsuccess = () => done(req.result.filter((row: LocalFeedback) => row.session?.feedback_session_id !== '__feedback_create_active__'));
  });
}

export function getFrozen(id: string) {
  return transaction<FrozenInput | undefined>([FROZEN], 'readonly', (tx, done) => {
    const req = writableStore(tx, FROZEN).get(id); req.onsuccess = () => done(req.result);
  });
}

export const CREATE_ACTIVE = '__feedback_create_active__';

export function readStoredFeedbackCreateIntent() {
  return transaction<FeedbackCreateIntentV1 | null>([SESSION], 'readonly', (tx, done, fail) => {
    const request = writableStore(tx, SESSION).get(CREATE_ACTIVE);
    request.onsuccess = () => done(request.result?.create_intent || null);
    request.onerror = () => fail(request.error);
  });
}
