import { describe, expect, it, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useWorkbenchStore } from '../store/useWorkbenchStore';
import {
  calculateChatCoreLayout,
  clampCenterWeight,
  clampRailWidth,
  readChatCoreSplit,
  writeChatCoreSplit,
  readChatCoreRail,
  writeChatCoreRail,
  CHATCORE_RAIL_KEY,
  getChatCoreLayoutConfig,
  useChatCoreLayout,
} from './layout';

describe('ChatCore 独立中右布局与左栏宽度', () => {
  beforeEach(() => localStorage.clear());

  it('夹紧比例并按当前视口计算中右宽度', () => {
    expect(clampCenterWeight(1)).toBe(3);
    expect(clampCenterWeight(8)).toBe(7);
    const layout = calculateChatCoreLayout(1440, 6);
    expect(layout.artifactCollapsed).toBe(false);
    expect(layout.centerWidth).toBeGreaterThanOrEqual(520);
    expect(layout.artifactWidth).toBeGreaterThanOrEqual(320);
    expect(layout.artifactWidth).toBeLessThanOrEqual(640);
  });

  it('视口不足时进入可访问的右栏退化态', () => {
    const layout = calculateChatCoreLayout(900, 6);
    expect(layout.artifactCollapsed).toBe(true);
    expect(layout.artifactWidth).toBe(0);
    expect(layout.railWidth).toBeGreaterThanOrEqual(180);
    expect(layout.centerWidth).toBeGreaterThanOrEqual(520);
  });

  it('只持久化版本化无量纲比例，非法值回退默认值', () => {
    writeChatCoreSplit(5.5);
    expect(readChatCoreSplit()).toBe(5.5);
    localStorage.setItem('tcm-next.chatcore.split.v1', '{bad');
    expect(readChatCoreSplit()).toBe(6);
    localStorage.setItem('tcm-next.chatcore.split.v1', JSON.stringify({ schema_version: 9, center_weight: 3 }));
    expect(readChatCoreSplit()).toBe(6);
  });

  it('左栏宽度受配置范围夹紧（对齐 genui-runtime.json: 默认 236px，180~320px）', () => {
    const cfg = getChatCoreLayoutConfig();
    expect(cfg.railDefaultPx).toBe(260);
    expect(cfg.railMinPx).toBe(200);
    expect(cfg.railMaxPx).toBe(340);
    expect(clampRailWidth(100, cfg)).toBe(cfg.railMinPx);
    expect(clampRailWidth(500, cfg)).toBe(cfg.railMaxPx);
    expect(clampRailWidth(260.4, cfg)).toBe(260);
    expect(clampRailWidth(Number.NaN, cfg)).toBe(cfg.railDefaultPx);
  });

  it('真实消费外部或运行时配置而非写死常量 (FIX-07)', () => {
    const customCfg = getChatCoreLayoutConfig({
      railDefaultPx: 260,
      railMinPx: 200,
      railMaxPx: 310,
      handlePx: 6,
    });
    expect(clampRailWidth(150, customCfg)).toBe(200);
    expect(clampRailWidth(400, customCfg)).toBe(310);
    expect(clampRailWidth(Number.NaN, customCfg)).toBe(260);
    expect(customCfg.handlePx).toBe(6);
  });

  it('非法运行时配置回退为有限合法范围，不把宽度算成 NaN', () => {
    const invalidCfg = getChatCoreLayoutConfig({
      railDefaultPx: Number.NaN,
      railMinPx: -10,
      railMaxPx: Number.POSITIVE_INFINITY,
      handlePx: 0,
    });
    expect(Number.isFinite(invalidCfg.railDefaultPx)).toBe(true);
    expect(invalidCfg.railMinPx).toBeGreaterThan(0);
    expect(invalidCfg.railMaxPx).toBeGreaterThanOrEqual(invalidCfg.railMinPx);
    expect(invalidCfg.railDefaultPx).toBeGreaterThanOrEqual(invalidCfg.railMinPx);
    expect(invalidCfg.railDefaultPx).toBeLessThanOrEqual(invalidCfg.railMaxPx);
    expect(Number.isFinite(clampRailWidth(180, invalidCfg))).toBe(true);
  });

  it('持久化左栏宽度到独立键 tcm-next.chatcore.rail.v1，损坏数据安全回退', () => {
    writeChatCoreRail(280);
    expect(readChatCoreRail()).toBe(280);

    const stored = JSON.parse(localStorage.getItem(CHATCORE_RAIL_KEY) || '{}');
    expect(stored.schema_version).toBe(1);
    expect(stored.rail_px).toBe(280);
    expect(typeof stored.updated_at).toBe('number');

    localStorage.setItem(CHATCORE_RAIL_KEY, 'invalid json');
    expect(readChatCoreRail()).toBe(getChatCoreLayoutConfig().railDefaultPx);

    localStorage.setItem(CHATCORE_RAIL_KEY, JSON.stringify({ schema_version: 2, rail_px: 300 }));
    expect(readChatCoreRail()).toBe(getChatCoreLayoutConfig().railDefaultPx);
  });

  it('极窄视口下先保证中栏最低保证宽度，收缩左栏直至折叠，不允许横向滚动', () => {
    const cfg = getChatCoreLayoutConfig();
    // 视口 600px：右栏已收起，剩余空间 600 - 4 = 596px。
    // 中栏最小保证 520px，允许左栏分配 596 - 520 = 76px < railMinPx (180px)。
    // 触发左栏折叠 (railCollapsed=true, railWidth=0)，中栏占满视口。
    const layout = calculateChatCoreLayout(600, 6, 236, cfg);
    expect(layout.artifactCollapsed).toBe(true);
    expect(layout.railCollapsed).toBe(true);
    expect(layout.railWidth).toBe(0);
    expect(layout.centerWidth).toBe(600);
  });

  it('运行时配置晚于首帧到达时，宽度会按新事实源重新加载并夹紧 (FIX-07)', async () => {
    const base = {
      railDefaultPx: 236,
      railMinPx: 180,
      railMaxPx: 320,
      artifactDefaultPx: 400,
      artifactMinPx: 320,
      artifactMaxPx: 520,
      handlePx: 4,
      centerMinByStep: { 1: 480, 2: 560, 3: 480 },
      totalWidthConstraint: true,
      railIconBarPx: 56,
      foldedSplit: { center: 6, artifact: 4 },
    };
    useWorkbenchStore.setState({ layoutConfig: base });
    const { result } = renderHook(() => useChatCoreLayout());

    act(() => {
      useWorkbenchStore.setState({
        layoutConfig: {
          ...base,
          railDefaultPx: 260,
          railMinPx: 200,
          railMaxPx: 310,
        },
      });
    });

    await waitFor(() => expect(result.current.config.railMaxPx).toBe(310));
    expect(result.current.railWidth).toBe(260);
    expect(result.current.draftRailWidth).toBe(260);
  });

  it('中等窄视口下左栏收缩至安全值以保护中栏', () => {
    const cfg = getChatCoreLayoutConfig();
    // 视口 750px：右栏收起，剩余 750 - 4 = 746px。
    // 746 - 520 = 226px，介于 180 与 236 之间。
    // 左栏收缩到 226px，中栏保持 520px。
    const layout = calculateChatCoreLayout(750, 6, 260, cfg);
    expect(layout.artifactCollapsed).toBe(true);
    expect(layout.railCollapsed).toBe(false);
    expect(layout.railWidth).toBe(226);
    expect(layout.centerWidth).toBe(520);
  });
});
