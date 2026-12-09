import type { PanelPreferences, PanelStageGroup, WorkbenchState } from '../types';
import type { FoldedSplit, LayoutConfig } from '../../features/workbench/types';

export const defaultPanelPreferences = (): PanelPreferences => ({
  intake: { leftOpen: true, rightOpen: false }, capture: { leftOpen: false, rightOpen: false }, conclusion: { leftOpen: false, rightOpen: true },
});

export function getPanelStageGroup(state: Pick<WorkbenchState, 'phase' | 'viewRoundIndex' | 'recordSelection' | 'viewStep' | 'step'>): PanelStageGroup {
  const step = state.viewStep ?? state.step;
  if (state.phase !== 'idle' || state.viewRoundIndex !== null || state.recordSelection !== null || step >= 3) return 'conclusion';
  return step === 2 ? 'capture' : 'intake';
}

export function isResultPanel(state: Pick<WorkbenchState, 'phase' | 'viewRoundIndex' | 'recordSelection' | 'viewStep'>): boolean {
  return state.recordSelection != null || state.viewRoundIndex != null || (state.viewStep == null && state.phase !== 'idle');
}

export type ResultPanelLayout = Pick<WorkbenchState, 'viewportWidth' | 'railCollapsed' | 'railWidth' | 'layoutConfig' | 'resultWidthOverride'>;

export function resultPanelMaxWidth({ viewportWidth, railCollapsed, railWidth, layoutConfig: cfg }: ResultPanelLayout): number {
  const available = viewportWidth - (railCollapsed ? cfg.railIconBarPx : railWidth + cfg.handlePx) - cfg.handlePx;
  return Math.max(0, Math.min(Math.floor(available / 2), available - 480));
}

export function resultPanelWidth(state: ResultPanelLayout): number {
  const preferred = state.resultWidthOverride ?? Math.round(660 + (state.viewportWidth - 1440) * 220 / 480);
  return Math.min(resultPanelMaxWidth(state), Math.max(state.layoutConfig.artifactMinPx, preferred));
}

/** 布局配置的兜底值：仅用于配置尚未下发时的首帧，真实值一律取自后端配置 */
export const FALLBACK_LAYOUT: LayoutConfig = {
  railDefaultPx: 260,
  railMinPx: 200,
  railMaxPx: 340,
  artifactDefaultPx: 420,
  artifactMinPx: 340,
  artifactMaxPx: 560,
  handlePx: 4,
  centerMinByStep: { 1: 640, 2: 640, 3: 640 },
  totalWidthConstraint: true,
  railIconBarPx: 50,
  foldedSplit: { center: 6, artifact: 4 },
};

/** 折叠态 fr 权重比（6:4 → 1.5）；权重非法时回退定案默认值 */
export function foldedFrRatio(split?: Partial<FoldedSplit> | null): number {
  const c = Number(split?.center);
  const a = Number(split?.artifact);
  const safeC = Number.isFinite(c) && c > 0 ? c : FALLBACK_LAYOUT.foldedSplit.center;
  const safeA = Number.isFinite(a) && a > 0 ? a : FALLBACK_LAYOUT.foldedSplit.artifact;
  return safeC / safeA;
}

/**
 * 折叠态是否必须退化为覆盖抽屉（R3-2 §3.5）。
 * 比例分配触及地板时由 CSS minmax 固定该侧；若两侧地板 + 图标栏 + 双手柄
 * 仍超出视口，则沿用既有收敛顺序的最后一步：右栏抽屉化。
 */
export function foldedNeedsDrawer(input: {
  viewportWidth: number;
  railIconBarPx: number;
  handlePx: number;
  centerMinPx: number;
  artifactMinPx: number;
}): boolean {
  const need = input.railIconBarPx + input.handlePx * 2 + input.centerMinPx + input.artifactMinPx;
  return need > input.viewportWidth;
}
