import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultPanelPreferences, getPanelStageGroup, useWorkbenchStore } from './useWorkbenchStore';
const store = () => useWorkbenchStore.getState();
beforeEach(() => {
  localStorage.clear();
  useWorkbenchStore.setState({ phase: 'idle', viewRoundIndex: null, recordSelection: null, panelPreferences: defaultPanelPreferences(), leftSections: { profileOpen: true, catalogOpen: false }, railCollapsed: false, artifactCollapsed: true, viewportWidth: 1920 });
});
describe('U1 布局偏好（纯单元）', () => {
  it.each([
    ['无缓存', null, null, { profileOpen: false, catalogOpen: true }],
    ['旧缓存', { profileOpen: true, catalogOpen: false }, null, { profileOpen: false, catalogOpen: true }],
    ['新缓存', null, { profileOpen: true, catalogOpen: true }, { profileOpen: true, catalogOpen: true }],
  ] as const)('%s时恢复左栏展开状态', async (_label, old, saved, expected) => {
    if (old) localStorage.setItem('tcm-next.leftSections.v1', JSON.stringify(old));
    if (saved) localStorage.setItem('tcm-next.leftSections.v2', JSON.stringify(saved));
    vi.resetModules();
    const fresh = await import('./useWorkbenchStore');
    expect(fresh.useWorkbenchStore.getState().leftSections).toEqual(expected);
  });
  it('采集步骤分别归组，所有结果及历史进入结论组', () => {
    expect(getPanelStageGroup(store())).toBe('intake');
    expect(getPanelStageGroup({ ...store(), step: 2 })).toBe('capture');
    expect(getPanelStageGroup({ ...store(), step: 3 })).toBe('conclusion');
    for (const phase of ['running', 'awaiting', 'hard_stop', 'closed'] as const) expect(getPanelStageGroup({ ...store(), phase })).toBe('conclusion');
    expect(getPanelStageGroup({ ...store(), viewRoundIndex: 0 })).toBe('conclusion');
    expect(getPanelStageGroup({ ...store(), recordSelection: {} as never })).toBe('conclusion');
  });
  it('手动开合只保存当前组，自动收敛不写偏好', () => {
    store().setRightPanelOpen(true);
    expect(store().panelPreferences.intake).toEqual({ leftOpen: true, rightOpen: true });
    useWorkbenchStore.setState({ phase: 'running' }); store().setLeftRailOpen(true);
    const saved = localStorage.getItem('tcm-next.panelPreferences.v2');
    store().convergeLayout(1440);
    expect(localStorage.getItem('tcm-next.panelPreferences.v2')).toBe(saved);
    expect(store().panelPreferences.intake.rightOpen).toBe(true);
    store().resetPanelPreferences(); expect(store().railCollapsed).toBe(true); expect(store().artifactCollapsed).toBe(false);
  });
  it('结果栏手调宽度刷新后保留，自动收敛不覆盖偏好', async () => {
    useWorkbenchStore.setState({ phase: 'awaiting', railCollapsed: true, artifactCollapsed: false });
    store().setArtifactWidth(775);
    store().setViewportWidth(1440);
    expect(localStorage.getItem('tcm-next.resultArtifactWidth')).toBe('775');
    vi.resetModules();
    const fresh = (await import('./useWorkbenchStore')).useWorkbenchStore;
    expect(fresh.getState().resultWidthOverride).toBe(775);
    fresh.setState({ phase: 'awaiting' });
    fresh.getState().resetPanelPreferences();
    expect(fresh.getState().resultWidthOverride).toBeNull();
    expect(localStorage.getItem('tcm-next.resultArtifactWidth')).toBeNull();
  });
  it('左栏两大区块互斥展开与持久化，点已展开项可单独收起', () => {
    store().openLeftSection('catalog');
    expect(store().leftSections).toEqual({ profileOpen: false, catalogOpen: true });
    expect(store().railCollapsed).toBe(false);
    store().toggleLeftSection('profile');
    expect(store().leftSections).toEqual({ profileOpen: true, catalogOpen: false });
    expect(JSON.parse(localStorage.getItem('tcm-next.leftSections.v2')!)).toEqual(store().leftSections);
    store().toggleLeftSection('profile');
    expect(store().leftSections).toEqual({ profileOpen: false, catalogOpen: false });
  });
});
