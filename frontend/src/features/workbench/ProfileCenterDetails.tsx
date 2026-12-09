import { createPortal } from 'react-dom';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { useEffect, useRef, useState } from 'react';
import { sampleRequest, type Profile } from '../../api/feedback';
import { UiInput, UiSelect } from '../../components/ui';
import FeedbackPanel from './FeedbackPanel';
import { profileAge } from './followupSource';

type Note = { feedback_id: string; operator_completed_at: number; messages: { text: string }[] };
type Episode = { episode_id: string; chief_complaint: string };

export default function ProfileCenterDetails({ profile, onSaved }: { profile: Profile; onSaved: () => void }) {
  const path = '/profiles/' + encodeURIComponent(profile.profile_id);
  const [panel, setPanel] = useState<'edit' | 'feedback' | 'notes' | null>(null);
  const [version, setVersion] = useState(profile.version);
  const [name, setName] = useState(profile.name ?? '');
  const [gender, setGender] = useState(profile.gender);
  const [age, setAge] = useState(String(profileAge(profile)));
  const [relationship, setRelationship] = useState(profile.relationship_tag ?? '');
  const [phone, setPhone] = useState<string | undefined>();
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [source, setSource] = useState('');
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [detail, setDetail] = useState<Note | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const command = useRef<{ payload: string; id: string }>();
  useEffect(() => () => { generation.current += 1; }, []);

  async function run(work: (current: () => boolean) => Promise<void>) {
    const revision = ++generation.current;
    const current = () => generation.current === revision;
    setBusy(true);
    setError('');
    try { await work(current); }
    catch { if (current()) setError('操作暂未完成，请重试。'); }
    finally { if (current()) setBusy(false); }
  }

  function open(next: typeof panel) {
    if (panel === next) { setPanel(null); return; }
    setPanel(next);
    setDetail(null);
    if (next === 'edit') {
      setName(profile.name ?? ''); setGender(profile.gender); setAge(String(profileAge(profile)));
      setRelationship(profile.relationship_tag ?? ''); setVersion(profile.version); setPhone(undefined);
      void run(async (current) => {
        const contact = await sampleRequest<{ version: number; phone: string | null }>(path + '/contact', undefined, 'GET', true);
        if (current()) {
          if (contact.version !== profile.version) { onSaved(); throw new Error('version'); }
          setPhone(contact.phone ?? '');
        }
      });
    }
    if (next === 'feedback') {
      setSource(''); setEpisodes([]);
      void run(async (current) => {
        const data = await sampleRequest<Episode[]>(path + '/episodes');
        if (current()) setEpisodes(data);
      });
    }
    if (next === 'notes') {
      setNotes(null);
      void run(async (current) => {
        const data = await sampleRequest<{ notes: Note[] }>(path + '/feedback-notes');
        if (current()) setNotes(data.notes);
      });
    }
  }

  function save() {
    const ageValue = age === '' ? null : Number(age);
    if (ageValue !== null && (!Number.isInteger(ageValue) || ageValue < 0 || ageValue > 150)) {
      setError('请输入 0–150 岁之间的整数。');
      return;
    }
    void run(async (current) => {
      const body = { expected_version: version, profile: {
        name: name.trim() || null, gender, relationship_tag: relationship.trim() || null,
        ...(age !== String(profileAge(profile)) ? { age: ageValue, birth_year: null } : {}),
        ...(phone !== undefined ? { phone: phone.trim() || null } : {}),
      } };
      const payload = JSON.stringify(body);
      if (command.current?.payload !== payload) command.current = { payload, id: crypto.randomUUID() };
      try {
        const response = await sampleRequest<{ profile: Profile }>(path, { ...body, command_id: command.current.id }, 'PATCH', true);
        const active = useWorkbenchStore.getState();
        if (current() && active.profileId === profile.profile_id && active.phase !== 'closed' &&
            active.viewStep === null && active.viewRoundIndex === null) {
          active.setProfileInput({ name: response.profile.name ?? '', gender: response.profile.gender, age: profileAge(response.profile) });
        }
      }
      catch (failure) {
        if ((failure as { status?: number }).status === 409 && current()) { onSaved(); setPanel(null); }
        throw failure;
      }
      if (current()) { setPanel(null); command.current = undefined; onSaved(); }
    });
  }

  return <div className="profile-center-details">
    <div className="intake-chip-row">
      <button className="btn btn-sm" disabled={busy} onClick={() => open('edit')}>修改档案</button>
      <button className="btn btn-sm" disabled={busy} onClick={() => open('feedback')}>反馈近况</button>
      <button className="btn btn-sm" disabled={busy} onClick={() => open('notes')}>已完成反馈</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {panel === 'edit' && <fieldset disabled={busy}>
      <legend>修改健康档案</legend>
      <label>档案称呼<UiInput value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>性别<UiSelect value={gender} onChange={(event) => setGender(event.target.value as Profile['gender'])}><option value="unknown">待补充</option><option value="male">男</option><option value="female">女</option></UiSelect></label>
      <label>年龄<UiInput type="number" min={0} max={150} value={age} onChange={(event) => setAge(event.target.value)} /></label>
      <label>关系标签<UiInput value={relationship} onChange={(event) => setRelationship(event.target.value)} /></label>
      <label>手机号<UiInput type="tel" disabled={phone === undefined} value={phone ?? ''} onChange={(event) => setPhone(event.target.value)} /></label>
      <button className="btn btn-sm" onClick={save}>保存档案修改</button>
    </fieldset>}
    {panel === 'feedback' && <div>
      <label>历史来源<UiSelect value={source} onChange={(event) => setSource(event.target.value)}>
        <option value="">不引用历史分析</option>
        {episodes.map((row) => <option key={row.episode_id} value={row.episode_id}>{row.chief_complaint || '历史分析'}</option>)}
      </UiSelect></label>
      <button className="btn btn-sm" onClick={() => setFeedbackOpen(true)}>继续反馈</button>
    </div>}
    {feedbackOpen && createPortal(<div className="sample-backdrop"><FeedbackPanel profile={profile} sourceEpisode={source || null} onClose={() => setFeedbackOpen(false)} /></div>, document.body)}
    {panel === 'notes' && <section aria-label="已完成反馈">
      {notes?.length === 0 && <p>暂无已完成反馈。</p>}
      {error && <button className="btn btn-sm" onClick={() => { setPanel(null); void run(async (current) => {
        const data = await sampleRequest<{ notes: Note[] }>(path + '/feedback-notes');
        if (current()) { setNotes(data.notes); setPanel('notes'); }
      }); }}>重试读取</button>}
      {notes?.map((note) => <button className="btn btn-sm" key={note.feedback_id} onClick={() => void run(async (current) => {
        const response = await sampleRequest<{ note: Note } | Note>(path + '/feedback-notes/' + encodeURIComponent(note.feedback_id));
        if (current()) setDetail('note' in response ? response.note : response);
      })}>{new Date(note.operator_completed_at).toLocaleString()}</button>)}
      {detail && <article>{detail.messages.map((message, index) => <p key={index}>{message.text}</p>)}</article>}
    </section>}
  </div>;
}
