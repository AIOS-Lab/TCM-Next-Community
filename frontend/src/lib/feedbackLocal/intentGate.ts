import { type LocalIntentGateOptions, type LocalIntentGateResult, type LocalFeedback, type StoredCreateIntent, type AppliedAnalysisCandidate, type IsolatedFeedbackIntent } from './types';
import { readConfirmIntent } from '../confirmIntent';
import { readIntentGateRecords } from './db';
import { type ActiveEncounterSnapshot } from '../../features/workbench/types';
import { verifyFeedbackSourceRevision, verifyAnalysisFrozen, verifyAnalysisSuccess, verifyAppliedCandidate } from './validation';
import { canonicalJson, type FrozenInput } from '../../api/feedback';
import { withIntentNavigationLock } from '../intentNavigationLock';

export async function inspectLocalOperationIntents(options: LocalIntentGateOptions = {}): Promise<LocalIntentGateResult> {
  try {
    const relevant = (pid: string | null) => !options.profileIds || options.profileIds.includes(pid);
    const confirmation = readConfirmIntent();
    if (confirmation.corrupt) return { status: 'unknown' };
    // Confirm/create slots are global: a profile filter cannot authorize overwrite.
    if (confirmation.view || (await import('./intents')).getFeedbackCreateIntent()) return { status: 'pending' };
    let pending = false;
    for (const key of Object.keys(localStorage).filter(k => k.startsWith('tcm-next.profile-delete-intent.v1.'))) {
      const value = JSON.parse(localStorage.getItem(key)!);
      if (value?.profile_id !== decodeURIComponent(key.slice('tcm-next.profile-delete-intent.v1.'.length)) || !value.request?.command_id || typeof value.server_deleted !== 'boolean') return { status: 'unknown' };
      if (relevant(value.profile_id)) pending = true;
    }
    const snapshot = await readIntentGateRecords();
    if (!Array.isArray(snapshot.records) || !Array.isArray(snapshot.frozen)) return { status: 'unknown' };
    let handoffMatched = false;
    let handoffSnapshot: ActiveEncounterSnapshot | undefined;
    for (const value of snapshot.records) {
      if (!value || typeof value !== 'object') return { status: 'unknown' };
      const record = value as LocalFeedback;
      if (record.session?.feedback_session_id === '__feedback_create_active__') {
        const create = (value as StoredCreateIntent).create_intent;
        if (!create || create.schema_version !== 'feedback_create_intent.v1' || !create.principal_id || !create.server_instance_id || !create.request?.command_id || create.request.expected_version !== 0 || !['intent', 'response_saved', 'uncertain'].includes(create.phase)) return { status: 'unknown' };
        return { status: 'pending' };
      }
      const s = record.session;
      if (record.schema_version !== 'local_feedback.v2' || typeof record.principal_id !== 'string' || !record.principal_id || typeof record.server_instance_id !== 'string' || !record.server_instance_id ||
          s?.schema_version !== 'feedback_session.v1' || !s.feedback_session_id || !s.profile_id || !s.workflow_id || !s.identity_fingerprint || !Number.isInteger(s.version) || s.version < 0) return { status: 'unknown' };
      verifyFeedbackSourceRevision(s);
      const principal = options.principalId || options.allowAnalysisHandoff?.capability?.principal_id || options.allowAppliedAnalysis?.capability?.principal_id;
      const instance = options.serverInstanceId || options.allowAnalysisHandoff?.capability?.server_instance_id || options.allowAppliedAnalysis?.capability?.server_instance_id;
      if (principal && record.principal_id !== principal) return { status: 'unknown' };
      if (options.ignoreRecord && canonicalJson(record) === canonicalJson(options.ignoreRecord)) continue;
      if (record.analysis_phase === 'response_saved' && !record.operation_intent && !record.message_delivery) {
        const frozen = snapshot.frozen.filter(value => (value as FrozenInput)?.input_snapshot_id === s.frozen_snapshot_id);
        if (!record.analysis_binding || !record.analysis_command || frozen.length !== 1) return { status: 'unknown' };
        await verifyAnalysisFrozen(record, frozen[0] as FrozenInput);
        verifyAnalysisSuccess(record, record.analysis_outcome);
        const { inspectRecoverableEncounter, inspectPreservedAnalysisCandidate } = await import('../../store/useWorkbenchStore');
        const encounter = await inspectRecoverableEncounter(s.workflow_id);
        if (encounter.status === 'corrupt' || encounter.status === 'unavailable') return { status: 'unknown' };
        const handoff = options.allowAnalysisHandoff;
        if (encounter.status === 'closed') {
          if (handoff?.record.session.feedback_session_id === s.feedback_session_id) return { status: 'unknown' };
          continue;
        }
        if (instance && record.server_instance_id !== instance) return { status: 'unknown' };
        if (handoff?.record.session.feedback_session_id === s.feedback_session_id) {
          if (canonicalJson(handoff.record) !== canonicalJson(record)) return { status: 'unknown' };
          const result = verifyAnalysisSuccess(record, handoff.response);
          const candidate: AppliedAnalysisCandidate = { profile_id: s.profile_id!, episode_id: s.target_episode_id!, workflow_id: s.workflow_id,
            generation_id: result.data.generation_id as string, state_version: result.body.current_version as number,
            inference: result.inference, review: result.review, capability: handoff.capability, draftInspection: handoff.draftInspection };
          verifyAppliedCandidate(record, candidate);
          const preserved = inspectPreservedAnalysisCandidate(candidate, s.source_episode_id, encounter);
          if (preserved.status !== 'clear') return { status: 'unknown' };
          handoffSnapshot = preserved.snapshot;
          handoffMatched = true; continue;
        }
        const applied = options.allowAppliedAnalysis;
        if (applied && s.profile_id === applied.profile_id && s.target_episode_id === applied.episode_id && s.workflow_id === applied.workflow_id) {
          verifyAppliedCandidate(record, applied);
          if (inspectPreservedAnalysisCandidate(applied, s.source_episode_id, encounter).status !== 'clear') return { status: 'unknown' };
          continue;
        }
      }
      if (instance && record.server_instance_id !== instance) return { status: 'unknown' };
      if (relevant(s.profile_id) && (record.message_delivery != null || record.analysis_command != null || record.operation_intent != null || record.analysis_phase != null)) pending = true;
    }
    if (options.allowAnalysisHandoff && !handoffMatched) return { status: 'unknown' };
    return { status: pending ? 'pending' : 'clear', ...(!pending && handoffSnapshot ? { handoff_snapshot: handoffSnapshot } : {}) };
  } catch { return { status: 'unknown' }; }
}

export async function inspectEncounterRecoveryIntents(principalId: string, serverInstanceId: string): Promise<{ status: 'clear' | 'pending' | 'unknown' }> {
  if (!principalId || !serverInstanceId) return { status: 'unknown' };
  return inspectLocalOperationIntents({ principalId, serverInstanceId });
}

export async function requireLocalIntentAdmission(options: LocalIntentGateOptions = {}) {
  if ((await inspectLocalOperationIntents(options)).status !== 'clear') throw new Error('存在未决操作或记录不可核验，不创建新命令');
}

export function withLocalIntentAdmission<T>(options: LocalIntentGateOptions, work: () => T | Promise<T>): Promise<T> {
  return withIntentNavigationLock(async () => { await requireLocalIntentAdmission(options); return work(); });
}

export function isolatedFeedbackRecovery(intent: IsolatedFeedbackIntent): 'read_only' | 'response_requires_verification' {
  return intent.phase === 'response_saved' && intent.response !== undefined
    ? 'response_requires_verification' : 'read_only';
}
