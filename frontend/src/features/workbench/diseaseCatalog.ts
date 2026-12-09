// 二级病症目录资产（10+1 黄金四字格 · 103 项）
// 数据来源：《Docs/03_业务方案/100项全科中医二级病症标准目录与国标映射.md》（脚本解析生成，勿手工编辑）
// 契约依据：《2026-09-20-工作台UI与动态四诊交互SPEC》§4.3 / §4.4
//
// 纪律：
// 1. 计数一律由 DISEASES.length 实时计算，禁止硬编码 100 或 103；
// 2. nationalReference.verified 当前全部为 false，未经逐条核验不得对外宣称国标对齐；
// 3. 拼音首字母不静态预置：由 pinyin-pro 依据 plainLabel/tcmLabel/aliases 惰性计算并缓存
//    （见 pinyinInitialsOf）。保留一个「声明存在、实现不用」的空字段属悬空能力，故已移除；
// 4. diseaseId 同时作为快车道规则资产的挂载键。

import { pinyin } from 'pinyin-pro';
import rawLifestyleData from '../../../../../config/clinical/lifestyle-navigation.json';
import rawTraditionalData from '../../../../../config/clinical/traditional-navigation.json';

export interface ClinicalEntryGroup {
  groupId: string;
  label: string;
  subtitle?: string;
  axis: 'clinical' | 'population' | 'scenario' | 'safety' | 'lifestyle';
  axisDetail?: 'location' | 'pathogenesis' | 'emotion' | 'organ_system';
  iconToken: string;
  order: number;
  enabled: boolean;
}

export interface DiseaseEntry {
  diseaseId: string;
  groupIds: string[];
  plainLabel: string;
  tcmLabel?: string;
  aliases: string[];
  nationalReference?: { standard: string; code?: string; verified: boolean };
  enabled: boolean;
  geekLabel?: string;
}

export function validateAndLoadTraditionalAsset(raw: unknown): {
  groups: ClinicalEntryGroup[];
  entries: DiseaseEntry[];
} {
  const assetPath = 'config/clinical/traditional-navigation.json';
  if (!raw || typeof raw !== 'object') throw new Error(`[${assetPath}] 资产根节点必须为对象`);
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== 'workbench_navigation.v1' || obj.revision !== '2026-11-24') {
    throw new Error(`[${assetPath}] schema_version/revision 不匹配`);
  }
  if (!Array.isArray(obj.groups) || !Array.isArray(obj.entries)) {
    throw new Error(`[${assetPath}] groups/entries 必须为数组`);
  }
  const groupIds = new Set<string>();
  const groups: ClinicalEntryGroup[] = obj.groups.map((value, index) => {
    const group = value as Record<string, unknown>;
    const id = String(group.id || '').trim();
    if (!id || groupIds.has(id)) throw new Error(`[${assetPath}] groups[${index}].id 非法或重复`);
    groupIds.add(id);
    const axis = String(group.axis || '');
    if (!['clinical', 'population', 'scenario', 'safety'].includes(axis)) {
      throw new Error(`[${assetPath}] groups[${index}].axis 非法`);
    }
    if (typeof group.order !== 'number' || !Number.isInteger(group.order) || group.order < 1 || typeof group.enabled !== 'boolean') {
      throw new Error(`[${assetPath}] groups[${index}].order/enabled 非法`);
    }
    return {
      groupId: id,
      label: String(group.label || '').trim(),
      subtitle: group.subtitle === undefined ? undefined : String(group.subtitle),
      axis: axis as ClinicalEntryGroup['axis'],
      axisDetail: group.axisDetail === undefined ? undefined : String(group.axisDetail) as ClinicalEntryGroup['axisDetail'],
      iconToken: String(group.iconToken || '').trim(),
      order: group.order,
      enabled: group.enabled,
    };
  });
  const diseaseIds = new Set<string>();
  const entries: DiseaseEntry[] = obj.entries.map((value, index) => {
    const entry = value as Record<string, unknown>;
    const diseaseId = String(entry.diseaseId || '').trim();
    if (!diseaseId || diseaseIds.has(diseaseId)) throw new Error(`[${assetPath}] entries[${index}].diseaseId 非法或重复`);
    diseaseIds.add(diseaseId);
    if (!Array.isArray(entry.groupIds) || entry.groupIds.some((id) => !groupIds.has(String(id))) || typeof entry.enabled !== 'boolean') {
      throw new Error(`[${assetPath}] entries[${index}].groupIds/enabled 非法`);
    }
    return {
      diseaseId,
      groupIds: entry.groupIds.map(String),
      plainLabel: String(entry.plainLabel || '').trim(),
      tcmLabel: entry.tcmLabel === undefined ? undefined : String(entry.tcmLabel),
      aliases: Array.isArray(entry.aliases) ? entry.aliases.map(String) : [],
      nationalReference: entry.nationalReference as DiseaseEntry['nationalReference'],
      enabled: entry.enabled,
      geekLabel: entry.geekLabel === undefined ? undefined : String(entry.geekLabel),
    };
  });
  return { groups, entries };
}

const { groups: _traditionalGroups, entries: _traditionalDiseases } = validateAndLoadTraditionalAsset(rawTraditionalData);
export const ENTRY_GROUPS: ClinicalEntryGroup[] = _traditionalGroups;
export const DISEASES: DiseaseEntry[] = _traditionalDiseases;

// ---------------- 现代调理双轨导航资产 (WP1 增量规格) ----------------

const VALID_LIFESTYLE_ICON_TOKENS = new Set([
  'moon',
  'sparkles',
  'utensils',
  'activity',
  'venus',
  'terminal',
]);

export function validateAndLoadLifestyleAsset(raw: unknown): {
  groups: ClinicalEntryGroup[];
  entries: DiseaseEntry[];
} {
  const assetPath = 'config/clinical/lifestyle-navigation.json';
  if (!raw || typeof raw !== 'object') {
    throw new Error(`[${assetPath}] 资产根节点必须为对象`);
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema_version !== 'lifestyle_navigation.v1') {
    throw new Error(
      `[${assetPath}] schema_version 字段必须为 "lifestyle_navigation.v1"，实际为 "${String(obj.schema_version)}"`
    );
  }
  if (obj.revision !== '2026-10-13') {
    throw new Error(
      `[${assetPath}] revision 字段必须为 "2026-10-13"，实际为 "${String(obj.revision)}"`
    );
  }

  if (!Array.isArray(obj.groups)) {
    throw new Error(`[${assetPath}] groups 必须为数组`);
  }
  if (obj.groups.length !== 6) {
    throw new Error(`[${assetPath}] groups 数量必须精确为 6，实际为 ${obj.groups.length}`);
  }

  const seenGroupIds = new Set<string>();
  const parsedGroups: ClinicalEntryGroup[] = [];

  for (let idx = 0; idx < obj.groups.length; idx++) {
    const g = obj.groups[idx];
    const prefix = `groups[${idx}]`;
    if (!g || typeof g !== 'object') {
      throw new Error(`[${assetPath}] ${prefix} 必须为对象`);
    }
    const groupId = String(g.groupId || '').trim();
    if (!groupId) {
      throw new Error(`[${assetPath}] ${prefix}.groupId 必须为非空字符串`);
    }
    if (seenGroupIds.has(groupId)) {
      throw new Error(`[${assetPath}] ${prefix}.groupId 重复: "${groupId}"`);
    }
    seenGroupIds.add(groupId);

    const label = String(g.label || '').trim();
    if (!label) {
      throw new Error(`[${assetPath}] ${prefix}.label 必须为非空字符串`);
    }
    const subtitle = String(g.subtitle || '').trim();
    if (!subtitle) {
      throw new Error(`[${assetPath}] ${prefix}.subtitle 必须为非空字符串`);
    }
    if (g.axis !== 'lifestyle') {
      throw new Error(`[${assetPath}] ${prefix}.axis 必须精确为 "lifestyle"`);
    }
    const iconToken = String(g.iconToken || '').trim();
    if (!VALID_LIFESTYLE_ICON_TOKENS.has(iconToken)) {
      throw new Error(`[${assetPath}] ${prefix}.iconToken "${iconToken}" 不在支持的图标集合中`);
    }
    if (typeof g.order !== 'number' || !Number.isInteger(g.order) || g.order < 1) {
      throw new Error(`[${assetPath}] ${prefix}.order 必须为正整数`);
    }
    if (g.enabled !== true) {
      throw new Error(`[${assetPath}] ${prefix}.enabled 必须为 true`);
    }

    parsedGroups.push({
      groupId,
      label,
      subtitle,
      axis: 'lifestyle',
      iconToken,
      order: g.order,
      enabled: true,
    });
  }

  parsedGroups.sort((a, b) => a.order - b.order);

  if (!Array.isArray(obj.entries)) {
    throw new Error(`[${assetPath}] entries 必须为数组`);
  }
  if (obj.entries.length !== 38) {
    throw new Error(`[${assetPath}] entries 数量必须精确为 38，实际为 ${obj.entries.length}`);
  }

  const seenDiseaseIds = new Set<string>();
  const parsedEntries: DiseaseEntry[] = [];

  for (let idx = 0; idx < obj.entries.length; idx++) {
    const e = obj.entries[idx];
    const prefix = `entries[${idx}]`;
    if (!e || typeof e !== 'object') {
      throw new Error(`[${assetPath}] ${prefix} 必须为对象`);
    }
    const diseaseId = String(e.diseaseId || '').trim();
    if (!diseaseId) {
      throw new Error(`[${assetPath}] ${prefix}.diseaseId 必须为非空字符串`);
    }
    if (seenDiseaseIds.has(diseaseId)) {
      throw new Error(`[${assetPath}] ${prefix}.diseaseId 重复: "${diseaseId}"`);
    }
    seenDiseaseIds.add(diseaseId);

    if (!Array.isArray(e.groupIds) || e.groupIds.length === 0) {
      throw new Error(`[${assetPath}] ${prefix}.groupIds 必须为非空字符串数组`);
    }
    for (const gid of e.groupIds) {
      if (!seenGroupIds.has(gid)) {
        throw new Error(`[${assetPath}] ${prefix}.groupIds 引用了未登记的现代组: "${gid}"`);
      }
    }

    const plainLabel = String(e.plainLabel || '').trim();
    if (!plainLabel) {
      throw new Error(`[${assetPath}] ${prefix}.plainLabel 必须为非空字符串`);
    }

    const tcmLabel = e.tcmLabel !== undefined ? String(e.tcmLabel).trim() : undefined;
    if (tcmLabel !== undefined && !tcmLabel) {
      throw new Error(`[${assetPath}] ${prefix}.tcmLabel 存在时必须为非空字符串`);
    }

    if (!Array.isArray(e.aliases) || e.aliases.length === 0) {
      throw new Error(`[${assetPath}] ${prefix}.aliases 必须为非空字符串数组`);
    }
    for (const al of e.aliases) {
      if (typeof al !== 'string' || !al.trim()) {
        throw new Error(`[${assetPath}] ${prefix}.aliases 元素必须为非空字符串`);
      }
    }

    if (e.enabled !== true) {
      throw new Error(`[${assetPath}] ${prefix}.enabled 必须为 true`);
    }

    const geekLabel = e.geekLabel !== undefined ? String(e.geekLabel).trim() : undefined;
    if (geekLabel !== undefined && !geekLabel) {
      throw new Error(`[${assetPath}] ${prefix}.geekLabel 存在时必须为非空字符串`);
    }

    parsedEntries.push({
      diseaseId,
      groupIds: e.groupIds,
      plainLabel,
      tcmLabel,
      aliases: e.aliases,
      enabled: true,
      geekLabel,
    });
  }

  return { groups: parsedGroups, entries: parsedEntries };
}

const { groups: _lifestyleGroups, entries: _lifestyleDiseases } = validateAndLoadLifestyleAsset(rawLifestyleData);

export const LIFESTYLE_GROUPS: ClinicalEntryGroup[] = _lifestyleGroups;
export const LIFESTYLE_DISEASES: DiseaseEntry[] = _lifestyleDiseases;

export const ALL_ENTRY_GROUPS: ClinicalEntryGroup[] = [...ENTRY_GROUPS, ...LIFESTYLE_GROUPS];
export const ALL_DISEASES: DiseaseEntry[] = [...DISEASES, ...LIFESTYLE_DISEASES];

/** 依据一级入口取病症列表（全量支持传统全科与现代调理） */
export function diseasesOf(groupId: string): DiseaseEntry[] {
  return ALL_DISEASES.filter((d) => d.enabled && d.groupIds.includes(groupId));
}

/** 依据一级入口取条目数（实时计算，供「本类共 N 项」展示） */
export function countOf(groupId: string): number {
  return diseasesOf(groupId).length;
}

/** 安全入口不参与常规辨证路径，不建快车道规则表 */
export const SAFETY_GROUP_ID = 'emer';

// ---------------- 拼音首字母（R3-4 §5.4） ----------------

/**
 * 逐条目拼音首字母串集合，惰性计算并按 diseaseId 缓存。
 *
 * 覆盖 plainLabel（通俗病名）、tcmLabel（中医病名）与 aliases（别名）三处来源，
 * 每处按分隔符切段后整段取首字母，从而同时支持：
 * - 整条简称：喉痹 → hb；
 * - 词组前缀：急慢性咳嗽 → jmxks。
 * 生僻字（痹 / 鼽 / 疕 / 癃 / 瘿）由 pinyin-pro 词库覆盖，不依赖任何手工映射表。
 */
const initialsCache = new Map<string, string[]>();

/** 切分标签中的并列片段：中英文顿号、斜杠、空格、括号均视为分隔符 */
const LABEL_SPLIT = /[\s/·、，,;；()（）]+/;

export function pinyinInitialsOf(entry: DiseaseEntry): string[] {
  const cached = initialsCache.get(entry.diseaseId);
  if (cached) return cached;

  const sources = [entry.plainLabel, entry.tcmLabel ?? '', ...entry.aliases];
  const out = new Set<string>();
  for (const source of sources) {
    for (const segment of source.split(LABEL_SPLIT)) {
      if (!/[\u4e00-\u9fa5]/.test(segment)) continue;
      const initials = pinyin(segment, { pattern: 'first', toneType: 'none', type: 'array' }).join('');
      if (initials) out.add(initials);
    }
  }
  const result = [...out];
  initialsCache.set(entry.diseaseId, result);
  return result;
}
