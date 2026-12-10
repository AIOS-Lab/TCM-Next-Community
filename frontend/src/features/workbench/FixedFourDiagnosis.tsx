import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Image, X } from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { IntakeFact } from '../../api/intake';
import { UiCapsule, UiInput } from '../../components/ui';
import { BODY, BREATH, MALE_VITALITY, MENSES, PULSE_COMPARE, PULSE_FIELDS, PULSE_KEY, PULSE_OVERALL, PULSE_POSITIONS, PULSE_TEXT, TEN_QUESTION_ROWS, TONGUE_FIELDS, VOICE, formatFixedFactOption, statusForValue, type FactField } from './factCatalog';

export interface FixedFourDiagnosisProps {
  readOnly?: boolean; facts?: IntakeFact[];
  onSelectOption?: (key: string, value: string) => void; onSetMulti?: (key: string, values: string[]) => void;
  onSetUnknown?: (key: string) => void; onRemove?: (key: string) => void;
}

const PULSE: FactField = { key: PULSE_KEY, label: '脉象', kind: 'none' };
const EXTRA = [BODY, VOICE, BREATH, PULSE];

const valuesOf = (fact?: IntakeFact) => fact?.value == null ? [] : Array.isArray(fact.value) ? fact.value : [fact.value];

function PulseText({ value, save, readOnly }: { value: string; readOnly: boolean; save: (text: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return <label className="stage2-pulse-text">{PULSE_TEXT.label}
    <UiInput readOnly={readOnly} value={text} maxLength={500} placeholder="按实际所见补充" onChange={e => setText(e.target.value)} onBlur={() => {
      if (text.trim() !== value) save(text.trim());
    }} />
  </label>;
}

export default function FixedFourDiagnosis(props: FixedFourDiagnosisProps) {
  const s = useWorkbenchStore();
  const facts = props.facts ?? s.captureCurrent;
  const readOnly = props.readOnly || s.viewStep !== null || s.viewRoundIndex !== null || s.phase === 'closed' || s.episodeRounds.some(r => r.workflow_id === s.workflowId && r.archived_state === 'ARCHIVED_READONLY');
  const [active, setActive] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [atlasOpen, setAtlasOpen] = useState(false);
  const atlas = useRef<HTMLDialogElement>(null);
  const atlasTrigger = useRef<HTMLButtonElement>(null);
  const drawerTrigger = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const tenth = s.profileInput.gender === 'female' ? MENSES : s.profileInput.gender === 'male' ? MALE_VITALITY : null;
  const rows = [TEN_QUESTION_ROWS[0], [...TEN_QUESTION_ROWS[1], tenth]];
  const close = () => { setActive(null); setAdvanced(false); drawerTrigger.current?.focus(); };

  useEffect(() => {
    if (atlasOpen) atlas.current?.showModal?.();
  }, [atlasOpen]);
  useEffect(() => {
    if (!active || atlasOpen) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) { setActive(null); setAdvanced(false); drawerTrigger.current?.focus(); }
    };
    const onOutsidePointer = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('.stage2-drawer') || target.closest('.stage2-dimension')) return;
      setActive(null);
      setAdvanced(false);
    };
    window.addEventListener('keydown', escape);
    document.addEventListener('mousedown', onOutsidePointer);
    return () => {
      window.removeEventListener('keydown', escape);
      document.removeEventListener('mousedown', onOutsidePointer);
    };
  }, [active, atlasOpen]);
  useEffect(() => { setActive(key => key === MENSES.key || key === MALE_VITALITY.key ? null : key); }, [tenth]);

  const lookup = (key: string) => facts.find(f => f.key === key);
  const selected = (field: FactField) => valuesOf(lookup(field.key));
  const commit = async (action: () => void) => {
    if (!readOnly && (props.facts !== undefined || await s.prepareFactEdit())) action();
  };
  const remove = props.onRemove ?? s.removeConfirmedFact;
  const unknown = props.onSetUnknown ?? s.setUnknownFact;
  const write = (field: FactField, values: string[]) => {
    if (field.kind === 'multi_enum') (props.onSetMulti ?? s.setMultiFact)(field.key, values);
    else if (values.length) (props.onSelectOption ?? s.setConfirmedFact)(field.key, values[0]);
    else remove(field.key);
    if (props.facts && field.child && !values.includes(field.child.trigger)) remove(field.child.field.key);
  };
  const changeOption = (field: FactField, option: string) => void commit(() => {
    const current = props.facts ? selected(field) : valuesOf(useWorkbenchStore.getState().captureCurrent.find(f => f.key === field.key));
    const next = current.includes(option) ? current.filter(value => value !== option)
      : field.kind !== 'multi_enum' || statusForValue(field.key, option) === 'denied' ? [option]
        : [...current.filter(value => statusForValue(field.key, value) !== 'denied'), option];
    write(field, next);
  });
  const clear = (field: FactField) => void commit(() => {
    if (field === PULSE) [PULSE, ...PULSE_FIELDS].filter(item => lookup(item.key)).forEach(item => remove(item.key));
    else { remove(field.key); if (props.facts && field.child) remove(field.child.field.key); }
  });
  const markUnknown = (field: FactField) => void commit(() => {
    if (field === PULSE) PULSE_FIELDS.filter(item => lookup(item.key)).forEach(item => remove(item.key));
    if (props.facts && field.child) remove(field.child.field.key);
    unknown(field === PULSE ? PULSE_OVERALL.key : field.key);
  });

  const options = (field: FactField, extra = '') => <div role="group" aria-label={field.label} className={`stage2-options ${extra}`}>
    {field.options?.map((option, index) => <UiCapsule key={option} className={statusForValue(field.key, option) === 'denied' ? 'stage2-normal' : undefined}
      selected={selected(field).includes(option)} disabled={Boolean(readOnly)} onClick={() => changeOption(field, option)}>
      {field.colors?.[index] && <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill={field.colors[index]} stroke="currentColor" strokeOpacity=".3" /></svg>}
      {formatFixedFactOption(option)}
    </UiCapsule>)}
  </div>;

  const summarize = (field: FactField) => {
    const records = (field === PULSE ? [PULSE_COMPARE, PULSE_OVERALL, PULSE, ...PULSE_POSITIONS, PULSE_TEXT] : [field])
      .flatMap(f => { const record = lookup(f.key); return record && record.state !== 'unobserved' ? [record] : []; });
    const scored = records.filter(f => f.state === 'observed' || f.state === 'denied');
    const state = scored.some(f => f.state === 'observed') ? 'observed' : scored.length ? 'denied' : records.length ? 'unknown' : 'empty';
    const values = field === PULSE ? [
      ...scored.filter(f => [PULSE_COMPARE.key, PULSE_OVERALL.key, PULSE.key].includes(f.key)).flatMap(valuesOf),
      ...(PULSE_POSITIONS.some(f => lookup(f.key)) ? [`寸关尺${PULSE_POSITIONS.filter(f => lookup(f.key)).length}处`] : []),
      ...(lookup(PULSE_TEXT.key) ? ['有补充'] : []),
    ] : [...scored.flatMap(valuesOf), ...(field.child ? selected(field.child.field) : [])];
    return { state, text: values.length ? `${formatFixedFactOption(values[0])}${values.length > 1 ? ` +${values.length - 1}` : ''}` : state === 'unknown' ? '无法判断' : '未采集', title: values.map(formatFixedFactOption).join('、') };
  };

  const pulse = () => <div className="stage2-pulse">
    <div className="stage2-pulse-row"><strong>双手强弱对比 · 单选</strong>{options(PULSE_COMPARE)}</div>
    <div className="stage2-pulse-row"><strong>整体神气与脉势 · 多选</strong>{options(PULSE_OVERALL)}</div>
    <button type="button" className="btn btn-ghost stage2-advanced" aria-expanded={advanced} onClick={() => setAdvanced(value => !value)}>
      {advanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />} 进阶分部：左右手寸关尺与补充
    </button>
    {advanced && <div className="stage2-pulse-detail">
      <div className="stage2-pulse-grid">{PULSE_POSITIONS.map(part => <div key={part.key} className="stage2-pulse-cell">
        <strong>{part.label} · {part.organ}</strong>{options(part, 'stage2-mini-options')}
      </div>)}</div>
      <PulseText readOnly={Boolean(readOnly)} value={selected(PULSE_TEXT)[0] ?? ''} save={text => void commit(() => write(PULSE_TEXT, text ? [text] : []))} />
    </div>}
  </div>;

  const renderRow = (fields: (FactField | null)[], start: number, letters = false) => {
    const open = fields.find(field => field && field.key === active);
    return <div className="stage2-dimension-row">
      <div className={`stage2-tiles stage2-tiles-${fields.length}`}>
        {fields.map((field, index) => {
          const code = letters ? '甲乙丙丁'[index] : String(start + index).padStart(2, '0');
          if (!field) return <div key={code} className="stage2-dimension stage2-dimension-empty"><span>{code}</span>第 10 问随第一步性别显示</div>;
          const summary = summarize(field);
          return <div key={field.key} data-testid={`fact-${field.key}`} className="stage2-dimension" data-state={summary.state} data-open={open === field}>
            <button type="button" aria-label={field.label} aria-expanded={open === field} aria-controls={open === field ? id : undefined}
              className="stage2-dimension-toggle" onClick={event => {
                drawerTrigger.current = event.currentTarget;
                setActive(open === field ? null : field.key); setAdvanced(false);
              }}><span className="stage2-dimension-index">{code}</span>
              <span className="stage2-dimension-center"><strong>{field.label}</strong><span className="stage2-dimension-summary" title={summary.title || undefined}>{summary.state === 'empty' ? '· ' : ''}{summary.text}</span></span>
              <ChevronDown aria-hidden="true" size={14} />
            </button>
            {!readOnly && summary.state !== 'empty' && <button type="button" className="stage2-dimension-clear" aria-label={`清空${field.label}`} onClick={() => clear(field)}><X size={13} /></button>}
          </div>;
        })}
      </div>
      {open && <section className="stage2-drawer" id={id} aria-label={`${open.label}采集选项`}>
        <header><div><strong>{open.label}</strong><span>{open === PULSE ? '左血右气 · 有把脉经验再填' : '可多选 · 可留空'}</span></div>
          <div className="stage2-drawer-actions">
            {!readOnly && <button type="button" className="btn btn-sm btn-ghost" onClick={() => markUnknown(open)}>无法判断</button>}
            {!readOnly && summarize(open).state !== 'empty' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => clear(open)}>清空此项</button>}
            <button type="button" className="btn btn-sm btn-ghost" onClick={close}>收起</button>
          </div>
        </header>
        {open === PULSE ? pulse() : options(open)}
        {open.child && selected(open).includes(open.child.trigger) && <div className="stage2-subband">
          <strong>{open.child.field.label}</strong>{options(open.child.field)}
        </div>}
      </section>}
    </div>;
  };

  const hideAtlas = () => { setAtlasOpen(false); atlasTrigger.current?.focus(); };
  const count = (fields: (FactField | null)[]) => fields.filter(f => f && ['observed', 'denied'].includes(summarize(f).state)).length;
  return <div className="stage2-fixed" aria-label="固定四诊采集区">
    <section className="stage2-section">
      <header className="stage2-section-heading"><div><b>壹</b><h3>舌象采集</h3><small>照镜对照 · 只记录实际所见</small></div>
        <button type="button" ref={atlasTrigger} className="btn btn-sm" onClick={() => setAtlasOpen(true)}><Image size={14} /> 舌象实拍图谱对照</button>
      </header>
      <div className="stage2-tiles stage2-tiles-4">{TONGUE_FIELDS.map(field => {
        const summary = summarize(field);
        return <div className="stage2-tongue-card" key={field.key} data-state={summary.state} data-testid={`fact-${field.key}`}>
          <header><strong>{field.label}</strong><span title={summary.title || undefined}>{summary.state === 'empty' ? `${field.kind === 'enum' ? '单选' : '多选'} · ` : ''}{summary.text}</span></header>
          {options(field, `stage2-tongue-options stage2-tongue-${field.options?.length}`)}
        </div>;
      })}</div>
    </section>
    <section className="stage2-section">
      <header className="stage2-section-heading"><div><b>贰</b><h3>核心体感采集</h3><small>倪师十问 · 点选卡片展开，再点收起</small></div><small>已采集 {count(rows.flat())} / {tenth ? 10 : 9}</small></header>
      {renderRow(rows[0], 1)}{renderRow(rows[1], 6)}
    </section>
    <section className="stage2-section">
      <header className="stage2-section-heading"><div><b>叁</b><h3>形声咳脉</h3><small>选填 · 可补充咳痰性状或分部脉象</small></div><small>已采集 {count(EXTRA)} / 4</small></header>
      {renderRow(EXTRA, 0, true)}
    </section>
    {atlasOpen && <dialog ref={atlas} open={typeof HTMLDialogElement.prototype.showModal !== 'function' || undefined}
      className="stage2-atlas" aria-labelledby={`${id}-atlas`} onCancel={event => { event.preventDefault(); hideAtlas(); }}
      onClick={event => { if (event.target === event.currentTarget) hideAtlas(); }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); hideAtlas(); } }}>
      <div className="stage2-atlas-content">
        <header><h3 id={`${id}-atlas`}>舌象实拍图谱对照</h3><button className="btn btn-sm btn-ghost" type="button" onClick={hideAtlas}>关闭</button></header>
        <p>实拍图片尚未收录。以下仅为对照主题，不作为采集依据。</p>
        <div className="stage2-atlas-grid">{['淡红舌 · 薄白苔', '淡白舌 · 边有齿痕', '红舌 · 黄厚苔', '绛红舌 · 干燥裂纹', '紫暗舌 · 瘀斑瘀点', '无苔 · 光剥苔'].map(label => <span key={label}><Image size={17} />{label}</span>)}</div>
      </div>
    </dialog>}
  </div>;
}
