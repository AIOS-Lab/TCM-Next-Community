import React from 'react';
import type { IntakeFact } from '../../api/intake';
import { FOUR_DIAGNOSIS_GROUPS, formatFixedFactOption, parseDynamicSupplementDisplay, type FactField } from './factCatalog';

type HistoryFactStatus = IntakeFact['state'] | 'missing' | 'normal';
const statusLabels: Record<HistoryFactStatus, string> = {
  observed: '已记录',
  normal: '已记录（正常）',
  denied: '明确否认',
  unobserved: '明确未查',
  unknown: '无法判断',
  missing: '未记录',
};

const statusTones: Record<HistoryFactStatus, string> = {
  observed: 'process', normal: 'syndrome', denied: 'neutral',
  unobserved: 'muted', unknown: 'muted', missing: 'muted',
};

export function FactStatus({ status }: { status: HistoryFactStatus }) {
  return <span className={`fact-status fact-status--${statusTones[status]}`} data-state={status}>{statusLabels[status]}</span>;
}

export function recordedFactStatus(state: 'observed' | 'denied', value: string, field?: FactField): 'observed' | 'denied' | 'normal' {
  const normalize = (text: string) => text.replace(/（/g, '(').replace(/）/g, ')').trim();
  const normal = field?.normal;
  return state === 'denied' && (normal ? normalize(value) === normalize(normal) : /\(正常\)|（正常）/.test(value)) ? 'normal' : state;
}

function describeFact(field: FactField, fact?: IntakeFact): { status: HistoryFactStatus; value: string } {
  if (!fact) return { status: 'missing', value: '' };
  if (fact.state === 'unobserved' || fact.state === 'unknown') return { status: fact.state, value: '' };
  if (fact.state !== 'observed' && fact.state !== 'denied') return { status: 'missing', value: '' };

  const values = Array.isArray(fact.value) ? fact.value : [fact.value];
  const recorded = values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  const value = field.kind === 'text'
    ? recorded.join('、') || fact.original_text || ''
    : recorded.map(formatFixedFactOption).join('、');
  return { status: fact.state === 'observed' && !value.trim() ? 'missing' : recordedFactStatus(fact.state, value, field), value };
}

export default function HistoryFourDiagnosisReadonly({ facts }: { facts: readonly IntakeFact[] }) {
  const [showMissing, setShowMissing] = React.useState(false);
  const missingId = React.useId();
  const groups = FOUR_DIAGNOSIS_GROUPS.map(group => ({ ...group,
    rows: group.fields.map(field => ({ field, ...describeFact(field, facts.find(fact => fact.key === field.key)) })),
  }));
  const missingCount = groups.reduce((count, group) => count + group.rows.filter(row => row.status === 'missing').length, 0);
  const supplements = facts.flatMap(fact => {
    const display = fact.state === 'observed' ? parseDynamicSupplementDisplay(fact.key, fact.value) : null;
    return display?.answer ? [{ ...display, key: fact.key }] : [];
  });
  const renderGroups = (missing: boolean) => groups.map(group => {
    const rows = group.rows.filter(row => (row.status === 'missing') === missing);
    return rows.length > 0 && <section key={group.key} className="section-card history-four-group">
      <h4>{group.label}</h4>
      <dl className="history-fields">
        {rows.map(({ field, status, value }) => <div key={field.key} data-testid={`fact-${field.key}`}>
          <dt>{field.label}</dt>
          <dd>
            <FactStatus status={status} />
            {value && <span className="history-four-value">{value}</span>}
          </dd>
        </div>)}
      </dl>
    </section>;
  });

  return <div className="form-stack history-four-stack">
    {renderGroups(false)}
    {supplements.length > 0 && <section className="section-card history-four-group">
      <h4>补充追问记录</h4>
      <dl className="history-fields">{supplements.map(item => <div key={item.key}><dt>{item.topic}</dt><dd><FactStatus status="observed" /><span className="history-four-value">{item.answer}</span></dd></div>)}</dl>
    </section>}
    {missingCount > 0 && <>
      <button type="button" className="btn btn-sm btn-ghost history-missing-toggle" data-testid="history-missing-toggle"
        aria-expanded={showMissing} aria-controls={missingId} onClick={() => setShowMissing(open => !open)}>
        {showMissing ? '收起' : '展开'}未记录项（{missingCount} 项）
      </button>
      <div id={missingId} className="form-stack history-four-stack" hidden={!showMissing}>
        {showMissing && renderGroups(true)}
      </div>
    </>}
  </div>;
}
