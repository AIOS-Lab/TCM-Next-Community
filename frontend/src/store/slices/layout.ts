import type { FoldedSplit } from '../../features/workbench/types';
import { ARTIFACT_WIDTH_KEY, FONT_SCALE_KEY, LEFT_SECTIONS_KEY, PANEL_PREFERENCES_KEY, RAIL_FOLD_KEY, RAIL_WIDTH_KEY, RESULT_ARTIFACT_WIDTH_KEY, THEME_KEY, readJson, readLeftSections, readPanelPreferences, readPanelWidth, readRailFold, readRailWidth, safeRemoveItem, safeSetItem } from '../persistence/preferences';
import type { ThemeMode, WorkbenchState } from '../types';
import { FALLBACK_LAYOUT, defaultPanelPreferences, getPanelStageGroup, isResultPanel, resultPanelMaxWidth, resultPanelWidth } from '../projections/layout';
import type { StateCreator } from 'zustand';

export const createLayoutSlice = ((set, get) => ({
  fontScale: 'md',
  theme: 'dark',
  railWidth: readRailWidth() ?? FALLBACK_LAYOUT.railDefaultPx,
  artifactWidth: (() => { const n = readJson(ARTIFACT_WIDTH_KEY); return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : FALLBACK_LAYOUT.artifactDefaultPx; })(),
  viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1440,
  layoutConfig: FALLBACK_LAYOUT,
  artifactCollapsed: !readPanelPreferences().intake.rightOpen,
  panelPreferences: readPanelPreferences(),
  leftSections: readLeftSections(),
  railCollapsed: !readPanelPreferences().intake.leftOpen,
  foldedSplit: { ...readRailFold().split },

  rightPanelTab: 'prescription',
  consultMessages: [],
  consultState: 'idle',

  /**
   * 字号三档：由「设置没有消费者的 --fs-scale」改为驱动 :root[data-font-scale]。
   * design-tokens.css 中 --fs-11 ~ --fs-30 全部派生自 --font-scale，故全局生效。
   * 偏好写入 localStorage（纯 UI 偏好，不写入档案本人事实 / L3 / OpenViking）。
   */
  setFontScale: (fontScale) => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.fontScale = fontScale;
    }
    try {
      localStorage.setItem(FONT_SCALE_KEY, fontScale);
    } catch {
      // 存储不可用时仅丢失持久化，当前会话仍生效
    }
    set({ fontScale });
  },

  setTheme: (theme) => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
    }
    safeSetItem(THEME_KEY, theme);
    set({ theme });
  },

  toggleTheme: () => {
    const current = get().theme;
    const next: ThemeMode = current === 'light' ? 'dark' : 'light';
    get().setTheme(next);
  },

  setViewportWidth: (viewportWidth) => {
    set({ viewportWidth });
    get().convergeLayout(viewportWidth);
  },

  setLayoutConfig: (cfg) => {
    set({ layoutConfig: cfg });
    get().convergeLayout();
  },

  /** 中栏最小保证宽度按当前 Step 取值（SPEC §5.2.2） */
  rightFocused: false,
  resultWidthOverride: readPanelWidth(RESULT_ARTIFACT_WIDTH_KEY),
  toggleRightFocus: () => {
    const s = get();
    if (isResultPanel(s) && !s.artifactCollapsed) set({ rightFocused: !s.rightFocused, railCollapsed: true });
  },
  minCenterForStep: () => isResultPanel(get()) ? 480 : 640,

  maxRailWidth: () => {
    const s = get();
    const { railMaxPx, railMinPx } = s.layoutConfig;
    const byTotal = s.viewportWidth - (s.artifactCollapsed ? s.layoutConfig.railIconBarPx : s.artifactWidth + s.layoutConfig.handlePx) - 640 - s.layoutConfig.handlePx;
    return Math.max(railMinPx, Math.min(railMaxPx, byTotal));
  },

  maxArtifactWidth: () => {
    const s = get();
    if (isResultPanel(s)) return resultPanelMaxWidth(s);
    const { artifactMaxPx, artifactMinPx } = s.layoutConfig;
    const byTotal = s.viewportWidth - (s.railCollapsed ? s.layoutConfig.railIconBarPx : s.railWidth + s.layoutConfig.handlePx) - 640 - s.layoutConfig.handlePx;
    return Math.max(artifactMinPx, Math.min(artifactMaxPx, byTotal));
  },

  /**
   * 拖拽写宽度：与绝对区间取交集后**再**按总宽约束收敛（SPEC §5.2.1）。
   * 返回实际写入值，便于拖拽时做视觉跟随与测试断言。
   */
  setRailWidth: (w) => {
    const s = get();
    const { railMinPx, railMaxPx } = s.layoutConfig;
    const clamped = Math.max(railMinPx, Math.min(railMaxPx, Math.round(w)));
    const final = Math.min(clamped, s.maxRailWidth());
    const finalWidth = Math.max(railMinPx, final);
    safeSetItem(RAIL_WIDTH_KEY, JSON.stringify(finalWidth));
    set({ railWidth: finalWidth });
    return;
  },

  setArtifactWidth: (w) => {
    const s = get();
    if (isResultPanel(s)) {
      const resultWidthOverride = resultPanelWidth({ ...s, resultWidthOverride: Math.round(w) });
      if (!Number.isFinite(resultWidthOverride) || resultWidthOverride <= 0) return;
      safeSetItem(RESULT_ARTIFACT_WIDTH_KEY, JSON.stringify(resultWidthOverride));
      set({ resultWidthOverride });
      return;
    }
    const { artifactMinPx, artifactMaxPx } = s.layoutConfig;
    const clamped = Math.max(artifactMinPx, Math.min(artifactMaxPx, Math.round(w)));
    const final = Math.min(clamped, s.maxArtifactWidth());
    const finalWidth = Math.max(artifactMinPx, final);
    safeSetItem(ARTIFACT_WIDTH_KEY, JSON.stringify(finalWidth));
    set({ artifactWidth: finalWidth });
    return;
  },

  /**
   * 视口变小或配置下发后的自动收敛（SPEC §5.2.4）：
   * 先收缩右栏；仍不足则右栏降至下限并继续收缩左栏；绝不保留会溢出的宽度，
   * 也绝不用 overflow:hidden 静默裁切中栏内容。
   */
  convergeLayout: (viewportWidth) => {
    const s = get();
    const vw = viewportWidth ?? s.viewportWidth;
    const cfg = s.layoutConfig;
    let rail = Math.max(cfg.railMinPx, Math.min(cfg.railMaxPx, s.railWidth));
    let artifact = Math.max(cfg.artifactMinPx, Math.min(cfg.artifactMaxPx, s.artifactWidth));
    const left = s.railCollapsed ? cfg.railIconBarPx : rail + cfg.handlePx;
    if (!s.artifactCollapsed) artifact = Math.max(cfg.artifactMinPx, Math.min(artifact, vw - left - 640 - cfg.handlePx));
    const right = s.artifactCollapsed ? cfg.railIconBarPx : artifact + cfg.handlePx;
    if (!s.railCollapsed) rail = Math.max(cfg.railMinPx, Math.min(rail, vw - 640 - cfg.handlePx - right));
    set({ viewportWidth: vw, railWidth: rail, artifactWidth: artifact });
  },
  setLeftRailOpen: (open) => {
    const s = get(); const group = getPanelStageGroup(s);
    if (isResultPanel(s)) { set({ railCollapsed: !open, rightFocused: false }); return; }
    if (group === 'capture') { set({ railCollapsed: !open }); get().convergeLayout(); return; }
    const panelPreferences = { ...s.panelPreferences, [group]: { ...s.panelPreferences[group], leftOpen: open } };
    safeSetItem(PANEL_PREFERENCES_KEY, JSON.stringify(panelPreferences));
    set({ panelPreferences, railCollapsed: !open }); get().convergeLayout();
  },
  setRightPanelOpen: (open) => {
    const s = get(); const group = getPanelStageGroup(s);
    if (isResultPanel(s)) { set({ artifactCollapsed: !open, rightFocused: false }); return; }
    if (group === 'capture') { set({ artifactCollapsed: !open }); get().convergeLayout(); return; }
    const panelPreferences = { ...s.panelPreferences, [group]: { ...s.panelPreferences[group], rightOpen: open } };
    safeSetItem(PANEL_PREFERENCES_KEY, JSON.stringify(panelPreferences));
    set({ panelPreferences, artifactCollapsed: !open }); get().convergeLayout();
  },
  toggleLeftRail: () => get().setLeftRailOpen(get().railCollapsed),
  toggleRightPanel: () => get().setRightPanelOpen(get().artifactCollapsed),
  resetPanelPreferences: () => {
    const panelPreferences = defaultPanelPreferences(); const pref = panelPreferences[getPanelStageGroup(get())];
    safeSetItem(PANEL_PREFERENCES_KEY, JSON.stringify(panelPreferences));
    safeRemoveItem(ARTIFACT_WIDTH_KEY);
    safeRemoveItem(RESULT_ARTIFACT_WIDTH_KEY);
    set({ panelPreferences, railCollapsed: !pref.leftOpen, artifactCollapsed: !pref.rightOpen,
      rightFocused: false, artifactWidth: get().layoutConfig.artifactDefaultPx, resultWidthOverride: null });
    get().convergeLayout();
  },
  openLeftSection: (target) => {
    const leftSections = { profileOpen: target === 'profile', catalogOpen: target === 'catalog' };
    safeSetItem(LEFT_SECTIONS_KEY, JSON.stringify(leftSections)); set({ leftSections }); get().setLeftRailOpen(true);
  },
  toggleLeftSection: (target) => {
    const current = get().leftSections;
    const key = target === 'profile' ? 'profileOpen' : 'catalogOpen';
    const nextOpen = !current[key];
    // 左栏两大区块默认互斥展开：点开其中一项时自动收起另一项，避免窄栏上下互抢高度。
    const leftSections = nextOpen
      ? { profileOpen: target === 'profile', catalogOpen: target === 'catalog' }
      : { ...current, [key]: false };
    safeSetItem(LEFT_SECTIONS_KEY, JSON.stringify(leftSections)); set({ leftSections });
  },
  toggleArtifactCollapsed: () => get().toggleRightPanel(),
  setRailCollapsed: (collapsed) => get().setLeftRailOpen(!collapsed),
  toggleRail: () => get().toggleLeftRail(),

  setFoldedSplit: (split) => {
    const c = Number(split?.center);
    const a = Number(split?.artifact);
    if (!Number.isFinite(c) || !Number.isFinite(a) || c <= 0 || a <= 0) return;
    const safe: FoldedSplit = { center: c, artifact: a };
    safeSetItem(RAIL_FOLD_KEY, JSON.stringify({ collapsed: get().railCollapsed, split: safe }));
    set({ foldedSplit: safe });
  },

  // ---------------- R3-5：右栏就地双模式 ----------------

  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  pushConsultMessage: (msg) => set((st) => ({ consultMessages: [...st.consultMessages, msg] })),
  setConsultState: (consultState) => set({ consultState }),
  resetConsult: () => set({ consultMessages: [], consultState: 'idle' }),

  // 设置中心状态
  isSettingsOpen: false,
  openSettings: () => set({ isSettingsOpen: true }),
  closeSettings: () => set({ isSettingsOpen: false }),

})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
