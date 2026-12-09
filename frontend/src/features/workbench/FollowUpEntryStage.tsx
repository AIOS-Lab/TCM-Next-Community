import { UiInput, UiTextarea, UiSelect, UiDateInput, UiSectionCard } from '../../components/ui';
import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Loader2, Pill, ShieldAlert } from 'lucide-react';
import {
  createFollowUpSession, feedbackAction, getFollowUpReference, savePriorExecution,
  SampleApiError, FollowUpReference, FeedbackSession, OperatorTimeEvent,
} from '../../api/feedback';
import { captureAsyncScope, isCurrentNavScope, useWorkbenchStore } from '../../store/useWorkbenchStore';
import PageFrame from './PageFrame';

type Props = {
  profileId: string;
  sourceEpisodeId: string;
  sourceWorkflowId: string;
};

const HERB_LABEL = (herb: { name?: string; dose_gram?: number | string | null }) =>
  `${herb.name || '未记录'}${herb.dose_gram ? ` ${herb.dose_gram}` : ''}`;

function localInputToEpoch(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.round(parsed.getTime() / 1000);
}

function timezoneOffset(epochSeconds: number) {
  return -new Date(epochSeconds * 1000).getTimezoneOffset();
}

const TIME_UNKNOWN = { precision: 'unknown' as const };

function executionTime(value: string) {
  if (!value.trim()) return TIME_UNKNOWN;
  const epoch = localInputToEpoch(value);
  if (epoch === null) return TIME_UNKNOWN;
  return { occurred_at: epoch, timezone_offset_minutes: timezoneOffset(epoch), precision: 'second' as const };
}

function epochToLocalInput(epoch: number | null | undefined) {
  if (typeof epoch !== 'number' || !Number.isFinite(epoch)) return '';
  const date = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 预填开始时间时向上取整到分钟。
 * 建议生成时间可能带秒（如 23:33:51），而 datetime-local 默认只到分钟；
 * 直接截断会把「按建议开始」写成早于建议生成的时刻，触发假的时间矛盾提示。
 */
function epochToLocalInputCeilMinute(epoch: number | null | undefined) {
  if (typeof epoch !== 'number' || !Number.isFinite(epoch)) return '';
  const ceiled = epoch % 60 === 0 ? epoch : epoch + (60 - (epoch % 60));
  if (ceiled > Math.floor(Date.now() / 1000)) return '';
  return epochToLocalInput(ceiled);
}

function displayTime(epoch: number | null | undefined) {
  const value = epochToLocalInput(epoch);
  return value ? value.replace('T', ' ') : '';
}

function courseEndText(generatedAt: number | null | undefined, days: number | null | undefined) {
  if (!generatedAt || !days || days <= 0) return '';
  const end = generatedAt + days * 86400;
  // 疗程尚未结束时不得把未来时刻预填为「已停服」：那是尚未发生的事实，
  // 服务端会按 time_fact_conflict 拒绝，且会误导操作者。
  if (end > Math.floor(Date.now() / 1000)) return '';
  return epochToLocalInput(end);
}

function defaultExecutionText(doses: string, frequency: string, stillTaking: boolean) {
  const parts = [stillTaking ? '按建议服用' : '按建议完成'];
  parts.push(doses || '建议用量');
  if (frequency) parts.push(`，${frequency}`);
  parts.push(stillTaking ? '，目前仍在服用。' : '，服用方式与建议一致。');
  return parts.join('');
}

export default function FollowUpEntryStage({ profileId, sourceEpisodeId, sourceWorkflowId }: Props) {
  const enterFollowUpSession = useWorkbenchStore((s) => s.enterFollowUpSession);
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  const entryDraftKey = `tcm-followup-entry-draft.${encodeURIComponent(profileId)}.${encodeURIComponent(sourceEpisodeId)}.${encodeURIComponent(sourceWorkflowId)}`;
  const initialDraft = useRef<Record<string, string> | null>(null);
  if (initialDraft.current === null) {
    try {
      const raw = sessionStorage.getItem(entryDraftKey);
      initialDraft.current = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      initialDraft.current = {};
    }
  }
  const d = initialDraft.current;
  const submittedDraftRef = useRef(false);
  const [reference, setReference] = useState<FollowUpReference | null>(null);
  const [referenceHash, setReferenceHash] = useState('');
  const existingSessionId = useWorkbenchStore((s) => s.encounterContext.kind === 'follow_up' ? s.encounterContext.feedbackSessionId : null);
  const [session, setSession] = useState<FeedbackSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [referenceFailed, setReferenceFailed] = useState(false);
  const [referenceAttempt, setReferenceAttempt] = useState(0);
  const intervalTouched = useRef(Boolean(d.interval));
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const [medicationKind, setMedicationKind] = useState<'main_formula' | 'cpm' | 'both' | 'other' | 'none' | 'unknown' | ''>((d.medicationKind as never) || '');
  const [actualProduct, setActualProduct] = useState(d.actualProduct || '');
  const [adherence, setAdherence] = useState<'as_prescribed' | 'partial' | 'unused' | 'unknown' | ''>((d.adherence as never) || '');
  const [startedAt, setStartedAt] = useState(d.startedAt || '');
  const [stoppedAt, setStoppedAt] = useState(d.stoppedAt || '');
  const [dosesTaken, setDosesTaken] = useState(d.dosesTaken || '');
  const [frequency, setFrequency] = useState(d.frequency || '');
  const [consistency, setConsistency] = useState<'consistent' | 'deviated' | 'unknown' | ''>((d.consistency as never) || '');
  const [deviation, setDeviation] = useState(d.deviation || '');
  const [operatorText, setOperatorText] = useState(d.operatorText || '');
  const [changes, setChanges] = useState<'none' | 'changed' | 'unknown'>((d.changes as never) || 'unknown');
  const [periodChange, setPeriodChange] = useState<'marked_improvement' | 'slight_improvement' | 'unchanged' | 'worse' | 'new_discomfort' | 'unknown'>((d.periodChange as never) || 'unknown');
  const [interval, setInterval] = useState(d.interval || '');
  const [warning, setWarning] = useState('');

  useEffect(() => {
    if (submittedDraftRef.current || existingSessionId) return;
    try {
      sessionStorage.setItem(entryDraftKey, JSON.stringify({
        medicationKind, actualProduct, adherence, startedAt, stoppedAt, dosesTaken,
        frequency, consistency, deviation, operatorText, changes, periodChange, interval,
      }));
    } catch {}
  }, [entryDraftKey, existingSessionId, medicationKind, actualProduct, adherence, startedAt, stoppedAt, dosesTaken, frequency, consistency, deviation, operatorText, changes, periodChange, interval]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setReferenceFailed(false);
    setError('');
    void getFollowUpReference(profileId, sourceEpisodeId, sourceWorkflowId)
      .then((res) => {
        if (!alive) return;
        setReference(res.reference);
        setReferenceHash(res.reference_hash);
        if (res.reference.status !== 'verified') return;
        const key = `tcm-followup-session.${encodeURIComponent(profileId)}.${encodeURIComponent(sourceEpisodeId)}.${encodeURIComponent(sourceWorkflowId)}`;
        const generated = res.reference.recommendation_generated_at;
        if (!existingSessionId && !sessionStorage.getItem(key) && !intervalTouched.current && typeof generated === 'number' && Number.isFinite(generated) && generated <= Date.now() / 1000) {
          const hours = Math.floor((Date.now() / 1000 - generated) / 3600);
          setInterval((current) => current || (hours < 1 ? '当天' : hours < 24 ? `约 ${hours} 小时` : `距上次建议约 ${Math.floor(hours / 24)} 天`));
        }

      })
      .catch(() => { if (alive) setReferenceFailed(true); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [profileId, sourceEpisodeId, sourceWorkflowId, existingSessionId, referenceAttempt]);

  useEffect(() => {
    const retry = () => setReferenceAttempt((attempt) => attempt + 1);
    window.addEventListener('tcm:followup-retry-reference', retry);
    return () => window.removeEventListener('tcm:followup-retry-reference', retry);
  }, []);

  const updateExecutionChoice = (kind: typeof medicationKind, adherenceChoice: typeof adherence) => {
    if (kind === 'none' || adherenceChoice === 'unused') {
      setStartedAt(''); setStoppedAt('');
    } else if (['main_formula', 'cpm', 'both'].includes(kind) && ['as_prescribed', 'partial'].includes(adherenceChoice) && !startedAt) {
      setStartedAt(epochToLocalInputCeilMinute(reference?.recommendation_generated_at));
      setStoppedAt((current) => current || courseEndText(reference?.recommendation_generated_at, reference?.suggested_course_days));
    }
  };

  useEffect(() => {
    if (!existingSessionId) return;
    let alive = true;
    void feedbackAction<{ session: FeedbackSession }>(existingSessionId, 'hydrate', { command_id: crypto.randomUUID(), expected_version: 0 }).then(({ session: loaded }) => {
      if (!alive) return;
      setSession(loaded);
      const report = loaded.execution_report as Record<string, any> | null;
      if (!report) return;
      const meds = Array.isArray(report.actual_medications) ? report.actual_medications : [];
      const firstMed = meds.find((item: { name?: string; doses_taken?: number | string | null; frequency?: string | null }) =>
        item?.doses_taken != null || item?.frequency || item?.name) || meds[0];
      setMedicationKind(report.medication_kind || ''); setAdherence(report.adherence || '');
      setConsistency(report.timing_consistency || report.administration_consistency || '');
      setActualProduct(report.actual_product_name || meds.find((item: { name?: string }) => item.name)?.name || '');
      const restoredDoses = firstMed?.doses_taken ?? report.doses_taken;
      setDosesTaken(restoredDoses == null ? '' : String(restoredDoses));
      setFrequency(firstMed?.frequency || report.frequency || '');
      setOperatorText(report.regimen_note || report.actual_description || '');
      setChanges(report.medication_changes?.status || 'unknown'); setDeviation(report.medication_changes?.detail || '');
      setPeriodChange(report.period_change || 'unknown'); setInterval(report.interval_text || '');
      setStartedAt(epochToLocalInput(typeof report.started_at === 'number' ? report.started_at / 1000 : null));
      setStoppedAt(epochToLocalInput(typeof report.stopped_at === 'number' ? report.stopped_at / 1000 : null));
      setWarning(report.coherence_warning || '');
    }).catch(() => { if (alive) setError('实际执行记录暂时无法读取，请重试。'); });
    return () => { alive = false; };
  }, [existingSessionId]);

  useEffect(() => {
    const key = `tcm-followup-session.${encodeURIComponent(profileId)}.${encodeURIComponent(sourceEpisodeId)}.${encodeURIComponent(sourceWorkflowId)}`;
    const sid = existingSessionId || sessionStorage.getItem(key);
    if (!sid) return;
    try {
      const pending = JSON.parse(sessionStorage.getItem(`tcm-followup-execution.${sid}`) || 'null');
      if (!pending?.execution) return;
      const execution = pending.execution;
      setMedicationKind(execution.medication_kind); setAdherence(execution.adherence); setConsistency(execution.timing_consistency);
      setActualProduct(execution.actual_medications?.find((item: { name?: string }) => item.name)?.name || '');
      setDosesTaken(execution.actual_medications?.[0]?.doses_taken == null ? '' : String(execution.actual_medications[0].doses_taken));
      setFrequency(execution.actual_medications?.[0]?.frequency || ''); setOperatorText(execution.regimen_note || '');
      setChanges(execution.medication_changes?.status || 'unknown'); setDeviation(execution.medication_changes?.detail || '');
      setPeriodChange(execution.period_change || 'unknown'); setInterval(execution.interval_text || '');
      for (const event of execution.time_events || []) {
        if (event.kind === 'execution_started') setStartedAt(event.source_text || '');
        if (event.kind === 'execution_stopped') setStoppedAt(event.source_text || '');
      }
    } catch { setError('上次提交记录无法读取，请返回当前分析后重新核对。'); }
  }, [existingSessionId, profileId, sourceEpisodeId, sourceWorkflowId]);

  const ensureSession = async () => {
    const sessionKey = `tcm-followup-session.${encodeURIComponent(profileId)}.${encodeURIComponent(sourceEpisodeId)}.${encodeURIComponent(sourceWorkflowId)}`;
    const sid = session?.feedback_session_id || existingSessionId || sessionStorage.getItem(sessionKey);
    if (sid) {
      const hydrated = await feedbackAction<{ session: FeedbackSession }>(sid, 'hydrate', {
        command_id: crypto.randomUUID(), expected_version: 0,
      });
      setSession(hydrated.session);
      return hydrated.session;
    }
    const store = useWorkbenchStore.getState();
    const created = await createFollowUpSession(profileId, sourceEpisodeId, store.getStableFollowUpCommandId('create'));
    sessionStorage.setItem(sessionKey, created.session.feedback_session_id);
    store.clearStableFollowUpCommandId('create');
    setSession(created.session);
    return created.session;
  };

  const enterFollowUp = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError('');
    const navScope = captureAsyncScope();
    let activePayloadKey = '';
    try {
      if (!reference || reference.status !== 'verified' || !referenceHash) {
        throw new Error('前次分析尚未形成可核验基准，不能进入复诊。');
      }
      const text = operatorText.trim();
      if (!medicationKind || !adherence || !consistency) throw new Error('请选择实际使用、执行情况和服用方式；不确定时可选择无法判断。');
      if (adherence === 'unused' && medicationKind !== 'none') {
        throw new Error('选择“未使用”时，“实际使用”请对应选择“未使用”；若已使用药物，请调整执行情况。');
      }
      if (medicationKind === 'other' && !actualProduct.trim()) {
        throw new Error('选择“其他药物”时必须填写实际使用的药物名称。');
      }
      if ((medicationKind === 'cpm' || medicationKind === 'both') && !actualProduct.trim()) {
        throw new Error('选择中成药时必须填写实际使用的产品名称。');
      }
      let current = await ensureSession();
      if (!isCurrentNavScope(navScope)) return;
      const pendingKey = (step: string) => `tcm-followup-pending.${current.feedback_session_id}.${step}`;
      if (!current.scope_choice || sessionStorage.getItem(pendingKey('scope'))) {
        const key = pendingKey('scope');
        const request = JSON.parse(sessionStorage.getItem(key) || JSON.stringify({
          command_id: useWorkbenchStore.getState().getStableFollowUpCommandId('scope'), expected_version: current.version,
          choice: 'continue', target_episode_id: sourceEpisodeId,
        }));
        sessionStorage.setItem(key, JSON.stringify(request));
        const scoped = await feedbackAction<{ session: FeedbackSession }>(current.feedback_session_id, 'scope', request);
        sessionStorage.removeItem(key);
        useWorkbenchStore.getState().clearStableFollowUpCommandId('scope');
        current = scoped.session;
        if (!isCurrentNavScope(navScope)) return;
        setSession(current);
      }
      if (!current.baseline_confirmation || sessionStorage.getItem(pendingKey('baseline'))) {
        const key = pendingKey('baseline');
        const request = JSON.parse(sessionStorage.getItem(key) || JSON.stringify({
          command_id: useWorkbenchStore.getState().getStableFollowUpCommandId('baseline'), expected_version: current.version,
          workflow_id: sourceWorkflowId, reference_hash: referenceHash,
          confirmation: 'CONFIRM-FOLLOW-UP-BASELINE',
        }));
        sessionStorage.setItem(key, JSON.stringify(request));
        const confirmed = await feedbackAction<{ session: FeedbackSession }>(current.feedback_session_id, 'baseline', request);
        sessionStorage.removeItem(key);
        useWorkbenchStore.getState().clearStableFollowUpCommandId('baseline');
        current = confirmed.session;
        if (!isCurrentNavScope(navScope)) return;
        setSession(current);
      }
      const store = useWorkbenchStore.getState();
      const kind = medicationKind;
      const medicationItems = kind === 'both' ? ['main_formula', 'cpm'] as const :
        kind === 'main_formula' || kind === 'cpm' || kind === 'other' ? [kind] : [];
      const events: OperatorTimeEvent[] = [];
      for (const [kind, raw] of [['execution_started', startedAt], ['execution_stopped', stoppedAt]] as const) {
        if (!raw.trim()) continue;
        const epoch = localInputToEpoch(raw);
        if (epoch === null) throw new Error('请检查填写的时间。');
        events.push({ event_id: crypto.randomUUID(), kind, occurred_at: epoch, local_date: null,
          timezone_offset_minutes: timezoneOffset(epoch), precision: 'second', source_text: raw,
          source_message_id: null, origin: 'prior_execution', normalization: 'operator_exact', confirmed_at: Math.floor(Date.now() / 1000), confirmed_by: 'operator' } as unknown as OperatorTimeEvent);
      }
      const startedEvt = events.find((e) => e.kind === 'execution_started');
      const stoppedEvt = events.find((e) => e.kind === 'execution_stopped');
      if (startedEvt?.occurred_at != null && stoppedEvt?.occurred_at != null && startedEvt.occurred_at > stoppedEvt.occurred_at) {
        throw new Error('开始时间不得晚于结束时间。');
      }
      const payloadKey = `tcm-followup-execution.${current.feedback_session_id}`;
      activePayloadKey = payloadKey;
      const pendingPayload = sessionStorage.getItem(payloadKey);
          const timeNotes = events.map((e) => `${e.kind === 'execution_started' ? '开始时间' : '结束时间'}：${e.source_text}`);
          const regimenParts = [text, dosesTaken.trim() && !/^\d+(\.\d+)?$/.test(dosesTaken.trim()) ? `实际用量：${dosesTaken.trim()}` : '', ...timeNotes].filter(Boolean);
          const payload = {
            command_id: store.getStableFollowUpCommandId('prior_execution'), expected_version: current.version,
            reference_hash: referenceHash, source_revision: current.source_revision ?? null,
            execution: {
              adherence, medication_kind: kind,
              actual_medications: medicationItems.map((item) => ({
                name: item === 'main_formula' ? null : actualProduct.trim() || null,
                kind: item, doses_taken: /^\d+(\.\d+)?$/.test(dosesTaken.trim()) ? Number(dosesTaken) : null,
                frequency: frequency.trim() || null, administration_consistency: consistency,
              })),
              regimen_note: regimenParts.join('；') || null, medication_changes: { status: changes, detail: deviation.trim() || null },
              timing_consistency: consistency, period_change: periodChange, period_change_detail: null,
              interval_text: interval.trim() || null, time_events: events,
            },
          };
      const original = pendingPayload ? JSON.parse(pendingPayload) : null;
      const comparable = (value: typeof payload) => JSON.stringify({ ...value.execution, time_events: value.execution.time_events.map(({ event_id, confirmed_at, ...event }) => event) });
      if (original && comparable(original) !== comparable(payload)) throw new Error('上次提交结果尚待确认，请恢复上次填写内容后重试，避免覆盖实际执行记录。');
      if (!pendingPayload) sessionStorage.setItem(payloadKey, JSON.stringify(payload));
      const saved = await savePriorExecution(current.feedback_session_id, original || payload);
      sessionStorage.removeItem(payloadKey);
      sessionStorage.removeItem(entryDraftKey);
      submittedDraftRef.current = true;
      sessionStorage.removeItem(`tcm-followup-session.${encodeURIComponent(profileId)}.${encodeURIComponent(sourceEpisodeId)}.${encodeURIComponent(sourceWorkflowId)}`);
      store.clearStableFollowUpCommandId('prior_execution');
      if (!isCurrentNavScope(navScope)) return;
      setWarning(saved.coherence_warning || '');
      setSession(saved.session);
      // 时间矛盾等一致性提示随执行报告进入第四步核对摘要，不在此处吞掉。
      if (existingSessionId) {
        if (typeof saved.session.round_index === 'number') {
          useWorkbenchStore.setState({ roundIndex: saved.session.round_index });
        }
        useWorkbenchStore.getState().setEncounterStage('collect');
        useWorkbenchStore.getState().setStep(4);
      } else {
        enterFollowUpSession({
          profileId, sourceEpisodeId, sourceWorkflowId,
          feedbackSessionId: saved.session.feedback_session_id,
          roundIndex: saved.session.round_index ?? null,
          profileInput,
        });
      }
    } catch (err) {
      if (activePayloadKey && err instanceof SampleApiError && (err.status === 400 || err.status === 422)) {
        sessionStorage.removeItem(activePayloadKey);
        useWorkbenchStore.getState().clearStableFollowUpCommandId('prior_execution');
      }
      if (!isCurrentNavScope(navScope)) return;
      const message = err instanceof Error ? err.message : '复诊入口未完成';
      const code = typeof err === 'object' && err && 'code' in err ? String(err.code) : '';
      setError(/execution_edit_busy|confirmation_in_progress/.test(`${code} ${message}`) ? '当前正在处理确认，请稍后再调整实际执行。' : /ENCOUNTER_ALREADY_SEALED/.test(`${code} ${message}`) ? '本次分析已归档，实际执行无法再调整。' : message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const data = reference;
  const herbs = data?.herbs || [];
  const cpm = data?.cpm_recommendations || [];
  const verified = data?.status === 'verified';
  const unavailableText = data?.status === 'unarchived'
    ? '复诊需确认首次分析结果'
    : data?.status === 'no_source'
      ? '该健康档案还没有可复诊的分析记录'
      : '前次分析尚未形成可核验的归档记录，不能进入复诊';

  return (
    <PageFrame
      testId="followup-entry-page"
      eyebrow="复诊"
      title="前次核对"
      description="先核对上次 AI 建议与实际执行；确认后才进入本次采集。"
      status={
        <span className={`badge ${verified ? 'badge-accent' : 'badge-muted'}`}>
          {loading ? '正在读取上次分析' : verified ? '可以开始本次复诊' : '暂不可开始复诊'}
        </span>
      }
      busy={loading || busy}
      actions={verified ? (
        <div className="page-actions-row">
          <span className="page-actions-hint">确认后进入本次采集，不会自动代替你填写近况</span>
          <button className="btn btn-primary btn-page-primary" data-testid="followup-enter-btn" disabled={busy} onClick={() => void enterFollowUp()}>
            {busy ? '正在进入复诊…' : '开始本次复诊'} <ChevronRight size={15} />
          </button>
        </div>
      ) : null}
    >
      {error && <div className="page-error-summary" role="alert">{error}</div>}
      {warning && <div role="status">{warning}</div>}

      {loading ? (
        <div className="page-loading"><Loader2 size={14} className="spin" /> 正在读取上次分析…</div>
      ) : referenceFailed ? (
        <div className="alert alert-warning" data-testid="followup-entry-read-failed">
          <ShieldAlert className="ic a-icon" />
          <div>
            <div className="a-title">上次分析读取失败</div>
            <div className="a-body">暂时无法读取前次归档基准；这不代表该档案尚未归档。当前页面输入未改变。请重试读取。</div>
            <button type="button" className="btn" data-testid="followup-retry-btn" onClick={() => setReferenceAttempt((attempt) => attempt + 1)}>重试读取</button>
          </div>
        </div>
      ) : !verified ? (
        <div className="alert alert-warning" data-testid="followup-entry-unavailable">
          <ShieldAlert className="ic a-icon" />
          <div>
            <div className="a-title">{unavailableText}</div>
            <div className="a-body">确认并归档首次分析后，才能以它为基准发起复诊。未开始新的复诊，也没有生成虚假基准。</div>
          </div>
        </div>
      ) : (
        <>
          <UiSectionCard className="section-card" aria-labelledby="followup-prior-title">
            <div className="section-card-head">
              <div className="section-card-title" id="followup-prior-title">
                <Pill size={16} color="var(--accent)" /> 上次 AI 用药建议
              </div>
              <span className="section-card-meta">
                {displayTime(data?.recommendation_generated_at) ? `原建议生成：${displayTime(data?.recommendation_generated_at)}` : '原分析生成时间未知'}
                {data?.suggested_course_days ? ` · 建议疗程：${data.suggested_course_days} 天` : ' · 建议疗程：未明确'}
              </span>
            </div>
            <div className="section-card-body section-grid">
              <div><span className="field-key">辨证方向：</span>{data?.syndrome || '未形成结构化记录'}</div>
              {data?.recommendation_form !== 'cpm' && (
                <>
                  <div><span className="field-key">参考方剂：</span><strong>{data?.prescription_name || '未形成结构化记录'}</strong></div>
                  <div><span className="field-key">药味与剂量：</span>{herbs.length ? herbs.map(HERB_LABEL).join('、') : '未形成结构化记录'}</div>
                  <div><span className="field-key">确认剂数：</span>{data?.confirmed_doses ?? '未明确'}</div>
                  {typeof data?.prescription?.decoction_instructions === 'string' && (
                    <div><span className="field-key">煎服说明：</span>{data.prescription.decoction_instructions}</div>
                  )}
                </>
              )}
            </div>
            <div className="section-card-subsection">
              <div className="t-label">中成药建议</div>
              {cpm.length > 0 ? cpm.map((item, index) => (
                <div key={`${item.name}-${index}`} className="section-line">
                  <strong>{item.name || '未记录'}</strong>
                  {item.specification ? ` · ${item.specification}` : ''}
                  {item.dosage ? ` · ${item.dosage}` : ''}
                  {item.frequency ? ` · ${item.frequency}` : ''}
                  {item.course ? ` · 疗程 ${item.course}` : ''}
                  {item.relation ? ` · ${item.relation === 'alternative' ? '备选' : item.relation}` : ''}
                </div>
              )) : <div className="section-line section-muted">本次 AI 建议未包含中成药</div>}
            </div>
          </UiSectionCard>

          <UiSectionCard className="section-card" aria-labelledby="followup-execution-title">
            <div className="section-card-head">
              <div className="section-card-title" id="followup-execution-title">实际执行</div>
              <span className="section-card-meta">请填写实际情况</span>
            </div>
            <div className="section-card-body form-stack">
              <label className="field">
                <span className="field-label">实际使用</span>
                <UiSelect className="input followup-choice" data-choice={medicationKind} value={medicationKind} onChange={(e) => { const value = e.target.value as typeof medicationKind; setMedicationKind(value); updateExecutionChoice(value, adherence); }}>
                  <option value="">请选择</option>
                  <option value="main_formula">主方汤剂</option>
                  <option value="cpm">中成药</option>
                  <option value="both">主方与中成药都用</option>
                  <option value="other">其他药物</option>
                  <option value="none">未使用</option>
                  <option value="unknown">记不清 / 不确定</option>
                </UiSelect>
              </label>
              {(medicationKind === 'cpm' || medicationKind === 'both' || medicationKind === 'other') && (
                <label className="field">
                  <span className="field-label">实际名称</span>
                  <UiInput className="input" value={actualProduct} onChange={(e) => setActualProduct(e.target.value)} placeholder="例如：川贝清肺糖浆" />
                </label>
              )}
              <label className="field">
                <span className="field-label">是否按建议执行</span>
                <UiSelect className="input followup-choice" data-choice={adherence} value={adherence} onChange={(e) => { const value = e.target.value as typeof adherence; setAdherence(value); updateExecutionChoice(medicationKind, value); }}>
                  <option value="">请选择</option>
                  <option value="as_prescribed">按建议执行</option>
                  <option value="partial">部分按建议</option>
                  <option value="unused">未使用</option>
                  <option value="unknown">记不清 / 无法确认</option>
                </UiSelect>
              </label>
              {(medicationKind === 'main_formula' || medicationKind === 'cpm' || medicationKind === 'both') && (
                <div className="form-grid-2">
                  <label className="field">
                    <span className="field-label">开始时间（不记得可留空）</span>
                    <UiDateInput className="input" type="datetime-local" value={startedAt} onChange={(e) => setStartedAt(e.target.value)} />
                  </label>
                  <label className="field">
                    <span className="field-label">结束时间（不记得可留空）</span>
                    <UiDateInput className="input" type="datetime-local" value={stoppedAt} onChange={(e) => setStoppedAt(e.target.value)} />
                  </label>
                </div>
              )}
              <div className="form-grid-2">
                <label className="field">
                  <span className="field-label">实际剂数 / 用量</span>
                  <UiInput className="input" value={dosesTaken} onChange={(e) => setDosesTaken(e.target.value)} placeholder="例如：2 剂" />
                </label>
                <label className="field">
                  <span className="field-label">实际频次</span>
                  <UiInput className="input" value={frequency} onChange={(e) => setFrequency(e.target.value)} placeholder="例如：每日 2 次" />
                </label>
              </div>
              <label className="field">
                <span className="field-label">服用方式是否与建议一致</span>
                <UiSelect className="input followup-choice" data-choice={consistency} value={consistency} onChange={(e) => setConsistency(e.target.value as typeof consistency)}>
                  <option value="">请选择</option>
                  <option value="consistent">与建议一致</option>
                  <option value="deviated">有偏离</option>
                  <option value="unknown">无法判断</option>
                </UiSelect>
              </label>
              {consistency === 'deviated' && (
                <label className="field">
                  <span className="field-label">实际服用方式</span>
                  <UiInput className="input" value={deviation} onChange={(e) => setDeviation(e.target.value)} placeholder="例如：自己减半服用" />
                </label>
              )}
              <label className="field"><span className="field-label">用药是否有变化</span><UiSelect className="input followup-choice" data-choice={changes} value={changes} onChange={(e) => setChanges(e.target.value as typeof changes)}><option value="unknown">不确定</option><option value="none">没有变化</option><option value="changed">有变化</option></UiSelect></label>
              <label className="field"><span className="field-label">这段时间的变化</span><UiSelect className="input followup-choice" data-choice={periodChange} value={periodChange} onChange={(e) => setPeriodChange(e.target.value as typeof periodChange)}><option value="unknown">不确定</option><option value="marked_improvement">明显改善</option><option value="slight_improvement">略有改善</option><option value="unchanged">没有变化</option><option value="worse">加重</option><option value="new_discomfort">出现新不适</option></UiSelect></label>
              <label className="field"><span className="field-label">距今间隔</span><UiInput className="input" value={interval} onChange={(e) => { intervalTouched.current = true; setInterval(e.target.value); }} /></label>
              <label className="field">
                <span className="field-label">实际经过（保留你的原话）</span>
                <UiTextarea className="textarea" value={operatorText} onChange={(e) => setOperatorText(e.target.value)} rows={3}
                  placeholder="例如：按建议服了 2 剂，第二剂开始减量；服药期间没有明显不适。" />
              </label>
            </div>
          </UiSectionCard>
        </>
      )}
    </PageFrame>
  );
}
