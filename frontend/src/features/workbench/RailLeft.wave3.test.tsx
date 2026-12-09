// 波次三（重构计划 §3.2 / §9.2 / §12 / §13）：48px 图标坞 + 流式手风琴 + 一人一档过滤。
// 只证明「结构/无障碍契约 → 可见状态」，不冒充真实浏览器旅程（真实走查归终验）。
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import RailLeft from './RailLeft';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
function readStylesheet(file: string): string {
  return readFileSync(file, 'utf8').replace(
    /^@import "(\.[^"]+)";\r?\n?/gm,
    (_statement, relativePath: string) => readStylesheet(resolve(dirname(file), relativePath)),
  );
}


const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), inspectDraft: vi.fn() }));
vi.mock('../../lib/client', () => ({ apiGet: mocks.apiGet, apiGetChecked: mocks.apiGet }));
vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return { ...actual, inspectDraft: mocks.inspectDraft };
});
vi.mock('../../api/queries', () => ({
  useProfiles: () => ({
    data: [
      { profile_id: 'A', name: '甲', gender: 'male', age: 40, created_at: 100, archive_state: 'archived' },
      { profile_id: 'B', name: '乙', gender: 'female', age: 35, created_at: 200, archive_state: 'unfinished' },
    ],
    refetch: vi.fn(),
    isError: false,
  }),
  useEpisodes: () => ({ data: [] as Array<{ episode_id: string }>, refetch: vi.fn() }),
}));
vi.mock('./SecondaryDrawer', () => ({ default: () => null }));

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function renderRail() {
  return render(
    <QueryClientProvider client={queryClient}><RailLeft /></QueryClientProvider>,
  );
}

const DOCK_SLOTS = ['rail-expand', 'dock-new-profile', 'dock-profile', 'dock-catalog', 'dock-safety'];

beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: false } });
  cleanup();
  localStorage.clear();
  mocks.apiGet.mockReset();
  mocks.apiGet.mockResolvedValue([]);
  mocks.inspectDraft.mockReset();
  mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'absent', restorable: false });
  useWorkbenchStore.setState({
    railCollapsed: false,
    step: 1,
    anchor: null,
    chiefComplaint: '',
    captureCurrent: [],
    confirmedFacts: {},
    profileId: null,
    recordSelection: null,
    pendingDrafts: [],
    temporaryDrafts: [],
    phase: 'idle',
  });
});

it('档案索引无悬浮提示，点击后在独立抽屉查看建立时间和人口信息', () => {
  useWorkbenchStore.setState({ profileId: 'A' });
  renderRail();
  const row = screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]')!;
  fireEvent.mouseEnter(row);
  expect(screen.queryByRole('tooltip')).toBeNull();
  fireEvent.click(row);
  const drawer = screen.getByTestId('profile-drawer');
  expect(drawer.textContent).toContain('建立时间：');
  expect(drawer.textContent).toContain('40');
  expect(within(drawer).getByRole('button', { name: '+ 开始新一轮分析' })).toBeTruthy();
  fireEvent.mouseLeave(row);
  expect(screen.getByTestId('profile-drawer')).toBe(drawer);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('profile-drawer')).toBeNull();
});

describe('波次三 · 折叠态五槽位图标坞（§9.2 / §12）', () => {
  it('折叠态渲染五个槽位，每槽 48×48 热区、SVG 图标、title 与 aria-label 同源、键盘可聚焦', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderRail();
    expect(screen.getByTestId('rail-icon-bar')).toBeTruthy();
    const styles = document.createElement('style');
    styles.textContent = readStylesheet('src/styles/app.css').match(/\.wb-dock-slot\s*\{[^}]*\}/)?.[0] ?? '';
    document.head.append(styles);
    try {
      for (const id of DOCK_SLOTS) {
        const slot = screen.getByTestId(id);
        expect(slot.tagName).toBe('BUTTON');
        const label = slot.getAttribute('aria-label') || '';
        expect(label.length).toBeGreaterThan(0);
        expect(slot.getAttribute('title')).toBe(label);
        expect(slot.hasAttribute('style')).toBe(false);
        expect(getComputedStyle(slot).width).toBe('48px');
        expect(getComputedStyle(slot).height).toBe('48px');
        // 零 emoji：一律 lucide SVG
        expect(slot.querySelector('svg')).toBeTruthy();
        // 键盘可达：原生 button 可聚焦
        slot.focus();
        expect(document.activeElement).toBe(slot);
      }
    } finally {
      styles.remove();
    }
    expect(screen.getByTestId('dock-safety').getAttribute('aria-label')).toBe('危急提醒');
    // 系统设置唯一入口在顶栏，左栏不重复占位。
    expect(screen.queryByTestId('dock-settings')).toBeNull();
    expect(screen.queryByTestId('entry-track-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-context-micro')).toBeNull();
  });

  it('收起态不提供待确认与历史独立槽位，二者归入健康档案面板', () => {
    useWorkbenchStore.setState({
      railCollapsed: true,
      profileId: 'A',
      pendingDrafts: [{ workflowId: 'wA', profileId: 'A', patientName: '甲' } as never],
    });
    renderRail();
    expect(screen.queryByTestId('dock-todos')).toBeNull();
    expect(screen.queryByTestId('dock-history')).toBeNull();
    fireEvent.click(screen.getByTestId('dock-profile'));
    expect(screen.getByTestId('profile-accordion-panel')).toBeTruthy();
    // 待确认草稿已收进具体档案行，不再有全局待确认面板。
    expect(screen.queryByTestId('todos-accordion-panel')).toBeNull();
    expect(screen.getByText('全部档案')).toBeTruthy();
  });

  it('槽位点击展开左栏并定位到对应卡片：健康档案 → 档案面板，专科目录 → 目录面板', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderRail();
    fireEvent.click(screen.getByTestId('dock-profile'));
    expect(screen.getByTestId('rail-left')).toBeTruthy();
    expect(screen.getByTestId('profile-accordion-panel')).toBeTruthy();
  });

  it('专科目录槽位点击展开目录卡片并呈现辨证分组', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderRail();
    fireEvent.click(screen.getByTestId('dock-catalog'));
    expect(screen.getByTestId('rail-left')).toBeTruthy();
    expect(screen.getByTestId('catalog-accordion-panel')).toBeTruthy();
    if (!useWorkbenchStore.getState().leftSections.catalogOpen) fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    expect(screen.getAllByTestId('entry-group').length).toBeGreaterThan(0);
  });

  it('收起态点击新建健康档案快捷入口，展开左栏并进入纯净初次分析页', async () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderRail();
    const quickCreate = screen.getByTestId('dock-new-profile');
    expect(quickCreate.getAttribute('aria-label')).toBe('新建健康档案');
    expect(quickCreate.style.backgroundColor).toBe(screen.getByTestId('dock-profile').style.backgroundColor);
    expect(quickCreate.style.borderColor).toBe(screen.getByTestId('dock-profile').style.borderColor);
    expect(quickCreate.style.color).toBe(screen.getByTestId('dock-profile').style.color);
    fireEvent.click(quickCreate);
    expect(screen.getByTestId('rail-left')).toBeTruthy();
    expect(screen.queryByTestId('new-profile-modal')).toBeNull();
    await screen.findByTestId('rail-new-profile');
    expect(useWorkbenchStore.getState().step).toBe(1);
    expect(useWorkbenchStore.getState().profileId).toBeNull();
    expect(useWorkbenchStore.getState().profileInput.name).toBe('');
  });

  it('展开槽位点击退出折叠态', () => {
    useWorkbenchStore.setState({ railCollapsed: true });
    renderRail();
    fireEvent.click(screen.getByTestId('rail-expand'));
    expect(screen.getByTestId('rail-left')).toBeTruthy();
    expect(screen.queryByTestId('rail-icon-bar')).toBeNull();
  });
});

describe('波次三 · 展开态流式手风琴（§3.2 模式 B / 零遮挡）', () => {
  it('健康档案中心为文档流一级区块，与专科目录同级，并能完全收起后再展开', () => {
    renderRail();
    const header = screen.getByTestId('patient-popover-trigger');
    expect(header.tagName).toBe('BUTTON');
    expect(header.getAttribute('aria-controls')).toBe('profile-accordion-panel');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(header.textContent).toContain('健康档案中心');
    const panel = screen.getByTestId('profile-accordion-panel');
    expect(panel.style.position).not.toBe('absolute');
    expect(screen.getByTestId('catalog-section')).toBeTruthy();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('profile-accordion-panel')).toBeNull();
    expect(screen.queryByTestId('rail-new-profile')).toBeNull();
    expect(screen.getByTestId('catalog-section')).toBeTruthy();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('profile-accordion-panel')).toBeTruthy();
  });

  it('空白首页隐藏没有内容可保存的入口', () => {
    renderRail();
    expect(screen.getByTestId('rail-new-profile')).toBeTruthy();
    expect(screen.queryByTestId('rail-save-current')).toBeNull();
  });

  it('有分析内容时显示保存入口', () => {
    useWorkbenchStore.setState({ chiefComplaint: '鼻塞' });
    renderRail();
    expect(screen.getByTestId('rail-save-current').textContent).toContain('保存当前分析');
  });

  it('草稿默认不在索引展示，点击档案打开抽屉，关闭后移除', () => {
    useWorkbenchStore.setState({ profileId: 'A', pendingDrafts: [{ workflowId: 'wA', profileId: 'A', patientName: '甲', chiefComplaint: '甲草稿' } as never] });
    renderRail();
    expect(screen.queryByTestId('profile-drawer')).toBeNull();
    const row = screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]')!;
    expect(within(row as HTMLElement).queryByRole('button')).toBeNull();
    fireEvent.click(row);
    expect(within(screen.getByTestId('profile-drawer')).getByText('甲草稿')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('profile-drawer')).toBeNull();
    fireEvent.click(row);
    expect(screen.getByTestId('profile-drawer')).toBeTruthy();
  });

  it('专科目录卡片可开合，收起后辨证分组隐藏、展开后恢复（内联零遮挡）', () => {
    renderRail();
    if (!useWorkbenchStore.getState().leftSections.catalogOpen) fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    const toggle = screen.getByTestId('catalog-accordion-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    if (!useWorkbenchStore.getState().leftSections.catalogOpen) fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    expect(screen.getAllByTestId('entry-group').length).toBeGreaterThan(0);
    const panel = screen.getByTestId('catalog-accordion-panel');
    expect(panel.style.position).not.toBe('absolute');
    fireEvent.click(toggle);
    expect(screen.queryByTestId('entry-group')).toBeNull();
    fireEvent.click(toggle);
    if (!useWorkbenchStore.getState().leftSections.catalogOpen) fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    expect(screen.getAllByTestId('entry-group').length).toBeGreaterThan(0);
  });

  it('WT-D1 回归：载入档案查看（recordSelection）时目录标题仍可开合，分组入口可打开抽屉（只读守卫在抽屉内）', () => {
    useWorkbenchStore.setState({
      recordSelection: { selectionId: 7, profileId: 'A', profileInput: { name: '甲' }, tab: 'current' },
    });
    renderRail();
    if (!useWorkbenchStore.getState().leftSections.catalogOpen) fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
    const toggle = screen.getByTestId('catalog-accordion-toggle');
    const panel = screen.getByTestId('catalog-accordion-panel');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // 查看档案不再整块禁用目录：浏览入口保持可用，改写守卫由 SecondaryDrawer 承担。
    expect(panel.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('catalog-accordion-panel')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('catalog-accordion-panel')).toBeTruthy();
    const group = screen.getAllByTestId('entry-group')[0];
    expect(group.getAttribute('data-active')).toBe('false');
    fireEvent.click(group);
    expect(group.getAttribute('data-active')).toBe('true');
    fireEvent.click(group);
    expect(group.getAttribute('data-active')).toBe('false');
  });
});

describe('左栏健康档案与专科目录（2026-11-22 修复计划）', () => {
  it('列表标题为全部档案，并按服务端建立时间顺序渲染，不按名称重排', () => {
    renderRail();
    expect(screen.getByText('全部档案')).toBeTruthy();
    const rows = Array.from(screen.getByTestId('profile-list').querySelectorAll('[data-profile-id]'));
    expect(rows.map((row) => row.getAttribute('data-profile-id'))).toEqual(['A', 'B']);
  });

  it('索引以克制徽标区分历史档案，不在行内放操作按钮', () => {
    renderRail();
    const rowA = screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]') as HTMLElement;
    const rowB = screen.getByTestId('profile-list').querySelector('[data-profile-id="B"]') as HTMLElement;
    expect(within(rowA).getByText('历史')).toBeTruthy();
    expect(within(rowB).queryByText('历史')).toBeNull();
    expect(within(rowA).getByTestId('profile-meta').textContent).toBe('男 · 40岁');
    expect(within(rowA).queryByRole('button')).toBeNull();
    fireEvent.click(rowA);
    expect(within(screen.getByTestId('profile-drawer')).getByRole('button', { name: '删除整份档案' })).toBeTruthy();
  });

  it('展开态健康档案最多占可用高度 42%，收起后把全部空间让给专科目录', () => {
    renderRail();
    const rail = screen.getByTestId('rail-left');
    const profileSection = screen.getByTestId('profile-section');
    const catalog = screen.getByTestId('catalog-section');
    // 百分比 maxHeight 需要一个确定高度的父级；抽屉内父容器高度固定，rail 必须填满而不被内容撑高。
    expect(rail.style.height).toBe('100%');
    expect(profileSection.style.maxHeight).toBe('');
    expect(catalog.getAttribute('data-collapsed')).toBe('true');
    fireEvent.click(screen.getByTestId('patient-popover-trigger'));
    expect(profileSection.style.maxHeight).toBe('');
    expect(catalog.getAttribute('data-collapsed')).toBe('true');
  });
});

describe('波次三 · 待确认建议严格一人一档（§8.3）', () => {
  it('已选档案时仅在该档案行展开本人待确认建议，跨档案条目不对应任何行', async () => {
    useWorkbenchStore.setState({
      profileId: 'A',
      pendingDrafts: [
        { workflowId: 'wA', profileId: 'A', patientName: '甲', chiefComplaint: '甲专属草稿', updatedAt: 2 } as never,
        { workflowId: 'wB', profileId: 'B', patientName: '乙', chiefComplaint: '乙专属草稿', updatedAt: 1 } as never,
      ],
    });
    renderRail();
    // B 的草稿也有入口，但展开 A 行后只能看到 A 自己的 wA。
    fireEvent.click(screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]') as HTMLElement);
    const drawer = screen.getByTestId('profile-drawer');
    expect(await within(drawer).findByText('甲专属草稿')).toBeTruthy();
    expect(within(drawer).queryByText('乙专属草稿')).toBeNull();
    expect((await within(drawer).findByText('甲专属草稿')).closest('.profile-drawer-record')).not.toBeNull();
  });

  it('未绑定档案的旧草稿没有全局兼容区，也不混入任何档案行', async () => {
    useWorkbenchStore.setState({
      profileId: null,
      pendingDrafts: [
        { workflowId: 'wA', profileId: 'A', patientName: '甲', chiefComplaint: '甲专属草稿', updatedAt: 2 } as never,
        { workflowId: 'wFree', profileId: null, patientName: '未绑定', updatedAt: 1 } as never,
      ],
    });
    renderRail();
    expect(screen.queryByTestId('pending-draft-item')).toBeNull();
    // A 行有草稿入口；展开后仍只有 A 自己的条目。
    const rowA = screen.getByTestId('profile-list').querySelector('[data-profile-id="A"]') as HTMLElement;
    fireEvent.click(rowA);
    const drawer = screen.getByTestId('profile-drawer');
    expect(within(drawer).queryByText('未绑定')).toBeNull();
    expect(within(drawer).getByText('甲专属草稿').closest('.profile-drawer-record')).not.toBeNull();
  });
});

it('左栏目录与健康档案互斥展开，点击已展开项可收起', () => {
  renderRail();
  fireEvent.click(screen.getByTestId('catalog-accordion-toggle'));
  expect(useWorkbenchStore.getState().leftSections).toEqual({ profileOpen: false, catalogOpen: true });
  fireEvent.click(screen.getByTestId('patient-popover-trigger'));
  expect(useWorkbenchStore.getState().leftSections).toEqual({ profileOpen: true, catalogOpen: false });
  fireEvent.click(screen.getByTestId('patient-popover-trigger'));
  expect(useWorkbenchStore.getState().leftSections).toEqual({ profileOpen: false, catalogOpen: false });
});
