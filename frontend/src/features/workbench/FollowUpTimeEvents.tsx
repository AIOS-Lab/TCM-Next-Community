import React, { useState } from 'react';
import { UiTextarea, UiSelect, UiDateInput } from '../../components/ui';
import { feedbackAction, FeedbackSession, OperatorTimeEvent, SampleApiError } from '../../api/feedback';

type EventInput = Omit<OperatorTimeEvent, 'confirmed_at' | 'confirmed_by' | 'origin' | 'source_message_id'> & { source_message_id: string };
function eventInput(event: OperatorTimeEvent | EventInput): EventInput {
  if (!event.source_message_id) throw new Error('时间来源尚未确认，请重新读取后再试。');
  return { event_id: event.event_id, proposal_id: event.proposal_id ?? null, kind: event.kind,
    occurred_at: event.occurred_at, local_date: event.local_date, timezone_offset_minutes: event.timezone_offset_minutes,
    precision: event.precision, source_text: event.source_text, source_message_id: event.source_message_id, normalization: event.normalization };
}
const labels: Record<OperatorTimeEvent['kind'], string> = {
  execution_started: '开始服用', execution_stopped: '结束服用', execution_interrupted: '中途停用',
  symptom_occurred: '不适出现', next_dose_planned: '计划下次服用',
};
type Pending = { message: { command_id: string; expected_version: number; message_id: string; text: string; generate_surface: false }; request?: { command_id: string; expected_version: number; events: EventInput[] }; event: EventInput };

export default function FollowUpTimeEvents({ session, disabled, onSaved, onDirty, onBusy }: {
  session: FeedbackSession | null; disabled: boolean; onSaved: (session: FeedbackSession) => void; onDirty: (dirty: boolean) => void; onBusy: (busy: boolean) => void;
}) {
  const key = `tcm-followup-time.${session?.feedback_session_id}`;
  const draftKey = `${key}.draft`;
  const readDraft = () => { try { return JSON.parse(sessionStorage.getItem(draftKey) || '{}'); } catch { return {}; } };
  const [kind, setKind] = useState<OperatorTimeEvent['kind']>(() => readDraft().kind || 'symptom_occurred');
  const [precision, setPrecision] = useState<OperatorTimeEvent['precision']>(() => readDraft().precision || 'unknown');
  const [value, setValue] = useState(() => readDraft().value || '');
  const [text, setText] = useState(() => readDraft().text || '');
  const [busy, setBusy] = useState(false);
  const [pendingSave, setPendingSave] = useState(() => Boolean(sessionStorage.getItem(key)));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = React.useRef(false);
  React.useEffect(() => { sessionStorage.setItem(draftKey, JSON.stringify({ kind, precision, value, text })); onDirty(Boolean(text.trim() || sessionStorage.getItem(key))); }, [draftKey, key, kind, precision, value, text, onDirty]);
  const discard = () => {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem(draftKey);
    setPendingSave(false); setText(''); setValue('');
    setKind('symptom_occurred'); setPrecision('unknown');
    setError(''); setNotice('已放弃本条未保存的时间记录。'); onDirty(false);
  };
  const save = async () => {
    if (!session || lock.current) return;
    lock.current = true; setBusy(true); onBusy(true); setError(''); setNotice('');
    try {
      let pending: Pending | null = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (!pending) {
        if (!text.trim()) throw new Error('请填写时间经过，再确认保存。');
        const epoch = precision === 'second' ? new Date(value).getTime() / 1000 : null;
        if (precision !== 'unknown' && (!value || (epoch !== null && !Number.isFinite(epoch)))) throw new Error('请选择有效的日期或时刻。');
        const messageId = crypto.randomUUID();
        const event: EventInput = { event_id: crypto.randomUUID(), kind, precision,
          occurred_at: epoch === null ? null : Math.floor(epoch), local_date: precision === 'day' ? value : null,
          timezone_offset_minutes: precision === 'unknown' ? null : -new Date(precision === 'day' ? `${value}T12:00` : value).getTimezoneOffset(),
          source_text: text.trim(), source_message_id: messageId, normalization: 'operator_exact', proposal_id: null };
        pending = { message: { command_id: crypto.randomUUID(), expected_version: session.version, message_id: messageId, text: text.trim(), generate_surface: false }, event };
        sessionStorage.setItem(key, JSON.stringify(pending));
        setPendingSave(true);
      }
      if (!pending.request) {
        const saved = await feedbackAction<{ session: FeedbackSession }>(session.feedback_session_id, 'messages', pending.message);
        onSaved(saved.session);
        pending.request = { command_id: crypto.randomUUID(), expected_version: saved.session.version,
          events: [...(saved.session.time_events || []).filter(event => event.origin !== 'prior_execution').map(eventInput), pending.event] };
        sessionStorage.setItem(key, JSON.stringify(pending));
      }
      pending.request.events = pending.request.events.map(eventInput);
      const saved = await feedbackAction<{ session: FeedbackSession }>(session.feedback_session_id, 'time-events', pending.request);
      onSaved(saved.session);
      sessionStorage.removeItem(key); sessionStorage.removeItem(draftKey);
      setPendingSave(false); setText(''); setValue(''); onDirty(false); setNotice('已保存本次时间记录。');
    } catch (err) {
      let refreshFailed = false;
      if (err instanceof SampleApiError && [400, 409, 422].includes(err.status)) {
        sessionStorage.removeItem(key); setPendingSave(false);
        if (err.status === 409) {
          try {
            const fresh = await feedbackAction<{ session: FeedbackSession }>(session.feedback_session_id, 'hydrate', { command_id: crypto.randomUUID(), expected_version: 0 });
            onSaved(fresh.session);
          } catch { refreshFailed = true; }
        }
      }
      const message = err instanceof Error ? err.message : '';
      setError(refreshFailed ? '时间记录未能保存，也未能重新读取最新记录。填写内容已保留，请重新读取后核对。' : /[\u4e00-\u9fff]/.test(message) && !/[a-z]+_[a-z_]+/i.test(message) ? message : '时间保存未完成，填写内容已保留，请重试。');
    } finally { lock.current = false; setBusy(false); onBusy(false); }
  };
  return <section className="section-card compact" aria-label="独立时间记录">
    <div className="section-card-head"><div className="section-card-title">时间经过（可选）</div></div>
    <div className="section-card-body form-stack">
      <div className="field-help">前次执行的起止时间保留不变；如需调整，请返回上一步。新增时间请单独确认保存。</div>
      {(session?.time_events || []).map(event => <div className="section-line" key={event.event_id}>{labels[event.kind]}：{event.precision === 'unknown' ? '记不清时间' : event.local_date || (event.occurred_at != null ? new Date(event.occurred_at * 1000).toLocaleString() : '未记录')} · {event.source_text}{event.origin === 'prior_execution' ? '（前次执行，返回上一步调整）' : ''}</div>)}
      <fieldset disabled={disabled || busy || !session} className="ui-fieldset">
        <div className="form-stack">
          <label className="field"><span className="field-label">事件类型</span><UiSelect disabled={pendingSave} value={kind} onChange={e => setKind(e.target.value as typeof kind)}>{(['symptom_occurred', 'execution_stopped', 'execution_interrupted', 'next_dose_planned'] as const).map(k => <option key={k} value={k}>{labels[k]}</option>)}</UiSelect></label>
          <label className="field"><span className="field-label">时间经过（保留原话）</span><UiTextarea disabled={pendingSave} value={text} onChange={e => setText(e.target.value)} rows={2} /></label>
          <label className="field"><span className="field-label">时间精度</span><UiSelect disabled={pendingSave} value={precision} onChange={e => { setPrecision(e.target.value as typeof precision); setValue(''); }}><option value="unknown">记不清</option><option value="day">只记得日期</option><option value="second">具体时刻</option></UiSelect></label>
          {precision !== 'unknown' && <label className="field"><span className="field-label">{precision === 'day' ? '发生日期' : '发生时刻'}</span><UiDateInput disabled={pendingSave} type={precision === 'day' ? 'date' : 'datetime-local'} value={value} onChange={e => setValue(e.target.value)} /></label>}
          <button type="button" className="btn" onClick={() => void save()}>{busy ? '正在保存时间…' : pendingSave ? '重试保存' : '确认并保存时间'}</button>
          {(pendingSave || text.trim() || value || precision !== 'unknown' || kind !== 'symptom_occurred') && <button type="button" className="btn" onClick={discard}>放弃本条可选记录</button>}
        </div>
      </fieldset>
      {pendingSave && <div className="field-help">上次保存结果仍待确认，请直接重试原时间记录。</div>}
      {error && <div className="field-warning" role="alert">{error}</div>}
      {notice && <div className="page-notice" role="status">{notice}</div>}
    </div>
  </section>;
}
