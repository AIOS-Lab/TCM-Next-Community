import { type FeedbackSession, type MessageResponse, canonicalJson, type FrozenInput } from '../../api/feedback';
import { withIntentNavigationLock } from '../intentNavigationLock';
import { mutate, writableStore, FROZEN, transaction, SESSION, CREATE_ACTIVE } from './db';
import { type LocalFeedback, type Delivery, type UIDraft } from './types';
import { match, verifyFeedbackSourceRevision } from './validation';
import { withLocalIntentAdmission } from './intentGate';

export function createLocalFeedback(session: FeedbackSession, instance: string, principal?: string) {
  return withIntentNavigationLock(() => mutate(session.feedback_session_id, (existing, store) => {
    if (existing) throw new Error('本地会话已存在');
    const record: LocalFeedback = { session, server_instance_id: instance, message_delivery: null, draft_text: '',
      ...(principal ? { schema_version: 'local_feedback.v2' as const, principal_id: principal, operation_intent: null } : {}) };
    store.add(record); return record;
  }));
}

export function saveDraft(sid: string, version: number, text: string, expectedText: string) {
  return withIntentNavigationLock(() => mutate(sid, (record, store) => {
    match(record, version);
    if ((record.draft_text || '') !== expectedText) throw new Error('另一窗口已修改本地原话，请先重新读取');
    if (record.message_delivery) throw new Error('原消息尚未完成，不可覆盖');
    record.draft_text = text; store.put(record); return record;
  }));
}

export function stageMessage(sid: string, version: number, delivery: Delivery, expectedDraft = '') {
  const original = structuredClone(delivery);
  return withLocalIntentAdmission({}, () => mutate(sid, (record, store) => {
    match(record, version);
    if (record.operation_intent || record.analysis_command) throw new Error('存在未决操作，不发送');
    if ((record.draft_text || '') !== expectedDraft) throw new Error('本地原话已被其他窗口修改，不发送');
    if (record.message_delivery || record.server_instance_id !== delivery.server_instance_id) throw new Error('消息争用或实例已变化');
    record.message_delivery = original; record.draft_text = ''; store.put(record); return record;
  }));
}

export function saveMessageResponse(sid: string, delivery: Delivery, response: MessageResponse, status = 200) {
  return withIntentNavigationLock(() => mutate(sid, (record, store) => {
    match(record, delivery.request.expected_version);
    const current = record.message_delivery;
    if (!current || current.phase !== 'intent' || current.request.command_id !== delivery.request.command_id ||
      current.request_hash !== delivery.request_hash || current.server_instance_id !== delivery.server_instance_id ||
      (status === 200 && (response.session.feedback_session_id !== sid || response.session.identity_fingerprint !== record.session.identity_fingerprint ||
      response.session.profile_id !== record.session.profile_id || response.session.workflow_id !== record.session.workflow_id ||
      response.session.source_episode_id !== record.session.source_episode_id || response.session.source_note_id !== record.session.source_note_id ||
      response.version !== response.session.version || response.summary_version !== response.session.summary_version ||
      response.version <= record.session.version || !response.session.messages.some(m => m.message_id === delivery.request.message_id && m.text === delivery.request.text)))) {
      throw new Error('响应与本地 intent 不匹配');
    }
    record.message_delivery = { ...current, phase: 'response_saved', response_status: status, response_body: structuredClone(response) };
    store.put(record); return record;
  }));
}

export function archiveMessage(sid: string, version: number, delivery: Delivery, remote?: FeedbackSession) {
  return withIntentNavigationLock(() => mutate(sid, (record, store) => {
    match(record, version);
    const d = record.message_delivery;
    if (!d || d.phase !== 'response_saved' || d.request.command_id !== delivery.request.command_id || d.request_hash !== delivery.request_hash || d.server_instance_id !== delivery.server_instance_id) throw new Error('本地归档条件不匹配');
    if (d.response_status !== 200 || !remote || !d.response_body || canonicalJson(d.response_body.session) !== canonicalJson(remote)) throw new Error('消息首响应尚未经 GET 核验');
    verifyFeedbackSourceRevision(record.session, remote.source_revision);
    record.session = structuredClone(remote);
    record.message_delivery = null; store.put(record); return record;
  }));
}

export function markUncertain(sid: string) {
  return withIntentNavigationLock(() => mutate(sid, (record, store) => {
    if (!record) throw new Error('本地会话不存在');
    if (record.message_delivery?.phase === 'intent') record.message_delivery.phase = 'uncertain';
    if (record.analysis_phase === 'intent') record.analysis_phase = 'uncertain';
    store.put(record); return record;
  }));
}

export function saveSession(previous: LocalFeedback, session: FeedbackSession, frozen?: FrozenInput) {
  return withIntentNavigationLock(() => mutate(session.feedback_session_id, (record, store, tx) => {
    match(record, previous.session.version);
    if (record.message_delivery || session.identity_fingerprint !== record.session.identity_fingerprint || session.profile_id !== record.session.profile_id || session.workflow_id !== record.session.workflow_id || session.version <= record.session.version) throw new Error('会话更新冲突');
    if (frozen) {
      if (frozen.session_id !== session.feedback_session_id || frozen.input_snapshot_id !== session.frozen_snapshot_id || frozen.receipt.session_version !== session.version) throw new Error('冻结快照与会话不匹配');
      writableStore(tx, FROZEN).add(frozen);
    }
    record.session = session; store.put(record); return record;
  }, Boolean(frozen)));
}

export function discardLocal(record: LocalFeedback) {
  return withIntentNavigationLock(() => mutate(record.session.feedback_session_id, (current, store) => {
    match(current, record.session.version);
    if (current.message_delivery || current.analysis_command || current.session.frozen_snapshot_id) throw new Error('在途或冻结内容不可丢弃');
    store.delete(current.session.feedback_session_id); return true;
  }));
}

export function saveUiDraft(sid: string, draftPatch: Partial<UIDraft>, expected_revision: number) {
  return withIntentNavigationLock(() => mutate(sid, (record, store) => {
    if (!record) throw new Error('本地会话不存在');
    const prev = record.ui_draft || { edit_revision: 0, updated_at: Date.now() };
    if (prev.edit_revision !== expected_revision) throw new Error('另一窗口已修改表单草稿，请重新打开会话后再编辑');
    const nextRevision = prev.edit_revision + 1;
    record.ui_draft = {
      ...prev,
      ...draftPatch,
      edit_revision: nextRevision,
      updated_at: Date.now(),
    };
    store.put(record);
    return record;
  }));
}

export function purgeFeedbackProfile(pid: string) {
  return transaction<void>([SESSION, FROZEN], 'readwrite', (tx, done, fail) => {
    for (const name of [SESSION, FROZEN]) {
      const cursor = tx.objectStore(name).openCursor();
      cursor.onerror = () => fail(cursor.error);
      cursor.onsuccess = () => {
        const current = cursor.result;
        if (!current) { done(); return; }
        const row = current.value;
        const owner = name === FROZEN ? row.profile_id : row.session?.feedback_session_id === CREATE_ACTIVE ? row.create_intent?.request?.profile_id : row.session?.profile_id;
        if (typeof owner !== 'string' && owner !== null) { fail(new Error('本地反馈记录归属损坏，未宣称清理完成')); return; }
        if (owner === pid) current.delete();
        current.continue();
      };
    }
  });
}
