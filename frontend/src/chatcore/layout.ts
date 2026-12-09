import { useCallback, useEffect, useMemo, useState } from 'react';
import { useWorkbenchStore } from '../store/useWorkbenchStore';

export const CHATCORE_RAIL_KEY = 'tcm-next.chatcore.rail.v1';
export const CHATCORE_SPLIT_KEY = 'tcm-next.chatcore.split.v1';

/** 布局默认值与兜底值（唯一事实源对齐 config/clinical/genui-runtime.json） */
export const CHATCORE_LAYOUT = {
  railDefaultPx: 236,
  railMinPx: 180,
  railMaxPx: 320,
  railPx: 236, // 兼容历史引用
  centerMinPx: 520,
  artifactMinPx: 320,
  artifactMaxPx: 520,
  handlePx: 4,
  splitterPx: 4,
  weightMin: 3,
  weightMax: 7,
  defaultCenterWeight: 6,
  keyboardStep: 0.5,
  keyboardStepPx: 10,
} as const;

export interface ChatCoreRailPayload {
  schema_version: 1;
  rail_px: number;
  updated_at: number;
}

export interface ChatCoreSplitPayload {
  schema_version: 1;
  center_weight: number;
  updated_at: number;
}

export interface ChatCoreLayoutConfig {
  railDefaultPx: number;
  railMinPx: number;
  railMaxPx: number;
  handlePx: number;
  centerMinPx: number;
  artifactMinPx: number;
  artifactMaxPx: number;
  splitterPx: number;
  weightMin: number;
  weightMax: number;
  defaultCenterWeight: number;
  keyboardStep: number;
  keyboardStepPx: number;
}

export interface ChatCoreLayoutMetrics {
  viewportWidth: number;
  railWidth: number;
  railCollapsed: boolean;
  centerWidth: number;
  artifactWidth: number;
  artifactCollapsed: boolean;
}

function storageOrNull(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getChatCoreLayoutConfig(override?: Partial<ChatCoreLayoutConfig>): ChatCoreLayoutConfig {
  let storeConfig;
  try {
    storeConfig = useWorkbenchStore?.getState?.()?.layoutConfig;
  } catch {
    // Vitest 或单测无 store 场景
  }

  // 运行时配置是事实源；缺失、NaN、非正数或 min/max 关系非法时确定性地回退，
  // 不让非法配置把 rail 宽度算成 NaN 或越界。
  const positive = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  const firstPositive = (values: unknown[], fallback: number): number => {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    }
    return fallback;
  };

  const minRaw = firstPositive(
    [override?.railMinPx, storeConfig?.railMinPx],
    CHATCORE_LAYOUT.railMinPx,
  );
  const maxRaw = firstPositive(
    [override?.railMaxPx, storeConfig?.railMaxPx],
    CHATCORE_LAYOUT.railMaxPx,
  );
  const railMinPx = Math.min(minRaw, maxRaw);
  const railMaxPx = Math.max(minRaw, maxRaw);
  const railDefaultPx = Math.min(
    railMaxPx,
    Math.max(
      railMinPx,
      firstPositive([override?.railDefaultPx, storeConfig?.railDefaultPx], CHATCORE_LAYOUT.railDefaultPx),
    ),
  );
  const handlePx = firstPositive(
    [override?.handlePx, storeConfig?.handlePx],
    CHATCORE_LAYOUT.handlePx,
  );
  const artifactMinPx = firstPositive(
    [override?.artifactMinPx, storeConfig?.artifactMinPx],
    CHATCORE_LAYOUT.artifactMinPx,
  );
  const artifactMaxPx = Math.max(
    artifactMinPx,
    firstPositive([override?.artifactMaxPx, storeConfig?.artifactMaxPx], CHATCORE_LAYOUT.artifactMaxPx),
  );

  return {
    railDefaultPx,
    railMinPx,
    railMaxPx,
    handlePx,
    centerMinPx: positive(override?.centerMinPx, CHATCORE_LAYOUT.centerMinPx),
    artifactMinPx,
    artifactMaxPx,
    splitterPx: firstPositive(
      [override?.splitterPx, storeConfig?.handlePx],
      CHATCORE_LAYOUT.splitterPx,
    ),
    weightMin: firstPositive([override?.weightMin], CHATCORE_LAYOUT.weightMin),
    weightMax: Math.max(
      firstPositive([override?.weightMin], CHATCORE_LAYOUT.weightMin),
      firstPositive([override?.weightMax], CHATCORE_LAYOUT.weightMax),
    ),
    defaultCenterWeight: Math.min(
      firstPositive([override?.weightMax], CHATCORE_LAYOUT.weightMax),
      Math.max(
        firstPositive([override?.weightMin], CHATCORE_LAYOUT.weightMin),
        firstPositive([override?.defaultCenterWeight], CHATCORE_LAYOUT.defaultCenterWeight),
      ),
    ),
    keyboardStep: positive(override?.keyboardStep, CHATCORE_LAYOUT.keyboardStep),
    keyboardStepPx: positive(override?.keyboardStepPx, CHATCORE_LAYOUT.keyboardStepPx),
  };
}

export function clampRailWidth(value: number, config: ChatCoreLayoutConfig = getChatCoreLayoutConfig()): number {
  if (!Number.isFinite(value)) return config.railDefaultPx;
  return Math.min(config.railMaxPx, Math.max(config.railMinPx, Math.round(value)));
}

export function clampCenterWeight(value: number, config: ChatCoreLayoutConfig = getChatCoreLayoutConfig()): number {
  if (!Number.isFinite(value)) return config.defaultCenterWeight;
  return Math.min(
    config.weightMax,
    Math.max(config.weightMin, Math.round(value * 2) / 2),
  );
}

export function readChatCoreRail(
  storage: Storage | null = storageOrNull(),
  config: ChatCoreLayoutConfig = getChatCoreLayoutConfig(),
): number {
  if (!storage) return config.railDefaultPx;
  try {
    const raw = storage.getItem(CHATCORE_RAIL_KEY);
    if (!raw) return config.railDefaultPx;
    const parsed = JSON.parse(raw) as Partial<ChatCoreRailPayload>;
    if (parsed.schema_version !== 1 || typeof parsed.rail_px !== 'number') {
      return config.railDefaultPx;
    }
    return clampRailWidth(parsed.rail_px, config);
  } catch {
    return config.railDefaultPx;
  }
}

export function writeChatCoreRail(
  railPx: number,
  storage: Storage | null = storageOrNull(),
  now = Date.now(),
  config: ChatCoreLayoutConfig = getChatCoreLayoutConfig(),
): void {
  if (!storage) return;
  const payload: ChatCoreRailPayload = {
    schema_version: 1,
    rail_px: clampRailWidth(railPx, config),
    updated_at: now,
  };
  try {
    storage.setItem(CHATCORE_RAIL_KEY, JSON.stringify(payload));
  } catch {
    // 界面偏好尽力持久化
  }
}

export function readChatCoreSplit(storage: Storage | null = storageOrNull()): number {
  if (!storage) return CHATCORE_LAYOUT.defaultCenterWeight;
  try {
    const raw = storage.getItem(CHATCORE_SPLIT_KEY);
    if (!raw) return CHATCORE_LAYOUT.defaultCenterWeight;
    const parsed = JSON.parse(raw) as Partial<ChatCoreSplitPayload>;
    if (parsed.schema_version !== 1 || typeof parsed.center_weight !== 'number') {
      return CHATCORE_LAYOUT.defaultCenterWeight;
    }
    return clampCenterWeight(parsed.center_weight);
  } catch {
    return CHATCORE_LAYOUT.defaultCenterWeight;
  }
}

export function writeChatCoreSplit(
  centerWeight: number,
  storage: Storage | null = storageOrNull(),
  now = Date.now(),
): void {
  if (!storage) return;
  const payload: ChatCoreSplitPayload = {
    schema_version: 1,
    center_weight: clampCenterWeight(centerWeight),
    updated_at: now,
  };
  try {
    storage.setItem(CHATCORE_SPLIT_KEY, JSON.stringify(payload));
  } catch {
    // UI preferences are best effort; memory state remains authoritative.
  }
}

export function calculateChatCoreLayout(
  viewportWidth: number,
  centerWeight: number,
  railPx?: number,
  config: ChatCoreLayoutConfig = getChatCoreLayoutConfig(),
): ChatCoreLayoutMetrics {
  const safeViewport = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0;
  const targetRail = clampRailWidth(railPx ?? config.railDefaultPx, config);
  const weight = clampCenterWeight(centerWeight, config);

  // 1. 三栏同时展开所需的绝对最小视口宽
  const totalMinForThreeColumns = targetRail + config.handlePx + config.centerMinPx + config.splitterPx + config.artifactMinPx;

  if (safeViewport < totalMinForThreeColumns) {
    // 循证内容栏退化收起为侧拉抽屉
    const availableForRailAndCenter = Math.max(0, safeViewport - config.handlePx);

    // 2. 窄视口规则：先保证中栏最低保证宽度，再收缩左栏；左栏低于最小保证宽度时折叠，全宽让渡中栏
    if (availableForRailAndCenter < targetRail + config.centerMinPx) {
      const allowedRail = availableForRailAndCenter - config.centerMinPx;
      if (allowedRail < config.railMinPx) {
        // 左栏折叠，中栏全宽，顶栏提供恢复抽屉入口 (FIX-05)
        return {
          viewportWidth: safeViewport,
          railWidth: 0,
          railCollapsed: true,
          centerWidth: Math.max(0, safeViewport),
          artifactWidth: 0,
          artifactCollapsed: true,
        };
      }
      return {
        viewportWidth: safeViewport,
        railWidth: allowedRail,
        railCollapsed: false,
        centerWidth: config.centerMinPx,
        artifactWidth: 0,
        artifactCollapsed: true,
      };
    }

    return {
      viewportWidth: safeViewport,
      railWidth: targetRail,
      railCollapsed: false,
      centerWidth: Math.max(config.centerMinPx, availableForRailAndCenter - targetRail),
      artifactWidth: 0,
      artifactCollapsed: true,
    };
  }

  // 3. 正常视口展开态
  const availableForCenterAndArtifact = safeViewport - targetRail - config.handlePx - config.splitterPx;
  const rawArtifact = availableForCenterAndArtifact * ((10 - weight) / 10);
  const artifactWidth = Math.min(
    config.artifactMaxPx,
    Math.max(config.artifactMinPx, rawArtifact),
  );
  const centerWidth = Math.max(
    config.centerMinPx,
    availableForCenterAndArtifact - artifactWidth,
  );

  return {
    viewportWidth: safeViewport,
    railWidth: targetRail,
    railCollapsed: false,
    centerWidth,
    artifactWidth,
    artifactCollapsed: false,
  };
}

export interface UseChatCoreLayoutResult {
  centerWeight: number;
  draftCenterWeight: number;
  setDraftCenterWeight: (value: number) => void;
  beginDraft: () => void;
  commitDraft: () => void;
  cancelDraft: () => void;
  resetCenterWeight: () => void;
  adjustBy: (delta: number) => void;

  railWidth: number;
  draftRailWidth: number;
  isDraggingRail: boolean;
  setDraftRailWidth: (value: number) => void;
  beginRailDraft: () => void;
  commitRailDraft: () => void;
  cancelRailDraft: () => void;
  resetRailWidth: () => void;
  adjustRailBy: (delta: number) => void;

  config: ChatCoreLayoutConfig;
  metrics: ChatCoreLayoutMetrics;
}

export function useChatCoreLayout(customConfig?: Partial<ChatCoreLayoutConfig>): UseChatCoreLayoutResult {
  // 响应式消费外部或 store 中的 layoutConfig (FIX-07)
  const storeLayoutConfig = useWorkbenchStore((s) => s.layoutConfig);
  const config = useMemo(
    () => getChatCoreLayoutConfig(customConfig ? { ...storeLayoutConfig, ...customConfig } : storeLayoutConfig),
    [storeLayoutConfig, customConfig]
  );

  const [centerWeight, setCenterWeight] = useState(() => readChatCoreSplit());
  const [draftCenterWeight, setDraftCenterWeightState] = useState(centerWeight);

  const [railWidth, setRailWidth] = useState(() => readChatCoreRail(storageOrNull(), config));
  const [draftRailWidth, setDraftRailWidthState] = useState(railWidth);
  const [isDraggingRail, setIsDraggingRail] = useState(false);

  const [viewportWidth, setViewportWidth] = useState(
    () => (typeof window === 'undefined' ? 1440 : window.innerWidth),
  );

  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // 直接进入 /chatcore 时运行时配置晚于首帧到达。配置变化后重新读取已持久化宽度，
  // 并夹紧到最新 min/max；否则界面会一直使用首帧兜底值，配置实际未生效 (FIX-07)。
  useEffect(() => {
    const nextRail = readChatCoreRail(storageOrNull(), config);
    setRailWidth(nextRail);
    setDraftRailWidthState(nextRail);
    setCenterWeight((current) => clampCenterWeight(current, config));
    setDraftCenterWeightState((current) => clampCenterWeight(current, config));
  }, [config]);

  // ---------------- 1. 中右 Splitter 事务 (FIX-04) ----------------

  const setDraftCenterWeight = useCallback((value: number) => {
    setDraftCenterWeightState(clampCenterWeight(value, config));
  }, [config]);

  const beginDraft = useCallback(() => {
    setDraftCenterWeightState(centerWeight);
  }, [centerWeight]);

  const commitDraft = useCallback(() => {
    const next = clampCenterWeight(draftCenterWeight, config);
    setCenterWeight(next);
    setDraftCenterWeightState(next);
    writeChatCoreSplit(next);
  }, [draftCenterWeight, config]);

  const cancelDraft = useCallback(() => {
    setDraftCenterWeightState(centerWeight);
  }, [centerWeight]);

  const resetCenterWeight = useCallback(() => {
    const def = config.defaultCenterWeight;
    setCenterWeight(def);
    setDraftCenterWeightState(def);
    writeChatCoreSplit(def);
  }, [config]);

  const adjustBy = useCallback((delta: number) => {
    setDraftCenterWeightState((current) => clampCenterWeight(current + delta, config));
  }, [config]);

  // ---------------- 2. 左栏 Rail 事务 (FIX-04) ----------------

  const setDraftRailWidth = useCallback((value: number) => {
    setDraftRailWidthState(clampRailWidth(value, config));
  }, [config]);

  const beginRailDraft = useCallback(() => {
    setIsDraggingRail(true);
    setDraftRailWidthState(railWidth);
  }, [railWidth]);

  const commitRailDraft = useCallback(() => {
    setIsDraggingRail(false);
    const next = clampRailWidth(draftRailWidth, config);
    setRailWidth(next);
    setDraftRailWidthState(next);
    writeChatCoreRail(next, storageOrNull(), Date.now(), config);
  }, [draftRailWidth, config]);

  const cancelRailDraft = useCallback(() => {
    setIsDraggingRail(false);
    // 关键修正：恢复到事务开始前的已提交基线，绝不写盘 (FIX-04)
    setDraftRailWidthState(railWidth);
  }, [railWidth]);

  const resetRailWidth = useCallback(() => {
    setIsDraggingRail(false);
    const def = config.railDefaultPx;
    setRailWidth(def);
    setDraftRailWidthState(def);
    writeChatCoreRail(def, storageOrNull(), Date.now(), config);
  }, [config]);

  const adjustRailBy = useCallback((delta: number) => {
    // 关键修正：键盘微调仅更新内存草稿，不写盘；Enter 提交，Escape 取消 (FIX-04)
    setDraftRailWidthState((current) => clampRailWidth(current + delta, config));
  }, [config]);

  return {
    centerWeight,
    draftCenterWeight,
    setDraftCenterWeight,
    beginDraft,
    commitDraft,
    cancelDraft,
    resetCenterWeight,
    adjustBy,

    railWidth,
    draftRailWidth,
    isDraggingRail,
    setDraftRailWidth,
    beginRailDraft,
    commitRailDraft,
    cancelRailDraft,
    resetRailWidth,
    adjustRailBy,

    config,
    metrics: useMemo(
      () => calculateChatCoreLayout(viewportWidth, draftCenterWeight, draftRailWidth, config),
      [viewportWidth, draftCenterWeight, draftRailWidth, config],
    ),
  };
}
