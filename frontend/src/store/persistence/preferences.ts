import type { FontScale, PanelPreferences, ThemeMode } from '../types';
import { FALLBACK_LAYOUT, defaultPanelPreferences } from '../projections/layout';
import type { FoldedSplit } from '../../features/workbench/types';
import { isPlainObject } from '../projections/snapshots';

export const FONT_SCALE_KEY = 'tcm-next.fontScale';

export const THEME_KEY = 'tcm-next.theme';

export const VALID_FONT_SCALES: FontScale[] = ['sm', 'md', 'lg'];

export const PANEL_PREFERENCES_KEY = 'tcm-next.panelPreferences.v2';

export const LEFT_SECTIONS_KEY = 'tcm-next.leftSections.v2';

export function readPanelPreferences(): PanelPreferences {
  const defaults = defaultPanelPreferences();
  const raw = readJson(PANEL_PREFERENCES_KEY) as PanelPreferences | null;
  for (const group of ['intake', 'conclusion'] as const) {
    if (typeof raw?.[group]?.leftOpen === 'boolean' && typeof raw[group].rightOpen === 'boolean') defaults[group] = raw[group];
  }
  return defaults;
}

export function readLeftSections() {
  const raw = readJson(LEFT_SECTIONS_KEY) as { profileOpen?: boolean; catalogOpen?: boolean } | null;
  return { profileOpen: typeof raw?.profileOpen === 'boolean' ? raw.profileOpen : false,
    catalogOpen: typeof raw?.catalogOpen === 'boolean' ? raw.catalogOpen : true };
}

export const RAIL_FOLD_KEY = 'tcm-next.railCollapsed';

export const RAIL_WIDTH_KEY = 'tcm-next.railWidth';

export const ARTIFACT_WIDTH_KEY = 'tcm-next.artifactWidth';

export const RESULT_ARTIFACT_WIDTH_KEY = 'tcm-next.resultArtifactWidth';

export function readPanelWidth(key: string): number | null {
  const width = readJson(key);
  return typeof width === 'number' && Number.isFinite(width) && width > 0 ? Math.round(width) : null;
}

export const RECORD_VIEW_KEY = 'tcm-next.workbenchRecordView.v1';

/** 字号档位持久化：纯 UI 偏好，绝不写入档案本人事实 / L3 账本 / OpenViking（SPEC §3.2.4） */
export function readFontScale(): FontScale {
  try {
    const raw = localStorage.getItem(FONT_SCALE_KEY);
    if (raw && (VALID_FONT_SCALES as string[]).includes(raw)) return raw as FontScale;
  } catch {
    // localStorage 不可用（隐私模式 / SSR）时回退默认档
  }
  return 'md';
}

/** 启动时恢复字号档位，并写入 :root[data-font-scale] 驱动全局 Token（SPEC §3.2.3） */
export function initFontScale(): FontScale {
  const scale = readFontScale();
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.fontScale = scale;
  }
  return scale;
}

/** 主题偏好持久化：纯 UI 偏好，仅保存在 localStorage（tcm-next.theme） */
export function readThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === 'light' || raw === 'dark') return raw;
  } catch {
    // 存储不可用时回退默认
  }
  return 'dark';
}

/** 启动时恢复主题模式，并写入 document.documentElement[data-theme] 驱动 CSS */
export function initThemeMode(): ThemeMode {
  const mode = readThemeMode();
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', mode);
  }
  return mode;
}

/** localStorage 安全读（F-1：存储不可用时不崩溃，回退默认态） */
export function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** localStorage 安全写（F-1：写失败不得影响内存态） */
export function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 存储不可用时仅丢失持久化；当前会话仍以内存态为准
  }
}

/** localStorage 安全删 */
export function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // 同上
  }
}

export function readJson(key: string): unknown {
  const raw = safeGetItem(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // F-2：损坏数据按「无草稿」处理，绝不让整棵树崩溃
    return null;
  }
}

/** 读取左栏折叠偏好（R3-2 §3.4.3：持久化的是比例值，不是像素值） */
export function readRailFold(): { collapsed: boolean; split: FoldedSplit } {
  const fallback = { collapsed: false, split: { ...FALLBACK_LAYOUT.foldedSplit } };
  const raw = readJson(RAIL_FOLD_KEY);
  if (!isPlainObject(raw)) return fallback;
  const splitRaw = isPlainObject(raw.split) ? raw.split : {};
  const c = Number(splitRaw.center);
  const a = Number(splitRaw.artifact);
  return {
    collapsed: raw.collapsed === true,
    split: {
      center: Number.isFinite(c) && c > 0 ? c : FALLBACK_LAYOUT.foldedSplit.center,
      artifact: Number.isFinite(a) && a > 0 ? a : FALLBACK_LAYOUT.foldedSplit.artifact,
    },
  };
}

/** 读取手动调整后的左栏宽度；边界约束在状态收敛时处理。 */
export function readRailWidth(): number | null {
  const raw = readJson(RAIL_WIDTH_KEY);
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(raw);
}
