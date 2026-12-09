// P5 连续连续分析来源选择：三个入口共用的纯逻辑与文案（合同 §3.1 / §6）。
// 本模块只负责候选读取、ID 投影与来源核验，不持有导航状态；
// 导航一律由 useWorkbenchStore.requestEncounter 统一执行。
import { apiGetChecked } from '../../lib/client';
import type { Episode } from '../../types/api';
import type { PatientProfileInput } from './types';

/** 统一内部意图：旧 `follow_up` 与本别名在 store 中走同一严格保存事务。 */
export const FOLLOWUP_KIND = 'start_follow_up' as const;

let selectionEpoch = 0;
export function beginFollowupSelection(): void {
  selectionEpoch++;
  window.dispatchEvent(new Event('followup-selection-replaced'));
}
export function currentFollowupSelection(): number { return selectionEpoch; }

/** 无来源选项文案（两个短语同处一个元素，供回归测试精确匹配）。 */
export const NO_SOURCE_LABEL = '本次不关联既有病程（不代表没有历史）';
export const LIST_INCOMPLETE_HINT = '候选病程列表可能不完整，可输入精确病程 ID 核验';
export const EPISODE_ID_LABEL = '病程 ID';

export interface FollowupSourceSelection {
  open: boolean;
  preselectedEid: string | null;
}

export const closedSelection: FollowupSourceSelection = {
  open: false,
  preselectedEid: null,
};

export function episodeIdOf(ep: Pick<Episode, 'episode_id' | 'id'>): string {
  return ep.episode_id || ep.id || '';
}

export interface SelectionReference {
  schema_version: string;
  profile_id: string;
  episode_id: string;
  chief_complaint: string;
  encounter_type: string;
}

/**
 * 逐项严格核验（合同 §3.1）：按两个明确 ID 回读，收到 200 后再次逐字比较
 * profile_id / episode_id 与请求完全一致、schema 正确，才允许进入确认后导航。
 * 读取失败或不一致一律抛出，由调用方如实提示，绝不吞成「无此病程」或空列表。
 */
export async function verifyFollowupSource(
  profileId: string,
  episodeId: string,
): Promise<SelectionReference> {
  const ref = await apiGetChecked<SelectionReference>(
    `/profiles/${encodeURIComponent(profileId)}/episodes/${encodeURIComponent(episodeId)}/selection-reference`,
    undefined,
    true,
  );
  if (
    !ref ||
    ref.schema_version !== 'episode_selection_reference.v1' ||
    ref.profile_id !== profileId ||
    ref.episode_id !== episodeId
  ) {
    throw new Error('回读内容与所选档案 / 病程 ID 不一致');
  }
  return ref;
}

/**
 * 未知画像保持 unknown / 空，绝不补成示例值（合同 §3.1、§6）。
 * 仅把档案或当前 profileInput 投影为导航所需的部分画像。
 */
export function validAge(value: unknown): number | '' {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return '';
  const age = Number(value);
  return Number.isInteger(age) && age >= 0 && age <= 150 ? age : '';
}

/**
 * 权威档案投影的年龄（ENG-OP-025）：
 * 档案主体持久化的是 `birth_year`，列表与读取接口不回传岁数。
 * 缺少显式 age 时按当前公历年差推导；出生年不可考或越界时保持空，
 * 绝不补成示例值，也不从复诊草稿猜测。
 */
export function profileAge(
  p: { age?: number | string | null; birth_year?: number | string | null } | null | undefined,
  now: number = Date.now(),
): number | '' {
  if (!p) return '';
  const explicit = validAge(p.age);
  const raw = p.birth_year;
  if ((typeof raw !== 'number' && typeof raw !== 'string') || String(raw).trim() === '') return explicit;
  const birthYear = Number(raw);
  if (!Number.isInteger(birthYear)) return '';
  const age = new Date(now).getFullYear() - birthYear;
  return validAge(age);
}

export function resolveProfileInput(
  p:
    | {
        name?: string;
        relationship_tag?: string;
        gender?: unknown;
        age?: number | string | null;
        birth_year?: number | string | null;
      }
    | undefined,
): Partial<PatientProfileInput> | undefined {
  if (!p) return undefined;
  const gender: PatientProfileInput['gender'] =
    p.gender === 'female' || p.gender === '女'
      ? 'female'
      : p.gender === 'male' || p.gender === '男'
        ? 'male'
        : 'unknown';
  return {
    name: p.name || p.relationship_tag || '',
    gender,
    age: profileAge(p),
  };
}

/** 性别显示：未知不得显示为「男」。 */
export function genderLabel(gender: unknown): string {
  if (gender === 'female' || gender === '女') return '女';
  if (gender === 'male' || gender === '男') return '男';
  return '性别未采';
}
