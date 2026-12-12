import { isPlaceholderHerb, noCurrentFormulaMessage } from './recommendationDisplay';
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
  herbs = herbs.filter(herb => !isPlaceholderHerb(herb));
  if (!herbs.length) return <p className="empty-hint">{noCurrentFormulaMessage}</p>;
  const basisCounts = new Map<string, number>();
  for (const h of herbs) {
    const b = description(h.conversion?.basis);
    if (b && b !== '缺少适用规则') basisCounts.set(b, (basisCounts.get(b) ?? 0) + 1);
  }
  const topBasis = [...basisCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  const sharedBasis = topBasis && topBasis[1] >= 2 ? topBasis[0] : '';
  const headerBasisLabel = sharedBasis
    ? sharedBasis.replace(/^项目/, '').replace(/一([两钱])(\d+(?:\.\d+)?)克/, '一$1=$2克')
    : '';

  return <div className="rx-table"><table className="rx rx-compact"><colgroup><col className="rx-name-track" /><col className="rx-processing-track" /><col /><col className="rx-dose-track" /></colgroup><thead><tr><th scope="col">药味</th><th scope="col">饮片炮制</th><th scope="col">配伍用途</th><th scope="col" className="dose">剂量{headerBasisLabel && <span className="t-meta" style={{ fontWeight: 400, marginLeft: 4 }}>（{headerBasisLabel}）</span>}</th></tr></thead><tbody>
    {herbs.map((h, i) => {
      const original = text(h.dose_original?.raw_quantity_text)
        || (typeof h.dose_original?.value === 'number' && text(h.dose_original.unit) ? `${h.dose_original.value}${text(h.dose_original.unit)}` : '')
        || text(h.dose_original) || text(h.dose_han);
      const grams = typeof h.dose_gram === 'number' && Number.isFinite(h.dose_gram) ? `${h.dose_gram}g` : '';
      const dose = grams || original || '剂量未明确';
      const doseTitle = grams && original && original !== grams ? `原方：${original}` : undefined;
      const name = description(h.name) || description(h.herb) || '药味未明确';
      const processing = description(h.processing);
      const role = description(h.role);
      const rawBasis = description(h.conversion?.basis);
      const rowBasis = rawBasis && rawBasis !== sharedBasis && rawBasis !== '缺少适用规则' ? rawBasis : '';
      return <tr key={`${name}-${i}`}><td className="rx-name"><strong className="tcm-herb">{name}</strong></td><td>{processing ? <span className="rx-processing tcm-process">{processing}</span> : <span className="rx-processing-empty">—</span>}</td><td className="rx-role">{role}</td><td className="dose"><span title={doseTitle}>{dose}</span>{rowBasis && <div className="t-meta">{rowBasis}</div>}</td></tr>;
    })}
  </tbody></table></div>;
}
