import type { Herb } from '../../types/api';

function text(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return /^(?:null|none|undefined|未明确|未提供|本次未提供|炮制未明确|折算依据未明确|规格未注明|\[object Object\])$/i.test(trimmed) ? '' : trimmed;
}

function description(value: unknown) {
  const label = text(value);
  return /\p{Script=Han}/u.test(label) && !/[a-z][\w]*[_:=/\\]|[{}]/i.test(label) ? label : '';
}

export default function HerbTable({ herbs }: { herbs: Herb[] }) {
  return <div className="rx-table"><table className="rx rx-compact"><colgroup><col className="rx-name-track" /><col className="rx-processing-track" /><col /><col className="rx-dose-track" /></colgroup><thead><tr><th scope="col">药味</th><th scope="col">饮片炮制</th><th scope="col">配伍用途</th><th scope="col" className="dose">剂量</th></tr></thead><tbody>
    {herbs.map((h, i) => {
      const original = text(h.dose_original?.raw_quantity_text)
        || (typeof h.dose_original?.value === 'number' && text(h.dose_original.unit) ? `${h.dose_original.value}${text(h.dose_original.unit)}` : '')
        || text(h.dose_original) || text(h.dose_han);
      const grams = typeof h.dose_gram === 'number' && Number.isFinite(h.dose_gram) ? `${h.dose_gram}g` : '';
      const originalGrams = original.match(/^(\d+(?:\.\d+)?)\s*(?:g|克)$/i);
      const sameDose = originalGrams && Number(originalGrams[1]) === h.dose_gram;
      const dose = sameDose ? grams : original && grams ? `${original}（约 ${grams}）` : original || grams || '剂量未明确';
      const name = description(h.name) || description(h.herb) || '药味未明确';
      const processing = description(h.processing);
      const role = description(h.role);
      const basis = description(h.conversion?.basis);
      return <tr key={`${name}-${i}`}><td className="rx-name"><strong className="tcm-herb">{name}</strong></td><td>{processing ? <span className="rx-processing tcm-process">{processing}</span> : <span className="rx-processing-empty">—</span>}</td><td className="rx-role">{role}</td><td className="dose"><span>{dose}</span>{basis && <div className="t-meta">{basis}</div>}</td></tr>;
    })}
  </tbody></table></div>;
}
