import { type LocalFeedback, type AnalysisOutcome } from './types';
import { withLocalIntentAdmission } from './intentGate';
import { transaction, SESSION, FROZEN, writableStore, mutate, getFrozen } from './db';
import { match, sameOperation, verifyOperationSession, analysisBinding } from './validation';
import { type FrozenInput, canonicalJson } from '../../api/feedback';
import { withIntentNavigationLock } from '../intentNavigationLock';

export function stageAnalysis(record: LocalFeedback, command: Record<string, unknown>) {
  const original = structuredClone(command);
  return withLocalIntentAdmission({ profileIds: [record.session.profile_id], ignoreRecord: record }, () => transaction<LocalFeedback>([SESSION, FROZEN], 'readwrite', (tx, done, fail) => {
    const store = writableStore(tx, SESSION); const request = store.get(record.session.feedback_session_id);
    request.onerror = () => fail(request.error);
    request.onsuccess = () => {
      try {
        const current = request.result as LocalFeedback;
        match(current, record.session.version); sameOperation(current, record);
        if (current.analysis_command || current.message_delivery || current.session.status !== 'frozen') throw new Error('分析已在途或状态冲突');
        const intent = current.operation_intent;
        if (!intent || intent.action !== 'freeze' || intent.phase !== 'response_saved') throw new Error('冻结交接凭据缺失');
        verifyOperationSession(current, current.session);
        const snapshot = writableStore(tx, FROZEN).get(current.session.frozen_snapshot_id!);
        snapshot.onerror = () => fail(snapshot.error);
        snapshot.onsuccess = () => {
          try {
            const frozen = snapshot.result as FrozenInput | undefined;
            if (!frozen || canonicalJson(frozen) !== canonicalJson(intent.response_body?.frozen_input) ||
              original.profile_id !== frozen.profile_id || original.workflow_id !== frozen.workflow_id || original.episode_id !== frozen.episode_id ||
              canonicalJson(original.frozen_input_ref) !== canonicalJson({ input_snapshot_id: frozen.input_snapshot_id,
                confirmation_receipt_id: frozen.receipt.receipt_id, fact_envelope_hash: frozen.fact_envelope_hash })) throw new Error('冻结快照或分析引用不匹配');
            const binding = analysisBinding(current, frozen, original);
            current.operation_intent = null;
            current.analysis_binding = binding; current.analysis_outcome = null;
            current.analysis_command = original; current.analysis_phase = 'intent'; store.put(current); done(current);
          } catch (error) { fail(error); }
        };
      } catch (error) { fail(error); }
    };
  }));
}

export function saveAnalysisOutcome(record: LocalFeedback, outcome: AnalysisOutcome, status = 202) {
  return withIntentNavigationLock(() => mutate(record.session.feedback_session_id, (current, store) => {
    match(current, record.session.version);
    if (!current.analysis_binding || canonicalJson(current.analysis_binding) !== canonicalJson(record.analysis_binding) ||
      canonicalJson(current.analysis_command) !== canonicalJson(record.analysis_command) ||
      !current.analysis_command || !['intent', 'uncertain'].includes(current.analysis_phase || '') ||
      outcome.command_id !== current.analysis_command.command_id || outcome.workflow_id !== current.analysis_command.workflow_id ||
      outcome.workflow_id !== current.session.workflow_id || !Number.isInteger(status) || status < 100 || status > 599) throw new Error('分析响应与本地命令不符');
    current.analysis_outcome = { status, body: structuredClone(outcome) }; current.analysis_phase = 'response_saved'; store.put(current); return current;
  }));
}

export async function recoverAnalysisOutcome(record: LocalFeedback, read: (command: Record<string, unknown>) => Promise<{ status: number; body: AnalysisOutcome }>): Promise<LocalFeedback> {
  if (!record.analysis_command || !record.analysis_binding || !record.session.frozen_snapshot_id) throw new Error('旧分析缺少完整绑定，只读保留');
  const frozen = await getFrozen(record.session.frozen_snapshot_id);
  if (!frozen || canonicalJson(analysisBinding(record, frozen, record.analysis_command)) !== canonicalJson(record.analysis_binding)) throw new Error('分析绑定不可核验，只读保留');
  if (record.analysis_phase === 'response_saved') {
    const response = record.analysis_outcome as { status?: unknown; body?: AnalysisOutcome } | null;
    if (!response || !Number.isInteger(response.status) || Number(response.status) < 100 || Number(response.status) > 599 ||
      response.body?.command_id !== record.analysis_command.command_id || response.body?.workflow_id !== record.session.workflow_id) throw new Error('已存分析响应不可核验，只读保留');
    // Cached acceptance predates any later archive; recheck the public terminal.
    if (['accepted', 'idempotent_replay'].includes(response.body.result)) {
      const remote = await read(structuredClone(record.analysis_command));
      if (![200, 202].includes(remote.status) || remote.body?.command_id !== record.analysis_command.command_id ||
          remote.body?.workflow_id !== record.session.workflow_id || !['accepted', 'idempotent_replay'].includes(remote.body.result)) {
        throw new Error('原分析当前状态不可核验，只读保留');
      }
      return { ...record, analysis_outcome: remote };
    }
    return record;
  }
  const response = await read(structuredClone(record.analysis_command));
  if (!['accepted', 'idempotent_replay'].includes(response.body?.result) || ![200, 202].includes(response.status)) throw new Error('原分析尚无完整终态，只读保留');
  return saveAnalysisOutcome(record, response.body, response.status);
}
