import { profileAge } from '../followupSource';
import type { PatientProfileInput } from '../types';

export function toEpochMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? value * 1000 : value;
}

export function formatDraftDate(value: number | null | undefined, withTime = false): string {
  const ms = toEpochMs(value);
  if (ms === null) return '保存时间未知';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '保存时间未知';
  return withTime ? d.toLocaleString('zh-CN') : d.toLocaleDateString('zh-CN');
}

export function profileLocalTime(value: unknown): string {
  const ms = typeof value === 'number' ? toEpochMs(value) : null;
  if (ms === null) return '未记录';
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '未记录';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const isFemale = (gender: unknown): boolean => gender === 'female' || gender === '女';
export const resolveAge = (p: { age?: number | string; birth_year?: number | string }): number | '' => profileAge(p);

/**
 * 档案记录 → 工作面画像：只投影已核验字段；出生年与年龄都不可考时保持空，
 * 性别无法判定时保持 unknown，绝不补成示例值（ENG-OP-025）。
 * 档案行进入工作面与“开始新分析”共用同一投影，避免两处口径漂移。
 */
export const profileInputFromRecord = (p: {
  name?: string | null; relationship_tag?: string | null; gender?: unknown;
  age?: number | string; birth_year?: number | string;
  chronic_diseases?: unknown; chronicDiseases?: unknown; allergies?: unknown;
  surgery_history?: unknown; surgeryHistory?: unknown; surgery_detail?: unknown; surgeryDetail?: unknown;
}): Partial<PatientProfileInput> => {
  const age = resolveAge(p);
  const chronic = p.chronic_diseases ?? p.chronicDiseases;
  const surgery = p.surgery_history ?? p.surgeryHistory;
  const detail = p.surgery_detail ?? p.surgeryDetail;
  const entries = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string')
    : typeof value === 'string' ? [value] : [];
  return {
    name: p.name || p.relationship_tag || '',
    gender: isFemale(p.gender) ? 'female' : (p.gender === 'male' ? 'male' : 'unknown'),
    age: typeof age === 'number' ? age : '',
    chronicDiseases: entries(chronic),
    allergies: entries(p.allergies),
    surgeryHistory: surgery === 'none' || surgery === 'has' ? surgery : 'uncollected',
    surgeryDetail: typeof detail === 'string' ? detail : '',
  };
};
