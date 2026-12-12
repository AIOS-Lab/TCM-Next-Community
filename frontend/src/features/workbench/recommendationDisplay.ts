type DoseCandidate = {
  suggested_doses?: unknown;
  herbs?: unknown;
  prescription_name?: unknown;
  dose_rationale?: unknown;
  decoction_instructions?: unknown;
};

const noCurrentFormulaPattern = /暂不形成方药候选|暂无方剂|暂不拟方|暂不(?:新)?拟(?:定新)?方|未(?:新)?拟(?:定)?(?:新)?方|无需(?:新)?拟(?:定)?(?:新)?方|不拟(?:定)?(?:新)?方|仅照录(?:前次|上次)|仅为历史参考|非本次用药建议|不作本次用药建议|暂不实施|占位/;

export function isPlaceholderHerb(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const herb = value as { name?: unknown; herb?: unknown; dose_gram?: unknown };
  return /^(未定|无|占位)$/.test(String(herb.name || herb.herb || '').trim())
    && (herb.dose_gram == null || herb.dose_gram === '');
}

export function hasCurrentFormula(candidate?: DoseCandidate | null): boolean {
  return Array.isArray(candidate?.herbs) && candidate.herbs.some(herb => !isPlaceholderHerb(herb))
    && ![candidate.prescription_name, candidate.dose_rationale, candidate.decoction_instructions]
      .some((value) => typeof value === 'string' && noCurrentFormulaPattern.test(value));
}

export const noCurrentFormulaMessage = '当前四诊信息尚不足以锁定具体方剂，暂不拟定方药（可补充脉象、舌象或症状后重新推演）';

export function suggestedDoseCount(candidate?: DoseCandidate | null): number | undefined {
  if (!candidate) return;
  const count = candidate.suggested_doses;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return;
  if (!hasCurrentFormula(candidate)) return;
  if (/暂不实施|占位|暂未定剂数/.test(`${candidate.prescription_name ?? ''} ${candidate.dose_rationale ?? ''}`)) return;
  return count;
}

export function suggestedDoseLabel(candidate?: DoseCandidate | null): string {
  const count = suggestedDoseCount(candidate);
  return count === undefined ? '未明确' : `${count} 剂`;
}

const reviewKinds: Record<string, string> = {
  internal_conflict: '内容不一致', fact_conflict: '事实不一致',
  dose_unit: '剂量与单位', compatibility: '配伍', toxicity: '安全性',
  citation: '依据', missing_condition: '条件未明确',
};
const reviewFields: Record<string, string> = {
  dose_rationale: '剂数依据', suggested_doses: '建议剂数', prescription_name: '参考方剂',
  herbs: '药味', processing: '炮制规格', dose_gram: '克重', dose_original: '原始剂量',
  decoction_instructions: '煎服说明', syndrome: '辨证方向',
};

export function formatReviewText(value: string): string {
  return String(value ?? '')
    .replace(/\bev-[a-z0-9-]+\b/gi, '已关联参考资料')
    .replace(/\bnull\b|\bundefined\b/gi, '未明确')
    .replace(/(?:\x60)?\/([a-z][a-z0-9_]*(?:\/(?:[a-zA-Z0-9_.-]|~[01])+)*)(?:\x60)?/g,
      (match, path: string, offset: number) => {
        if (offset > 0 && /[:/\w]/.test(value[offset - 1])) return match;
        const parts = path.split('/');
        return parts.map((part) => reviewFields[part] ?? (/^\d+$/.test(part) ? `第 ${Number(part) + 1} 项` : '建议内容')).join(' · ');
      })
    .replace(/\[([a-z_]+)\]|(?:\x60)?\b[a-z]+(?:_[a-z]+)+\b(?:\x60)?/g, (field, kind?: string) =>
      kind ? `【${reviewKinds[kind] ?? '审核事项'}】` : reviewFields[field.replace(/\x60/g, '')] ?? '建议内容')
    .replace(/\bprocessing\b/g, '炮制规格');
}
