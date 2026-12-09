import { operatorMessage } from '../../lib/operatorMessage';
import { UiInput, UiSelect, UiTextarea } from '../../components/ui';
import React, { useEffect, useRef, useState } from 'react';
import { X, Send, RotateCcw } from 'lucide-react';
import { instanceId, messageHash, sampleRequest, sampleResponse, resetPrincipal, getPrincipal, type FeedbackSession, type FrozenInput, type MessageResponse, type Profile } from '../../api/feedback';
import { readStoredFeedbackCreateIntent, stageStoredFeedbackCreateIntent, saveStoredFeedbackCreateResponse, applyStoredFeedbackCreate, type FeedbackCreateIntentV1, verifyFeedbackSourceRevision, runFeedbackOperation, recoverFeedbackOperation, requireFeedbackWriteCapability, type FeedbackOperationIntentV1, type FeedbackOperationTransport, archiveMessage, createLocalFeedback, getFrozen, listLocalFeedback, markUncertain, saveDraft, saveMessageResponse, migrateLegacyCreateIntent, saveSession, stageMessage, stageAnalysis, saveAnalysisOutcome, discardLocal, saveUiDraft, getFeedbackCreateIntent, saveFeedbackCreateIntent, clearFeedbackCreateIntent, type AnalysisOutcome, type UIDraft, type Delivery, type LocalFeedback } from '../../lib/feedbackLocal';
import { inspectRecoverableEncounter, openFeedbackAnalysis, useWorkbenchStore } from '../../store/useWorkbenchStore';
import { inspectDraft } from '../../api/drafts';
import { canonicalJson } from '../../api/feedback';
import { validAge } from './followupSource';
import { recoverAnalysisOutcome } from '../../lib/feedbackLocal';

interface Props { profile: Profile; sourceEpisode: string | null; onClose?: () => void; embedded?: boolean }
const editable = (s: FeedbackSession) => ['open', 'collecting', 'summary_ready'].includes(s.status);
export default function FeedbackPanel({ profile, sourceEpisode, onClose, embedded }: Props) {
  const [record, setRecord] = useState<LocalFeedback | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [choice, setChoice] = useState<'continue' | 'new_episode'>(sourceEpisode ? 'continue' : 'new_episode');
  const [selected, setSelected] = useState<Record<string, 'observed' | 'denied' | 'unknown'>>({});
  const [checkedMessages, setCheckedMessages] = useState<string[]>([]);
  const [chiefId, setChiefId] = useState('');
  const [chiefText, setChiefText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [executionState, setExecutionState] = useState('unknown');
  const [executionText, setExecutionText] = useState('');
  const [executionConfirmed, setExecutionConfirmed] = useState(false);
  const scopeIntent = useRef<Record<string, unknown>>();
  const draftTimer = useRef<ReturnType<typeof setTimeout>>();
  const current = useRef(record); current.current = record;
  const input = useRef(text); input.current = text;
  const alive = useRef(true);
  const scopeKey = `${profile.profile_id}:${sourceEpisode || ''}`;
  const renderedScope = useRef(scopeKey);
  const scopeEpoch = useRef(0);
  if (renderedScope.current !== scopeKey) { renderedScope.current = scopeKey; scopeEpoch.current += 1; }
  function scopeGuard() {
    const epoch = scopeEpoch.current;
    return () => {
      if (!alive.current || epoch !== scopeEpoch.current) throw new Error('交流归属已变化，原操作结果保留在原会话');
    };
  }
  const inputRevision = useRef(0);
  function clearDeliveredText(delivery: Delivery, revision: number) {
    if (inputRevision.current === revision && input.current === delivery.request.text) setText('');
  }
  const delay = useRef<number | null>(null);
  const freezeIntent = useRef<{ sid: string; request: unknown; response?: { frozen_input: FrozenInput }; next?: FeedbackSession }>();
  const commandIntent = useRef<Record<string, unknown>>();
  const completeIntent = useRef<Record<string, unknown>>();
  const executionIntent = useRef<Record<string, unknown>>();
  const discardIntent = useRef<Record<string, unknown>>();
  const unsavedResponse = useRef<{ delivery: Delivery; response: MessageResponse }>();
  const draftQueue = useRef<Promise<unknown>>(Promise.resolve());
  const formDraft = useRef<Partial<UIDraft>>({});
  formDraft.current = { draft_text: text, selected_candidates: selected, chief_message_id: chiefId, chief_source_snippet: chiefText, scope_choice: choice, execution_state: executionState, execution_description: executionText };
  const actionBusy = useRef(false);
  async function writeCapability() {
    const principal = await getPrincipal();
    const instance = await instanceId();
    const runtime = await sampleRequest<{ feedback_write_capability?: unknown }>('/system/feedback-write-capability', undefined, 'GET', true);
    return requireFeedbackWriteCapability(runtime.feedback_write_capability, principal.principal_id, instance);
  }
  const operationTransport: FeedbackOperationTransport = {
    capability: writeCapability,
    send: async (sid, action, request) => {
      // 仅在认证服务端公开并强制协议能力后进入。
      const principal = await getPrincipal();
      const base = (window as Window & { __customApiBase?: string }).__customApiBase || '/api/v1';
      const response = await fetch(`${base}/feedback-sessions/${encodeURIComponent(sid)}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TCM-Principal-Token': principal.token, 'X-TCM-Feedback-Protocol': '2' },
        body: JSON.stringify(request), signal: AbortSignal.timeout(30000),
      });
      const body = await response.json() as Record<string, unknown>;
      return { status: response.status, body };
    },
    read: async sid => (await sampleRequest<{ session: FeedbackSession }>(`/feedback-sessions/${encodeURIComponent(sid)}?profile_id=${encodeURIComponent(profile.profile_id)}`, undefined, 'GET', true)).session,
  };
  async function operation(action: FeedbackOperationIntentV1['action'], request: Record<string, unknown>) {
    if (!record || readOnly) throw new Error('当前会话只读');
    const assertCurrent = scopeGuard();
    try {
      const saved = await runFeedbackOperation(record, action, request, operationTransport);
      assertCurrent(); current.current = saved; setRecord(saved);
      if (action === 'complete' || action === 'discard') setReadOnly(true);
      setNotice(action === 'freeze' ? '已保存核对内容，可以开始分析。' : '已保存本次分析结果。');
    } catch (error) {
      // 重新读取持久记录，不以 React 内存中的旧对象掩盖已提交 intent。
      const saved = (await listLocalFeedback()).find(r => r.session.feedback_session_id === record.session.feedback_session_id);
      assertCurrent(); if (saved) { current.current = saved; setRecord(saved); }
      setReadOnly(true); throw error;
    }
  }
  const run = async (action: () => Promise<void>, writing = true) => {
    if (actionBusy.current) return;
    const epoch = scopeEpoch.current;
    actionBusy.current = true;
    setBusy(true); setError('');
    try {
      if (writing) {
        await writeCapability();
        // 每次显式写入均重新核验认证能力；恢复分支不会重发原命令。
      }
      await action();
    } catch (e) { if (alive.current && epoch === scopeEpoch.current) setError(e instanceof Error ? e.message : '操作未完成'); }
    finally { if (epoch === scopeEpoch.current) { actionBusy.current = false; if (alive.current) setBusy(false); } }
  };
  async function verify(r: LocalFeedback) {
    const assertCurrent = scopeGuard();
    const instance = await instanceId();
    const principal = await getPrincipal();
    assertCurrent();
    if (r.schema_version !== 'local_feedback.v2' || r.principal_id !== principal.principal_id) throw new Error('主体绑定已变化，本地内容只读，不重发');
    if (instance !== r.server_instance_id) {
      resetPrincipal(); setReadOnly(true);
      throw new Error('服务实例已变化：本地内容只读，不自动恢复或重发。');
    }
    const reply = await sampleRequest<{ session: FeedbackSession }>(`/feedback-sessions/${encodeURIComponent(r.session.feedback_session_id)}?profile_id=${encodeURIComponent(profile.profile_id)}`, undefined, 'GET', true);
    assertCurrent();
    if (reply.session.identity_fingerprint !== r.session.identity_fingerprint || reply.session.profile_id !== profile.profile_id ||
      reply.session.workflow_id !== r.session.workflow_id || reply.session.source_episode_id !== r.session.source_episode_id || reply.session.source_note_id !== r.session.source_note_id) {
      setReadOnly(true); throw new Error('身份或档案绑定不可证明，本地内容只读。');
    }
    verifyFeedbackSourceRevision(r.session, reply.session.source_revision);
    return reply.session;
  }
  async function create() {
    const assertCurrent = scopeGuard();
    const instance = await instanceId();
    const principal = await getPrincipal();
    assertCurrent();
    if (getFeedbackCreateIntent() || await readStoredFeedbackCreateIntent()) throw new Error('已有创建意图，只读保留，不重发');
    const capability = await writeCapability();
    const intent: FeedbackCreateIntentV1 = { schema_version: 'feedback_create_intent.v1', key: 'active',
      request: { command_id: crypto.randomUUID(), expected_version: 0, profile_id: profile.profile_id, source_episode_id: sourceEpisode, source_note_id: null },
      principal_id: principal.principal_id, server_instance_id: instance, created_at: Date.now(), legacy_original: null,
      phase: 'intent', response: null };
    const staged = await stageStoredFeedbackCreateIntent(intent, capability);
    const base = (window as Window & { __customApiBase?: string }).__customApiBase || '/api/v1';
    const response = await fetch(`${base}/feedback-sessions`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TCM-Principal-Token': principal.token, 'X-TCM-Feedback-Protocol': '2' },
      body: JSON.stringify(staged.request), signal: AbortSignal.timeout(30000) });
    const body = await response.json() as { session?: FeedbackSession };
    const saved = await saveStoredFeedbackCreateResponse(staged, { status: response.status, body }, capability);
    if (![200, 201].includes(response.status) || !body.session) throw new Error('创建结果未核实，只读保留');
    const remote = await operationTransport.read(body.session.feedback_session_id);
    const r = await applyStoredFeedbackCreate(saved, remote, await writeCapability());
    assertCurrent();
    setRecord(r); setText(''); setReadOnly(false); setSelected({}); setCheckedMessages([]); setChiefId(''); setChiefText(''); setConfirm(false);
    setChoice(sourceEpisode ? 'continue' : 'new_episode'); setExecutionState('unknown'); setExecutionText('');
    setExecutionConfirmed(false); freezeIntent.current = undefined; commandIntent.current = undefined; completeIntent.current = undefined; scopeIntent.current = undefined; executionIntent.current = undefined; discardIntent.current = undefined;
    setNotice('会话已暂存，尚未创建正式病程。');
  }
  useEffect(() => {
    alive.current = true;
    actionBusy.current = false;
    setRecord(null); current.current = null; setText(''); setError(''); setNotice(''); setReadOnly(false);
    setSelected({}); setCheckedMessages([]); setChiefId(''); setChiefText(''); setConfirm(false);
    setChoice(sourceEpisode ? 'continue' : 'new_episode'); setExecutionState('unknown'); setExecutionText(''); setExecutionConfirmed(false);
    scopeIntent.current = undefined; freezeIntent.current = undefined; commandIntent.current = undefined;
    executionIntent.current = undefined; completeIntent.current = undefined; discardIntent.current = undefined; unsavedResponse.current = undefined;
    const assertCurrent = scopeGuard();
    void run(async () => {
      if (getFeedbackCreateIntent()) {
        const legacy = await migrateLegacyCreateIntent(await writeCapability());
        assertCurrent();
        if (legacy === 'readonly') throw new Error('旧创建记录无法核验，保留原样只读；不会自动重发。');
      }
      const createIntent = await readStoredFeedbackCreateIntent();
      if (createIntent && createIntent.request.profile_id === profile.profile_id && createIntent.request.source_episode_id === sourceEpisode) {
        if (createIntent.phase !== 'response_saved') throw new Error('创建结果未知，只读保留原请求，不重发');
        const body = createIntent.response as { status?: number; body?: { session?: FeedbackSession } };
        if (![200, 201].includes(body?.status || 0) || !body.body?.session) throw new Error('创建首响应未受理，只读保留');
        const remote = await operationTransport.read(body.body.session.feedback_session_id);
        await applyStoredFeedbackCreate(createIntent, remote, await writeCapability());
        assertCurrent();
      }
      const locals = (await listLocalFeedback()).filter(r => r.session.profile_id === profile.profile_id && r.session.source_episode_id === sourceEpisode && r.session.status !== 'discarded')
        .sort((a, b) => b.session.updated_at - a.session.updated_at);
      assertCurrent();
      if (!locals.length) { setNotice('暂无本地会话。点击新建交流后才创建临时会话。'); return; }
      let r = locals[0]; current.current = r; setRecord(r); setText(r.draft_text ?? r.ui_draft?.draft_text ?? '');
      const draft = r.ui_draft;
      setSelected(draft?.selected_candidates || {}); setChiefId(draft?.chief_message_id || ''); setChiefText(draft?.chief_source_snippet || '');
      setChoice(draft?.scope_choice || (sourceEpisode ? 'continue' : 'new_episode'));
      setExecutionState(draft?.execution_state || 'unknown'); setExecutionText(draft?.execution_description || '');
      setConfirm(false); setExecutionConfirmed(false);
      try {
        const capability = await writeCapability();
        if (r.schema_version !== 'local_feedback.v2' || r.principal_id !== capability.principal_id) throw new Error('旧本地记录缺少主体或协议绑定，仅可只读');
        if (r.server_instance_id !== capability.server_instance_id) throw new Error('服务实例已变化：原分析记录只读保留，不恢复为当前候选或重发');
        if (r.analysis_command) {
          r = await recoverAnalysisOutcome(r, original => sampleResponse<AnalysisOutcome>('/workbench/command-status', original, 'POST', true));
          assertCurrent(); current.current = r; setRecord(r); setReadOnly(false);
          setNotice('已读取本地暂存；未自动重发任何请求。'); return;
        }
        if (r.operation_intent) {
          if (r.operation_intent.phase !== 'response_saved') throw new Error('操作结果未知：只读保留原请求，不重发');
          const recovered = await recoverFeedbackOperation(r, operationTransport);
          assertCurrent(); current.current = recovered; setRecord(recovered);
          setReadOnly(['operator_completed', 'discarded'].includes(recovered.session.status));
          setNotice('仅通过 GET 核验已保存响应，未重发写请求。'); return;
        }
        if (r.message_delivery && r.message_delivery.phase !== 'response_saved') throw new Error('消息结果未知，只读保留原请求，不重发');
        if (r.analysis_command && r.analysis_phase !== 'response_saved') throw new Error('分析结果未知，只读保留原命令，不重发');
        const remote = await verify(r);
        assertCurrent();
        if (!r.message_delivery && remote.version !== r.session.version) throw new Error('服务端版本与本地不同，请保留只读并检查其他窗口。');
        setReadOnly(false); setNotice('已读取本地暂存；未自动重发任何请求。');
      } catch (e) {
        assertCurrent();
        // 能力缺失或旧记录不可核验时不改写本地证据。
        if (alive.current) { setReadOnly(true); setError(e instanceof Error ? e.message : '会话来源不可证明'); }
      }
    }, false);
    return () => { alive.current = false; scopeEpoch.current += 1; clearTimeout(draftTimer.current); };
  }, [profile.profile_id, sourceEpisode]);
  useEffect(() => {
    void sampleRequest<{ feedback?: { autosave_debounce_ms?: number } }>('/system/clinical-runtime')
      .then(value => { const ms = value.feedback?.autosave_debounce_ms; if (typeof ms === 'number' && ms >= 0) delay.current = ms; }).catch(() => undefined);
  }, []);
  function flush(value = input.current) {
    const assertCurrent = scopeGuard();
    clearTimeout(draftTimer.current);
    const sid = current.current?.session.feedback_session_id;
    const patch = { ...formDraft.current, draft_text: value };
    const pending = draftQueue.current.then(async () => {
      assertCurrent();
      let r = current.current;
      if (!r || r.session.feedback_session_id !== sid || readOnly || r.message_delivery || r.operation_intent || !editable(r.session)) return;
      const capability = await writeCapability();
      assertCurrent();
      if (r.schema_version !== 'local_feedback.v2' || r.principal_id !== capability.principal_id) throw new Error('旧本地记录只读，不写入');
      if ((r.draft_text || '') !== value) r = await saveDraft(r.session.feedback_session_id, r.session.version, value, r.draft_text || '');
      const saved = await saveUiDraft(r.session.feedback_session_id, patch, r.ui_draft?.edit_revision || 0);
      assertCurrent();
      current.current = saved;
      if (alive.current) { setRecord(saved); setNotice('已暂存（仅浏览器本地）'); }
      return saved;
    });
    draftQueue.current = pending.catch(() => undefined);
    return pending.catch(error => {
      try { assertCurrent(); } catch { return; }
      throw error;
    });
  }
  function edit(value: string) {
    inputRevision.current += 1;
    setText(value); setNotice('未暂存'); clearTimeout(draftTimer.current);
    if (delay.current !== null) draftTimer.current = setTimeout(() => { void flush(value).catch(e => setError(`未暂存：${e.message}`)); }, delay.current);
    else setNotice('未暂存：自动暂存配置未取得，离开输入框时将显式暂存');
  }
  async function finishResponse(r: LocalFeedback, delivery: Delivery, response: MessageResponse, assertCurrent: () => void, revision: number) {
    try { assertCurrent(); unsavedResponse.current = { delivery, response }; } catch { /* 迟到响应只写原会话，不占用当前面板缓存。 */ }
    const saved = await saveMessageResponse(r.session.feedback_session_id, delivery, response);
    assertCurrent();
    unsavedResponse.current = { delivery, response };
    setRecord(saved); setNotice(`服务端已收录，本地响应已暂存：${response.result}`);
    const remote = await verify(saved);
    const archived = await archiveMessage(r.session.feedback_session_id, saved.session.version, saved.message_delivery!, remote);
    assertCurrent();
    unsavedResponse.current = undefined; setRecord(archived); clearDeliveredText(delivery, revision);
  }
  async function send() {
    const revision = inputRevision.current;
    if (!record || !text.trim() || readOnly) return;
    const assertCurrent = scopeGuard();
    clearTimeout(draftTimer.current);
    const remote = await verify(record);
    assertCurrent();
    if (remote.version !== record.session.version) throw new Error('会话版本已变化，不发送原话');
    const request = { command_id: crypto.randomUUID(), expected_version: record.session.version, message_id: crypto.randomUUID(), text };
    const delivery: Delivery = { server_instance_id: record.server_instance_id, request, request_hash: await messageHash(record.session, request), phase: 'intent', response_status: null, response_body: null };
    assertCurrent();
    const latest = current.current || record;
    const staged = await stageMessage(latest.session.feedback_session_id, latest.session.version, delivery, latest.draft_text || '');
    assertCurrent();
    setRecord(staged); setNotice('已暂存待发送');
    const principal = await getPrincipal();
    const base = (window as Window & { __customApiBase?: string }).__customApiBase || '/api/v1';
    const http = await fetch(`${base}/feedback-sessions/${encodeURIComponent(record.session.feedback_session_id)}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TCM-Principal-Token': principal.token, 'X-TCM-Feedback-Protocol': '2' },
      body: JSON.stringify(request), signal: AbortSignal.timeout(30000),
    });
    const response = await http.json() as MessageResponse;
    if (http.status !== 200) {
      await saveMessageResponse(record.session.feedback_session_id, delivery, response, http.status);
      setReadOnly(true); throw new Error('消息未受理，首响应已保存，只读且不重发');
    }
    await finishResponse(staged, delivery, response, assertCurrent, revision); setSelected({}); setConfirm(false); setChiefId(''); setChiefText(''); setExecutionConfirmed(false);
  }
  async function recover() {
    const revision = inputRevision.current;
    if (!record || !record.message_delivery || readOnly) return;
    const assertCurrent = scopeGuard();
    await verify(record);
    assertCurrent();
    const d = record.message_delivery;
    if (d.phase === 'uncertain') throw new Error('发送状态不确定，不允许恢复');
    if (d.phase === 'response_saved') {
      const remote = await verify(record);
      const archived = await archiveMessage(record.session.feedback_session_id, record.session.version, d, remote);
      assertCurrent();
      setRecord(archived); clearDeliveredText(d, revision); return;
    }
    throw new Error('消息结果未知，只读保留原请求，不重发');
  }
  async function scope() {
    const assertCurrent = scopeGuard();
    if (!record) return;
    await verify(record);
    assertCurrent();
    if (!scopeIntent.current) scopeIntent.current = {
      command_id: crypto.randomUUID(), expected_version: record.session.version, choice,
      target_episode_id: choice === 'continue' ? sourceEpisode : crypto.randomUUID(),
    };
    await operation('scope', scopeIntent.current);
    assertCurrent();
    scopeIntent.current = undefined;
    setSelected({}); setConfirm(false); setNotice('已确认分析归属；新病程仅预留编号，尚未创建。');
  }
  async function freeze() {
    const assertCurrent = scopeGuard();
    if (!record || !confirm) return;
    if (!freezeIntent.current) {
      await verify(record);
      assertCurrent();
      const candidates = record.session.candidate_changes;
      if (chiefId && chiefText) {
        const origin = record.session.messages.find(m => m.message_id === chiefId);
        if (!origin || !origin.text.includes(chiefText)) throw new Error('诉求核对片段必须是所选操作者原话的连续原文');
      }
      const request = { command_id: crypto.randomUUID(), expected_version: record.session.version,
        summary_version: record.session.summary_version, scope_choice: record.session.scope_choice,
        selected_candidates: Object.entries(selected).map(([id, status]) => {
          const c = candidates.find(item => item.candidate_id === id);
          if (!c) return null;
          return { id, status, value: status === 'unknown' ? null : c.value,
            denial_evidence: status === 'denied' ? { message_id: c.message_id, source_snippet: c.source_snippet, operator_confirmed: true } : null };
        }).filter((item): item is NonNullable<typeof item> => item !== null),
        chief_complaint_binding: chiefId ? { message_id: chiefId, source_snippet: chiefText, confirmed: true } : null,
        execution_report_confirmed: executionConfirmed,
        ...(executionConfirmed ? { execution_report_version: record.session.execution_report_version } : {}) };
      freezeIntent.current = { sid: record.session.feedback_session_id, request };
    }
    await operation('freeze', freezeIntent.current.request as Record<string, unknown>);
    assertCurrent(); freezeIntent.current = undefined;
  }
  async function analyze() {
    if (!record?.session.frozen_snapshot_id) return;
    const active = useWorkbenchStore.getState();
    const assertCurrent = scopeGuard();
    const priorEncounter = await inspectRecoverableEncounter(record.session.workflow_id);
    assertCurrent();
    if (priorEncounter.status === 'closed') throw new Error('该次分析已归档，请新起独立交流继续连续分析；历史归档不会恢复为草稿。');
    if (priorEncounter.status === 'corrupt' || priorEncounter.status === 'unavailable') throw new Error('原分析现场关闭状态不可核验，保留原记录，不恢复展示');
    const assertScope = () => {
      assertCurrent();
      const latest = useWorkbenchStore.getState();
      if (!alive.current || renderedScope.current !== scopeKey || latest.workflowId !== active.workflowId || latest.profileId !== active.profileId || latest.episodeId !== active.episodeId || latest.generationId !== active.generationId || (latest.profileId && latest.profileId !== record.session.profile_id) || (latest.phase === 'running' && latest.workflowId !== record.session.workflow_id)) throw new Error('当前分析已变化，分析响应保留在原会话；请回到原档案显式恢复展示');
    };
    assertScope();
    const capability = await writeCapability();
    assertScope();
    if (record.principal_id !== capability.principal_id || record.server_instance_id !== capability.server_instance_id) {
      setReadOnly(true); throw new Error('主体或服务实例已变化：原分析只读保留，不恢复为当前候选');
    }
    if (!record.analysis_command) await verify(record);
    const frozen = await getFrozen(record.session.frozen_snapshot_id);
    assertScope();
    if (!frozen) throw new Error('本地冻结事务缺失，禁止分析');
    if (frozen.profile_id !== record.session.profile_id || frozen.workflow_id !== record.session.workflow_id || frozen.input_snapshot_id !== record.session.frozen_snapshot_id) throw new Error('无法确认所保存资料属于当前档案，请重新打开反馈。');
    if (record.analysis_command && (record.analysis_command.profile_id !== frozen.profile_id || record.analysis_command.workflow_id !== frozen.workflow_id || record.analysis_command.episode_id !== frozen.episode_id)) throw new Error('当前反馈与保存的分析记录不一致，请重新打开。');
    if (!commandIntent.current) commandIntent.current = record.analysis_command || { command_id: crypto.randomUUID(), workflow_id: frozen.workflow_id,
      profile_id: frozen.profile_id, episode_id: frozen.episode_id, channel: 'workbench', encounter_type: 'follow_up',
      expected_state: 'DRAFT', expected_version: frozen.receipt.session_version, chief_complaint: frozen.input.chief_complaint || '',
      facts: {}, input: frozen.input, context_hint: 'reality', frozen_input_ref: {
        input_snapshot_id: frozen.input_snapshot_id, confirmation_receipt_id: frozen.receipt.receipt_id, fact_envelope_hash: frozen.fact_envelope_hash } };
    assertScope();
    if (record.analysis_command && record.analysis_phase !== 'response_saved') throw new Error('分析结果未知，只读保留原命令，不重发');
    const staged = record.analysis_command
      ? await recoverAnalysisOutcome(record, original => sampleResponse<AnalysisOutcome>('/workbench/command-status', original, 'POST', true))
      : await stageAnalysis(record, commandIntent.current);
    assertScope();
    setRecord(staged);
    type AnalysisResult = AnalysisOutcome;
    const response = staged.analysis_phase === 'response_saved'
      ? (staged.analysis_outcome as { status: number; body: AnalysisResult })
      : await sampleResponse<AnalysisResult>('/workbench/command', staged.analysis_command, 'POST', true);
    const result = response?.body;
    const savedOutcome = staged.analysis_phase !== 'response_saved' ? await saveAnalysisOutcome(staged, result, response.status) : staged;
    assertScope();
    setRecord(savedOutcome);
    if (!result || typeof result.result !== 'string' || result.command_id !== staged.analysis_command?.command_id || result.workflow_id !== frozen.workflow_id) throw new Error('本地分析响应身份不完整或不匹配，不能恢复展示');
    if (!['accepted', 'idempotent_replay'].includes(result.result)) { setReadOnly(true); throw new Error(result.message || '分析未受理，保留原命令与响应；可新起独立交流，不重发失败命令'); }
    const durable = (await listLocalFeedback()).find(row => row.session.feedback_session_id === savedOutcome.session.feedback_session_id);
    if (!durable || canonicalJson({ ...durable, analysis_outcome: null }) !== canonicalJson({ ...savedOutcome, analysis_outcome: null })) throw new Error('完整持久分析记录已变化，保留原现场，不恢复展示');
    const originalGeneration = (durable.analysis_outcome as { body?: AnalysisOutcome })?.body?.data?.generation_id;
    const draftInspection = result.data?.generation_id !== originalGeneration ? await inspectDraft(frozen.profile_id, frozen.episode_id) : undefined;
    assertScope();
    const navigation = await openFeedbackAnalysis({ record: durable, response, draftInspection, capability }, {
      name: profile.name, gender: profile.gender,
      age: frozen.input.age === undefined
        ? (active.profileId === frozen.profile_id ? validAge(active.profileInput.age) : '')
        : validAge(frozen.input.age),
    });
    if (!['opened', 'unchanged'].includes(navigation.status)) throw new Error('当前现场或完整分析证明不可安全核验，结果已保留；请处理原记录与现场保存问题后再显式恢复展示');
    setReadOnly(true); setNotice('服务端已受理分析，请在右侧查看随证化裁建议；此会话只读。');
    if (!embedded && onClose) onClose();
  }
  async function discard() {
    const assertCurrent = scopeGuard();
    if (!record || !window.confirm('仅丢弃当前临时反馈会话及其本地原话；不删除健康档案、病程或已完成反馈。是否确认？')) return;
    if (!discardIntent.current) discardIntent.current = {
      command_id: crypto.randomUUID(), expected_version: record.session.version, confirmation: 'DISCARD-LOCAL-FEEDBACK',
    };
    await operation('discard', discardIntent.current);
    assertCurrent(); discardIntent.current = undefined; setText('');
  }
  async function recordExecution() {
    const assertCurrent = scopeGuard();
    if (!record || !chiefId || !executionText.trim()) throw new Error('请先选择来源操作者消息并填写实际执行描述');
    if (!executionIntent.current) executionIntent.current = {
      command_id: crypto.randomUUID(), expected_version: record.session.version, summary_version: record.session.summary_version,
      message_id: chiefId, report: { state: executionState, actual_description: executionText,
        reported_at: Date.now(), started_at: null, stopped_at: null },
    };
    await operation('execution-report', executionIntent.current);
    assertCurrent();
    executionIntent.current = undefined; setExecutionConfirmed(false); setConfirm(false);
    setNotice('实际执行报告已记录，尚未核对纳入分析。');
  }
  async function complete() {
    const assertCurrent = scopeGuard();
    if (!record || !checkedMessages.length || !confirm) return;
    if (!completeIntent.current) completeIntent.current = { command_id: crypto.randomUUID(), expected_version: record.session.version,
      confirmed_message_ids: checkedMessages, confirmation: 'SAVE-FEEDBACK-NOTE' };
    await operation('complete', completeIntent.current);
    assertCurrent(); completeIntent.current = undefined;
  }
  const s = record?.session;
  const locked = busy || readOnly || !s || !editable(s) || Boolean(record?.message_delivery) || Boolean(freezeIntent.current);
  return <section onBlur={() => { void flush().catch(e => setError(`未暂存：${e.message}`)); }} className={embedded ? "sample-panel embedded" : "sample-panel"} role={embedded ? "region" : "dialog"} aria-modal={embedded ? undefined : "true"} aria-label="反馈近况与连续分析">
    <header className="sample-row">
      <h2>{profile.name} · 连续分析近况交流</h2>
      {onClose && (
        <button className="btn btn-sm" aria-label="关闭反馈" disabled={busy} onClick={() => { const assertCurrent = scopeGuard(); void run(async () => { await flush(); assertCurrent(); onClose(); }); }}>
          <X size={16} />
        </button>
      )}
    </header>
    <p>原话先暂存本机。候选不是事实；保存反馈不代表采纳、执行或生成新建议。</p>
    {error && <p role="alert" className="sample-error">{operatorMessage(error)}</p>}{notice && <p role="status">{notice}</p>}
    {record?.analysis_phase && <p>分析进度：{record.analysis_phase === 'response_saved' ? '已保存结果' : '正在确认结果'}。状态不确定时不会新建命令或自动重算。</p>}
    {(!record || readOnly || record.analysis_phase === 'response_saved') && <button className="btn" disabled={busy} onClick={() => void run(create)}>{record ? '新建独立反馈' : '新建反馈'}</button>}
    {s && <>
      <div className="sample-messages">{s.messages.map(m => <article key={m.message_id}>
        <label><UiInput type="checkbox" disabled={locked} checked={checkedMessages.includes(m.message_id)} onChange={e => setCheckedMessages(e.target.checked ? [...checkedMessages, m.message_id] : checkedMessages.filter(id => id !== m.message_id))} />{m.role === 'operator' ? '操作者原话' : '交流参考'}</label><p>{m.text}</p>
      </article>)}</div>
      {record?.message_delivery && <aside><p>待处理原话：{record.message_delivery.request.text}</p><p>{record.message_delivery.phase === 'response_saved' ? '回复已保存' : '正在确认发送结果'}</p><button className="btn" disabled={busy || readOnly || record.message_delivery.phase === 'uncertain'} onClick={() => void run(recover)}><RotateCcw size={14} />查看发送结果</button></aside>}
      <label>记录本次近况<UiTextarea value={text} disabled={locked} onChange={e => edit(e.target.value)} onBlur={() => void flush().catch(e => setError(`未暂存：${e.message}`))} /></label>
      <button className="btn" disabled={locked || !text.trim()} onClick={() => void run(send)}><Send size={14} />暂存并发送原话</button>
      {s.summary && <aside><strong>待核对摘要</strong><p>{s.summary.text}</p></aside>}
      {s.candidate_changes.map(c => <label key={c.candidate_id}>{c.fact_key} · {JSON.stringify(c.value)}（来源：{c.source_snippet}）
        <UiSelect value={selected[c.candidate_id] || ''} disabled={locked} onChange={e => { setConfirm(false); setSelected(prev => { const next = { ...prev }; if (e.target.value) next[c.candidate_id] = e.target.value as 'observed'; else delete next[c.candidate_id]; return next; }); }}>
          <option value="">未选，不等于正常</option><option value="observed">核对为存在</option><option value="denied">原话明确否定，确认否定依据</option><option value="unknown">无法判断</option>
        </UiSelect></label>)}
      <fieldset disabled={locked}><legend>关联分析记录</legend><UiSelect value={choice} onChange={e => setChoice(e.target.value as typeof choice)}><option value="new_episode">在此档案新建分析</option>{sourceEpisode && <option value="continue">继续所选分析</option>}</UiSelect><button className="btn" onClick={() => void run(scope)}>确认关联</button></fieldset>
      <label>从本次原话选择诉求<UiSelect value={chiefId} disabled={locked} onChange={e => { setChiefId(e.target.value); setChiefText(s.messages.find(m => m.message_id === e.target.value)?.text || ''); }}><option value="">请选择</option>{s.messages.filter(m => m.role === 'operator').map(m => <option key={m.message_id} value={m.message_id}>{m.text}</option>)}</UiSelect></label>
      <label>核对连续原文片段<UiInput value={chiefText} disabled={locked} onChange={e => { setChiefText(e.target.value); setConfirm(false); }} /></label>
      {chiefId && chiefText && !s.messages.find(m => m.message_id === chiefId)?.text.includes(chiefText) && <p className="sample-error" role="alert">提示：核对片段必须属于所选操作者原话的连续原文</p>}
      <fieldset disabled={locked}><legend>实际执行</legend><UiSelect aria-label="实际执行状态" value={executionState} onChange={e => setExecutionState(e.target.value)}><option value="unknown">未知</option><option value="not_executed">未执行</option><option value="partially_executed">部分执行</option><option value="executed">已执行</option><option value="changed">自行变更</option></UiSelect><UiInput aria-label="实际执行描述" value={executionText} onChange={e => setExecutionText(e.target.value)} /><button className="btn" onClick={() => void run(recordExecution)}>保存实际执行</button>{s.execution_report_version && <label><UiInput type="checkbox" checked={executionConfirmed} onChange={e => { setExecutionConfirmed(e.target.checked); setConfirm(false); }} />已核对实际执行情况</label>}</fieldset>
      <label><UiInput type="checkbox" checked={confirm} disabled={busy || readOnly} onChange={e => setConfirm(e.target.checked)} />已逐项核对选中信息；独立保存仅保存所选交流，不确认医学事实或服药。</label>
      <div className="sample-row"><button className="btn" disabled={busy || readOnly || !editable(s) || !confirm || !s.scope_choice || Boolean(record?.message_delivery)} onClick={() => void run(freeze)}>核对并保存分析资料</button><button className="btn" disabled={busy || readOnly || s.status !== 'frozen' || record?.analysis_phase === 'uncertain'} onClick={() => void run(analyze)}>{record?.analysis_phase === 'response_saved' ? '恢复已记录分析展示' : '开始分析'}</button><button className="btn" disabled={locked || !checkedMessages.length || !confirm} onClick={() => void run(complete)}>仅保存本次勾选反馈</button><button className="btn" disabled={locked} onClick={() => void run(discard)}>丢弃当前临时会话</button></div>
    </>}
  </section>;
}
