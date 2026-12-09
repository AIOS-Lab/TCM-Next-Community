import { formatReviewText, suggestedDoseLabel } from './recommendationDisplay';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { apiGetChecked } from '../../lib/client';
import { genCommandId } from '../../lib/id';
import { getEpisodeHistorySummary } from '../../api/feedback';
import {
  DRAFT_INSPECT_SCHEMA, DRAFT_RECEIPT_SCHEMA, DRAFT_RESTORE_SCHEMA,
  inspectDraft, restoreDraftExplicit,
  type DraftReceipt, type InspectDraftResponse, type PendingDraft,
} from '../../api/drafts';
import {
  backendDraftToSnapshot, captureAsyncScope, continueLocalEncounter,
  isCurrentScope, listProfileEncounterRecords, useWorkbenchStore,
} from '../../store/useWorkbenchStore';
import type { EpisodeHistoryEntry, EpisodeHistorySummaryResponse, Herb } from '../../types/api';
import type { ActiveEncounterSnapshot, RecordSelection, SwitchResult } from './types';
import { decideRestoreOutcome, VERIFICATION_TIPS } from './draftRestore';
import { genderLabel } from './followupSource';
import HerbTable from './HerbTable';

export interface SavedProfileRecord {
  kind: 'saved';
  key: string;
  source: 'active' | 'local' | 'backend';
  snapshot: ActiveEncounterSnapshot;
  closed: boolean;
  draft?: PendingDraft;
  receipt?: DraftReceipt;
  restorable?: boolean;
}

export interface HistoryProfileRecord {
  kind: 'history';
  key: string;
  episodeId: string;
  chiefComplaint: string;
  status: 'verified' | 'unavailable' | 'unarchived' | 'error';
  entry?: EpisodeHistoryEntry;
  truncated: boolean;
  warning?: string;
}

type ProfileRecord = SavedProfileRecord | HistoryProfileRecord;
interface LoadedView {
  selectionId: number;
  records: ProfileRecord[];
  selectedKey: string | null;
  loading: boolean;
  warnings: string[];
}
export interface ProfileRecordViewModel extends LoadedView {
  selection: RecordSelection;
  selected: ProfileRecord | null;
  busy: boolean;
  operationNotice: string | null;
  chooseRecord: (key: string) => void;
  reload: () => void;
  continueEncounter: () => Promise<void>;
  newEncounter: () => Promise<void>;
  beginFollowup: () => void;
  showHistory: () => void;
  close: () => void;
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown): string => {
  if (value === undefined || value === null || value === '') return '未保存';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
};
const time = (value: unknown): string => finite(value) && value > 0
  ? new Date(value < 1e12 ? value * 1000 : value).toLocaleString('zh-CN') : '保存时间不可核验';
const errorText = (error: unknown): string => error instanceof Error ? error.message : '读取结果不可核验';
const initial = (selectionId: number): LoadedView => ({ selectionId, records: [], selectedKey: null, loading: true, warnings: [] });

// 身份必须由草稿及公开回执共同证明，不能用所选档案补造草稿归属。
function verifiedDraft(response: InspectDraftResponse, pid: string, eid: string): { draft: PendingDraft; receipt: DraftReceipt } | null {
  const draft = response.draft;
  const receipt = response.receipt;
  if (response.result !== 'inspected' || response.schema_version !== DRAFT_INSPECT_SCHEMA || response.status !== 'present' ||
      response.scope?.profile_id !== pid || response.scope.episode_id !== eid || !draft || !receipt ||
      draft.schema_version !== 'pending_prescription_draft.v1' || receipt.schema_version !== DRAFT_RECEIPT_SCHEMA ||
      !draft.workflow_id || !draft.draft_id || draft.profile_id !== pid || draft.episode_id !== eid ||
      receipt.scope?.profile_id !== pid || receipt.scope.episode_id !== eid || receipt.scope.workflow_id !== draft.workflow_id ||
      receipt.draft_id !== draft.draft_id || !Number.isInteger(receipt.state_version) || receipt.state_version < 1 ||
      receipt.state_version !== draft.state_version || receipt.generation_id !== (draft.generation_id ?? null) ||
      !(receipt.generation_id === null || typeof receipt.generation_id === 'string') ||
      !finite(receipt.saved_at) || receipt.saved_at !== draft.saved_at || receipt.status !== draft.status ||
      receipt.awaiting_state !== (draft.awaiting_state ?? '') || typeof receipt.review_status !== 'string') return null;
  return { draft, receipt };
}

function historyRecords(summary: EpisodeHistorySummaryResponse, selection: RecordSelection, eid: string): HistoryProfileRecord[] {
  if (!summary || !['episode_history_summary.v1', 'episode_history_summary.v2'].includes(summary.schema_version) || summary.profile_id !== selection.profileId ||
      summary.episode_id !== eid || typeof summary.chief_complaint !== 'string' || !Array.isArray(summary.entries) ||
      typeof summary.truncated !== 'boolean' || !['archived', 'unarchived'].includes(summary.reference_status)) {
    throw new Error('历史摘要格式或归属不可核验');
  }
  const base = { kind: 'history' as const, episodeId: eid, chiefComplaint: summary.chief_complaint, truncated: summary.truncated };
  if (summary.reference_status === 'unarchived') {
    if (summary.entries.length) throw new Error('未归档摘要含冲突记录，暂不可核验');
    return [{ ...base, key: `history:${eid}:unarchived`, status: 'unarchived' }];
  }
  if (!summary.entries.length) throw new Error('归档摘要缺少记录，暂不可核验');
  return summary.entries.filter(entry => !selection.workflowId || entry.workflow_id === selection.workflowId).map((entry, index) => {
    const rx = entry?.prescription;
    if (!entry || !entry.workflow_id || !finite(entry.recorded_at) || typeof entry.archived_with_risk !== 'boolean' ||
        !rx || !['verified', 'unavailable'].includes(rx.status)) throw new Error('历史记录内容不可核验');
    if (rx.status === 'verified') {
      const data = rx.data;
      if (!data || typeof data.prescription_name !== 'string' || !Array.isArray(data.herbs) ||
          !(data.confirmed_doses === null || finite(data.confirmed_doses)) ||
          !(data.review_band === null || typeof data.review_band === 'string') ||
          data.herbs.some(herb => !herb || typeof herb.name !== 'string' || !(herb.dose_gram === null || finite(herb.dose_gram)))) {
        throw new Error('归档方剂内容不可核验');
      }
    } else if (rx.data !== null || !['unproven_link', 'legacy_record_incomplete'].includes(rx.reason)) {
      throw new Error('归档方剂不可用原因不可核验');
    }
    return { ...base, key: `history:${eid}:${entry.workflow_id}:${entry.recorded_at}:${index}`, status: rx.status, entry };
  });
}

const recordTime = (record: ProfileRecord) => {
  const value = record.kind === 'saved' ? record.snapshot.savedAt : record.entry?.recorded_at ?? 0;
  return finite(value) ? value < 1e12 ? value * 1000 : value : 0;
};
const sortRecords = (records: ProfileRecord[]) => [...records].sort((a, b) => {
  const priority = (record: ProfileRecord) => record.kind !== 'saved' ? 3 : record.source === 'active' ? 0 : record.source === 'local' ? 1 : 2;
  return priority(a) - priority(b) || recordTime(b) - recordTime(a);
});

export function useProfileRecordView(selection: RecordSelection | null): ProfileRecordViewModel | null {
  const selectionNotice = useWorkbenchStore(state => state.recordSelectionNotice);
  const [loaded, setLoaded] = useState<LoadedView>(() => initial(selection?.selectionId ?? -1));
  const [reloadId, setReloadId] = useState(0);
  const [operation, setOperation] = useState<{ selectionId: number; busy: boolean; notice: string | null }>({ selectionId: -1, busy: false, notice: null });
  const selectionRef = useRef(selection);
  const loadedRef = useRef(loaded);
  const operationToken = useRef(0);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  selectionRef.current = selection;
  loadedRef.current = loaded;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; operationToken.current++; }; }, []);

  useEffect(() => {
    if (!selection) return;
    let cancelled = false;
    const sid = selection.selectionId;
    operationToken.current++;
    busyRef.current = false;
    setOperation({ selectionId: sid, busy: false, notice: null });
    const current = () => !cancelled && selectionRef.current?.selectionId === sid;
    const previous = loadedRef.current.selectionId === sid ? loadedRef.current.records : [];
    setLoaded(old => old.selectionId === sid ? { ...old, loading: true, warnings: [] } : initial(sid));
    const publish = (records: ProfileRecord[], warnings: string[], loading: boolean) => {
      if (!current()) return;
      setLoaded(old => ({ selectionId: sid, records: sortRecords(records), warnings: [...new Set(warnings)], loading,
        selectedKey: records.some(record => record.key === old.selectedKey) ? old.selectedKey : sortRecords(records)[0]?.key ?? null }));
    };
    void (async () => {
      const warnings: string[] = [];
      let records: ProfileRecord[] = [];
      try {
        const local = await listProfileEncounterRecords(selection.profileId);
        if (!current()) return;
        if (local.warning) warnings.push(local.warning);
        if (selection.tab === 'current') {
          records = local.records.filter(record => record.snapshot.profileId === selection.profileId &&
            (!selection.workflowId || record.workflowId === selection.workflowId) &&
            (!selection.episodeId || record.snapshot.episodeId === selection.episodeId)).map(record => ({
              kind: 'saved' as const, key: `saved:${record.workflowId}`, source: record.source,
              snapshot: record.snapshot, closed: record.closed,
            }));
          if (local.warning) records.push(...previous.filter(record => record.kind === 'saved' && record.source !== 'backend' && !records.some(r => r.key === record.key)));
        }
        publish(records.length ? records : previous, warnings, true);
      } catch (error) {
        if (!current()) return;
        warnings.push(`本机记录读取失败：${errorText(error)}`);
        records = previous.filter(record => record.kind === 'saved' && record.source !== 'backend');
        publish(records.length ? records : previous, warnings, true);
      }
      let eids: string[] = selection.episodeId ? [selection.episodeId] : [];
      if (!selection.episodeId) {
        try {
          const episodes = await apiGetChecked<unknown>(`/profiles/${encodeURIComponent(selection.profileId)}/episodes`);
          if (!current()) return;
          if (!Array.isArray(episodes) || episodes.some(ep => !object(ep) || !(typeof ep.episode_id === 'string' || typeof ep.id === 'string'))) {
            throw new Error('病程列表格式不可核验');
          }
          eids = [...new Set(episodes.map(ep => ep.episode_id || ep.id).filter(Boolean))];
        } catch (error) {
          if (!current()) return;
          warnings.push(`病程列表读取失败：${errorText(error)}；列表可能不完整`);
          publish(records.length ? records : previous, warnings, false);
          return;
        }
      }
      if (selection.tab === 'current') {
        const inspected = await Promise.all(eids.map(async eid => {
          try { return { eid, response: await inspectDraft(selection.profileId, eid) }; }
          catch { return { eid, response: { result: 'unverifiable_response' } as InspectDraftResponse }; }
        }));
        if (!current()) return;
        for (const { eid, response } of inspected) {
          const absent = response.result === 'inspected' && response.schema_version === DRAFT_INSPECT_SCHEMA && response.status === 'absent' &&
            response.scope?.profile_id === selection.profileId && response.scope.episode_id === eid;
          if (absent) continue;
          const verified = verifiedDraft(response, selection.profileId, eid);
          if (!verified || response.block_reason === 'deleting') {
            const code = response.block_reason || response.error?.code || response.result;
            warnings.push(`病程 ${eid}：${VERIFICATION_TIPS[code] || '草稿归属、回执或内容暂不可核验'}`);
            records.push(...previous.filter(record => record.kind === 'saved' && record.source === 'backend' && record.snapshot.episodeId === eid));
            continue;
          }
          if (selection.workflowId && verified.draft.workflow_id !== selection.workflowId) continue;
          const existing = records.find(record => record.kind === 'saved' && record.snapshot.workflowId === verified.draft.workflow_id) as SavedProfileRecord | undefined;
          if (existing) {
            if (!existing.closed) { existing.draft = verified.draft; existing.receipt = verified.receipt; }
          } else {
            try {
              records.push({ kind: 'saved', key: `saved:${verified.draft.workflow_id}`, source: 'backend',
                snapshot: backendDraftToSnapshot(verified.draft, selection.profileInput), closed: false,
                draft: verified.draft, receipt: verified.receipt, restorable: response.restorable === true });
            } catch (error) {
              warnings.push(`病程 ${eid}：保存内容投影不可核验，未改写原现场（${errorText(error)}）`);
              records.push(...previous.filter(record => record.kind === 'saved' && record.source === 'backend' && record.snapshot.episodeId === eid));
            }
          }
          if (response.restorable !== true) warnings.push(`病程 ${eid}：${VERIFICATION_TIPS[response.block_reason || 'invalid_receipt']}`);
        }
        publish(records, warnings, true);
      }
      if (selection.tab === 'history' || !records.length) {
        const summaries = await Promise.all(eids.map(async eid => {
          try { return historyRecords(await getEpisodeHistorySummary(selection.profileId, eid), selection, eid); }
          catch (error) {
            return [{ kind: 'history' as const, key: `history:${eid}:error`, episodeId: eid, chiefComplaint: '',
              status: 'error' as const, truncated: false, warning: `历史读取失败：${errorText(error)}` }];
          }
        }));
        if (!current()) return;
        for (const group of summaries) {
          const failure = group.find(record => record.status === 'error');
          if (failure) {
            warnings.push(`病程 ${failure.episodeId}：${failure.warning}`);
            const retained = previous.filter(record => record.kind === 'history' && record.episodeId === failure.episodeId && record.status !== 'error');
            records.push(...(retained.length ? retained : group));
          } else records.push(...group);
        }
      }
      if (!current()) return;
      if (!records.length && selection.workflowId) warnings.push('未找到可核验的指定工作流记录，未改为其他分析');
      publish(records, warnings, false);
    })();
    return () => { cancelled = true; operationToken.current++; busyRef.current = false; };
  }, [selection?.selectionId, reloadId]);

  if (!selection) return null;
  const state = loaded.selectionId === selection.selectionId ? loaded : initial(selection.selectionId);
  const selected = state.records.find(record => record.key === state.selectedKey) ?? null;
  const isSelected = () => mounted.current && selectionRef.current?.selectionId === selection.selectionId &&
    useWorkbenchStore.getState().recordSelection?.selectionId === selection.selectionId;
  const run = async (action: (current: () => boolean) => Promise<void>) => {
    if (busyRef.current || !isSelected()) return;
    busyRef.current = true;
    const token = ++operationToken.current;
    const current = () => isSelected() && operationToken.current === token;
    setOperation({ selectionId: selection.selectionId, busy: true, notice: null });
    try { await action(current); }
    catch (error) { if (current()) setOperation({ selectionId: selection.selectionId, busy: false, notice: `操作未完成：${errorText(error)}，已保留查看内容` }); }
    finally {
      if (operationToken.current === token) busyRef.current = false;
      if (current()) setOperation(old => ({ ...old, busy: false }));
    }
  };
  const notice = (message: string) => setOperation({ selectionId: selection.selectionId, busy: false, notice: message });
  const switchError = (result: SwitchResult) => {
    const detail = useWorkbenchStore.getState().encounterNavError?.detail;
    return detail || (result.reason === 'save_failed' ? '当前现场保存失败，未切换分析' :
      result.reason === 'busy' ? '未决操作待核验或当前任务进行中，请返回原现场处理' : '记录不可核验或操作被阻断，未切换分析');
  };
  const close = () => { if (isSelected()) useWorkbenchStore.getState().closeProfileRecord(); };
  return {
    ...state, selection, selected,
    warnings: selectionNotice ? [...new Set([...state.warnings, selectionNotice])] : state.warnings,
    busy: operation.selectionId === selection.selectionId && operation.busy,
    operationNotice: operation.selectionId === selection.selectionId ? operation.notice : null,
    chooseRecord: key => {
      if (!isSelected() || !state.records.some(record => record.key === key)) return;
      operationToken.current++; busyRef.current = false;
      setOperation({ selectionId: selection.selectionId, busy: false, notice: null });
      setLoaded(old => ({ ...old, selectedKey: key }));
    },
    reload: () => { if (isSelected()) setReloadId(id => id + 1); },
    close,
    showHistory: () => { if (isSelected()) useWorkbenchStore.getState().openProfileRecord(selection.profileId, selection.profileInput,
      { workflowId: selection.workflowId, episodeId: selection.episodeId, tab: 'history' }); },
    beginFollowup: () => {
      if (!isSelected() || busyRef.current) return;
      window.dispatchEvent(new CustomEvent('tcm-profile-record-followup', { detail: {
        profileId: selection.profileId, profileInput: selection.profileInput, selectionId: selection.selectionId,
      } }));
    },
    newEncounter: () => run(async current => {
      const result = await useWorkbenchStore.getState().requestEncounter({ kind: 'new_encounter', profileId: selection.profileId, profileInput: selection.profileInput });
      if (!current()) return;
      if (result.status === 'opened') {
        const target = captureAsyncScope();
        if (target.profileId !== selection.profileId || !result.workflowId || target.workflowId !== result.workflowId) {
          notice('新分析作用域暂不可核验，已保留查看内容'); return;
        }
        close();
      } else notice(switchError(result));
    }),
    continueEncounter: () => run(async current => {
      if (!selected || selected.kind !== 'saved' || selected.closed || selection.tab === 'history') return;
      const active = useWorkbenchStore.getState();
      if (selected.source !== 'backend' && active.profileId === selection.profileId && active.workflowId === selected.snapshot.workflowId && active.episodeId === selected.snapshot.episodeId) { close(); return; }
      if (selected.source !== 'backend') {
        const result = await continueLocalEncounter(selected.snapshot.workflowId, selection.profileId);
        if (!current()) return;
        if (result.status === 'opened' || result.status === 'unchanged') {
          const target = captureAsyncScope();
          if (target.profileId !== selection.profileId || target.workflowId !== selected.snapshot.workflowId || target.episodeId !== selected.snapshot.episodeId) {
            notice('分析现场已变化，本次继续结果未应用到查看引用'); return;
          }
          close();
        } else notice(switchError(result));
        return;
      }
      const receipt = selected.receipt;
      if (!selected.restorable || !selected.draft || !receipt?.scope.workflow_id) { notice('草稿记录不可恢复，请重新读取核验'); return; }
      const before = captureAsyncScope();
      const result = await active.requestEncounter({ kind: 'resume_draft', workflowId: receipt.scope.workflow_id,
        profileId: selection.profileId, episodeId: receipt.scope.episode_id, draftId: receipt.draft_id,
        stateVersion: receipt.state_version, generationId: receipt.generation_id });
      if (!current()) return;
      if (result.status !== 'opened' && result.status !== 'unchanged') { notice(switchError(result)); return; }
      const scope = captureAsyncScope();
      if (scope.profileId !== selection.profileId || scope.episodeId !== receipt.scope.episode_id || scope.workflowId !== receipt.scope.workflow_id ||
          (result.status === 'opened' && scope.navigationEpoch !== before.navigationEpoch + 1)) { notice('恢复目标作用域不可核验，未应用草稿'); return; }
      const out = await restoreDraftExplicit({ commandId: genCommandId(), workflowId: receipt.scope.workflow_id,
        profileId: selection.profileId, episodeId: receipt.scope.episode_id, expectedDraftId: receipt.draft_id,
        expectedStateVersion: receipt.state_version, expectedGenerationId: receipt.generation_id });
      if (!current()) return;
      if (!isCurrentScope(scope)) { notice('原现场状态已变化，迟到恢复结果未应用；请重新核验'); return; }
      const decision = decideRestoreOutcome(out, receipt, Date.now());
      const aligned = out.schema_version === DRAFT_RESTORE_SCHEMA && out.workflow_id === receipt.scope.workflow_id &&
        out.session_state === out.receipt?.awaiting_state && out.receipt?.generation_id === receipt.generation_id &&
        out.receipt?.scope.profile_id === receipt.scope.profile_id && out.receipt?.scope.episode_id === receipt.scope.episode_id &&
        out.receipt?.scope.workflow_id === receipt.scope.workflow_id && out.draft && verifiedDraft({
          result: 'inspected', schema_version: DRAFT_INSPECT_SCHEMA, status: 'present', scope: { profile_id: selection.profileId, episode_id: receipt.scope.episode_id },
          draft: out.draft, receipt: out.receipt,
        }, selection.profileId, receipt.scope.episode_id);
      if (!decision.applied || !aligned || !out.draft) { notice(VERIFICATION_TIPS[decision.verification?.code || 'unverifiable_response']); return; }
      useWorkbenchStore.getState().applyBackendDraft(out.draft);
      const applied = useWorkbenchStore.getState();
      if (applied.profileId !== selection.profileId || applied.workflowId !== receipt.scope.workflow_id || applied.episodeId !== receipt.scope.episode_id ||
          applied.backendDraft?.draftId !== receipt.draft_id || applied.backendDraft.stateVersion !== receipt.state_version ||
          applied.backendDraft.generationId !== receipt.generation_id || applied.confirmMeta?.version !== out.session_version) {
        notice('恢复结果未可靠载入原现场，已保留查看内容，请重新核验'); return;
      }
      close();
    }),
  };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="panel"><div className="panel-head"><span className="t-label">{title}</span></div><div className="panel-body">{children}</div></section>;
}
function Field({ label, value }: { label: string; value: unknown }) {
  return <div className="kv"><span className="k">{label}</span><span className="v" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text(value)}</span></div>;
}
function Fields({ value, reviewText = false }: { value: unknown; reviewText?: boolean }) {
  const fields = object(value);
  return fields && Object.keys(fields).length ? <div className="stack">{Object.entries(fields).map(([key, val]) => <Field key={key} label={reviewText ? formatReviewText(key) : key} value={reviewText ? formatReviewText(text(val)) : val} />)}</div> : <p className="t-muted">未保存此部分内容</p>;
}
const historyLabel: Record<HistoryProfileRecord['status'], string> = { verified: '已归档 · 方剂可核验', unavailable: '已归档 · 方剂不可用', unarchived: '病程未归档', error: '历史暂不可核验' };
function recordLabel(record: ProfileRecord): string {
  if (record.kind === 'history') return `${record.chiefComplaint || record.episodeId} · ${historyLabel[record.status]}${record.entry ? ` · ${time(record.entry.recorded_at)}` : ''}`;
  return `${record.snapshot.chiefComplaint || '诉求与特征未保存'} · ${record.closed ? '已关闭 · 只读' : record.source === 'active' ? '原活动现场' : record.source === 'local' ? '本机保存' : '后端草稿'} · ${time(record.snapshot.savedAt)}`;
}

export function ProfileRecordCenter({ view }: { view: ProfileRecordViewModel }) {
  const record = view.selected;
  const saved = record?.kind === 'saved' ? record.snapshot : null;
  const input = saved?.profileInput || view.selection.profileInput;
  return <main data-testid="profile-record-center" className="profile-record-view" aria-label="档案已保存分析内容">
    <Section title={`${input.name || '姓名未采'} · ${view.selection.tab === 'history' ? '历史记录' : '已保存现场'}`}>
      <p className="t-muted">当前为历史参考。可继续未完成的分析，或发起新的分析。</p>
      <Field label="档案" value={view.selection.profileId} />
      {saved && <><Field label="性别 / 年龄" value={`${genderLabel(input.gender)} / ${input.age === '' || input.age === undefined ? '年龄未采' : `${input.age}岁`}`} />
        <Field label="诉求与特征" value={saved.chiefComplaint} /><Field label="保存时间" value={time(saved.savedAt)} />
        <Field label="原步骤" value={`第 ${saved.step} 步 · ${saved.awaitingState || saved.phase}`} />
        <Field label="病程 / 工作流" value={`${saved.episodeId || '尚未绑定病程'} / ${saved.workflowId}`} />
        <Field label="病名锚点" value={saved.anchor?.plainLabel} /></>}
      {record?.kind === 'history' && <><Field label="诉求与特征" value={record.chiefComplaint} /><Field label="病程" value={record.episodeId} />
        <p>{historyLabel[record.status]}</p>{record.truncated && <p role="status" className="t-muted">历史摘要已截断，以下不是全部历史记录</p>}
        <p className="t-muted">此摘要仅显示当时保存的部分信息。</p></>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--s-2)', marginTop: 'var(--s-3)' }}>
        {record?.kind === 'saved' && !record.closed && view.selection.tab !== 'history' && <button className="btn btn-sm btn-accent" disabled={view.busy} onClick={() => void view.continueEncounter()}>继续此分析</button>}
        <button className="btn btn-sm" disabled={view.busy} onClick={() => void view.newEncounter()}>新建分析</button>
        <button className="btn btn-sm" disabled={view.busy} onClick={view.beginFollowup}>发起复诊</button>
        <button className="btn btn-sm" onClick={view.showHistory}>查看历史</button>
        <button className="btn btn-sm" onClick={view.reload}>重新读取</button>
        <button className="btn btn-sm" onClick={view.close}>返回原现场</button>
      </div>
      {view.busy && <p role="status">正在核验并保全现场，请勿重复操作</p>}
      {view.operationNotice && <p role="alert" style={{ color: 'var(--warning)' }}>{view.operationNotice}</p>}
      {view.warnings.map(warning => <p role="alert" key={warning} style={{ color: 'var(--warning)' }}>{warning}</p>)}
      {view.loading && <p role="status">正在读取此档案保存内容…</p>}
      {!view.loading && !view.records.length && !view.warnings.length && <p>该档案没有已读取到的保存记录</p>}
    </Section>
    {view.records.length > 0 && <Section title="选择保存记录（不自动继续或复诊）"><div className="stack">
      {view.records.map(item => <button key={item.key} className="btn btn-sm" style={{ textAlign: 'left', whiteSpace: 'normal' }}
        aria-pressed={item.key === view.selectedKey} onClick={() => view.chooseRecord(item.key)}>{recordLabel(item)}</button>)}
    </div></Section>}
    {saved && <>
      <Section title="已保存画像"><Field label="慢性病" value={saved.profileInput.chronicDiseases} /><Field label="过敏" value={saved.profileInput.allergies} />
        <Field label="联系方式" value={saved.profileInput.phone} /><Field label="月经情况" value={saved.profileInput.menstrualStatus} />
        <Field label="手术史" value={saved.profileInput.surgeryHistory === 'uncollected' ? '未采' : saved.profileInput.surgeryHistory === 'none' ? '明确无手术史' : saved.profileInput.surgeryDetail || '有手术史，详情未保存'} /></Section>
      <Section title="五态事实（候选不等于事实）">
        {(['observed', 'denied', 'unknown', 'unobserved'] as const).map(status => <div key={status} data-testid={`record-facts-${status}`}>
          <h3 className="t-label">{{ observed: '已观察', denied: '明确否认', unknown: '明确未知', unobserved: '未采' }[status]}</h3>
          {Object.values(saved.confirmedFacts).filter(fact => fact.status === status).map(fact => <Field key={fact.factKey} label={fact.factKey} value={fact.factVal} />)}
          {!Object.values(saved.confirmedFacts).some(fact => fact.status === status) && <p className="t-muted">此类未保存条目</p>}
        </div>)}
        <div data-testid="record-facts-candidate"><h3 className="t-label">候选 · 待确认</h3>
          {saved.candidateFacts.map(fact => <Field key={fact.candidateId} label={`${fact.factKey} · ${fact.status === 'confirmed' ? '原记录已确认' : fact.status === 'discarded' ? '原记录已弃用' : '待确认'}`} value={fact.factVal} />)}
          {!saved.candidateFacts.length && <p className="t-muted">未保存候选条目</p>}
        </div>
      </Section>
      <Section title="已保存装配上下文"><Fields value={saved.currentClinicalContext} />
        {saved.assemblyArchetypes.map(item => <div key={item.archetypeId}><Field label="装配问题" value={item.question} /><Field label="已保存选项" value={item.options} /></div>)}
        <Field label="装配状态 / 病名关系" value={`${saved.assemblyState} / ${saved.anchorRelation || '未保存'}`} />
        <Fields value={record?.kind === 'saved' ? record.draft?.context_envelope : null} />
      </Section>
    </>}
  </main>;
}

export function ProfileRecordArtifact({ view }: { view: ProfileRecordViewModel }) {
  const record = view.selected;
  if (!record) return <aside data-testid="profile-record-artifact" className="profile-record-view"><Section title="已保存分析 / 历史方剂"><p className="t-muted">{view.loading ? '正在读取保存记录…' : '没有可显示的分析记录'}</p></Section></aside>;
  if (record.kind === 'history') {
    const entry = record.entry;
    const rx = entry?.prescription;
    const herbs: Herb[] = rx?.status === 'verified' && rx.data ? rx.data.herbs.map(herb => ({ ...herb, dose_gram: herb.dose_gram ?? undefined })) : [];
    return <aside data-testid="profile-record-artifact" className="profile-record-view" aria-label="历史归档方剂只读内容"><Section title={historyLabel[record.status]}>
      {record.warning && <p role="alert">{record.warning}</p>}
      {entry && <><Field label="归档时间" value={time(entry.recorded_at)} /><Field label="原工作流" value={entry.workflow_id} />
        <p style={{ color: entry.archived_with_risk ? 'var(--warning)' : 'var(--text-secondary)' }}>{entry.archived_with_risk ? '原记录带风险归档，风险仍需关注' : '原记录未标记带风险归档'}</p></>}
      {rx?.status === 'unavailable' && <p role="status">方剂不可用：{rx.reason === 'unproven_link' ? '归档与方剂关联无法证明' : '旧记录字段不完整'}。不能作为本次建议。</p>}
      {entry?.full_inference ? <><Field label="辨证" value={entry.full_inference.syndrome} /><Field label="已归档方名" value={entry.full_inference.prescription_name} /><HerbTable herbs={entry.full_inference.herbs ?? []} /><Fields value={{ ...entry.full_inference, suggested_doses: suggestedDoseLabel(entry.full_inference) }} /><Section title="原审核、风险与缺项"><Fields value={entry.full_review} reviewText /></Section></> : rx?.status === 'verified' && rx.data && <><Field label="已归档方名" value={rx.data.prescription_name} /><HerbTable herbs={herbs} />
        {rx.data.herbs.some(herb => herb.dose_gram === null) && <p className="t-muted">部分药味剂量未保存，不补造剂量。</p>}
        <Field label="已确认剂数" value={rx.data.confirmed_doses} /><Field label="原审核等级" value={rx.data.review_band} /></>}
      {record.truncated && <p role="status">历史摘要已截断，不能据此认定没有其他历史</p>}
      <p className="t-muted">只读历史参考，不自动恢复为待确认建议或本次事实。</p>
    </Section></aside>;
  }
  const pack = object(record.snapshot.result);
  const inference = object(pack?.inference) || object(record.draft?.inference);
  const review = object(record.snapshot.review) || object(pack?.review) || object(record.draft?.review);
  const decision = record.snapshot.decision || review?.decision;
  const decisions: Record<string, { label: string; cls: string }> = {
    pass: { label: '通过', cls: 'badge-success' }, retry: { label: '存在争议 · 重推', cls: 'badge-warning' },
    low_confidence: { label: '低置信度待裁决', cls: 'badge-warning' }, hard_stop: { label: '硬拦截', cls: 'badge-danger' },
  };
  const badge = typeof decision === 'string' ? decisions[decision] : null;
  const herbs: Herb[] = Array.isArray(inference?.herbs) ? inference.herbs.flatMap(value => {
    const herb = object(value);
    return herb ? [{ name: typeof herb.name === 'string' ? herb.name : undefined,
      herb: typeof herb.herb === 'string' ? herb.herb : undefined, role: typeof herb.role === 'string' ? herb.role : undefined,
      dose_gram: finite(herb.dose_gram) ? herb.dose_gram : undefined, dose_han: typeof herb.dose_han === 'string' ? herb.dose_han : undefined }] : [];
  }) : [];
  const consult = object(pack?.consult_context) || object(record.draft?.consult_context);
  const messages = Array.isArray(consult?.messages) ? consult.messages : [];
  return <aside data-testid="profile-record-artifact" className="profile-record-view" aria-label="已保存候选建议与审核">
    <Section title="原推演与审核（只读）"><span className={`badge ${badge?.cls || 'badge-muted'}`}>{badge?.label || '审核状态未保存'}</span>
      {record.closed && <p className="t-muted">原分析现场已关闭，仅供查阅，不能继续。</p>}
      {decision === 'hard_stop' && <p role="alert" style={{ color: 'var(--danger)' }}>原建议触发硬拦截，不能作为可执行方剂。</p>}
      <Field label="辨证" value={inference?.syndrome} /><Field label="原候选方名" value={inference?.prescription_name} />
      {herbs.length > 0 && <HerbTable herbs={herbs} />}<Field label="建议剂数（未经本次确认）" value={suggestedDoseLabel(inference)} />
      <Fields value={inference && { ...inference, suggested_doses: suggestedDoseLabel(inference) }} />
    </Section>
    <Section title="原审核、风险与缺项"><Fields value={review} reviewText /></Section>
    <Section title="已保存研析对话（不发起新对话）">
      {messages.length ? messages.map((message, index) => { const item = object(message); return item ? <div key={String(item.message_id || index)}>
        <Field label={item.role === 'operator' ? '操作者' : item.role === 'agent' ? '研析回复' : '原消息'} value={item.text} />
        {!!item.references && <Field label="原引用" value={item.references} />}
      </div> : null; }) : <p className="t-muted">没有已保存对话</p>}
    </Section>
  </aside>;
}
