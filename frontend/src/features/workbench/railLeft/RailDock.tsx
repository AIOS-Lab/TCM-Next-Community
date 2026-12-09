import React from 'react';
import { PanelLeftOpen, Plus, User, Leaf, ShieldAlert } from 'lucide-react';
import type { Phase } from '../../../store/useWorkbenchStore';

/** 档案行首状态图标：未存档用时钟，已存档用归档盒与对勾。
 *  颜色之外的语义由 aria-label 与 title 同时承担，不依赖单一视觉通道。 */
export function ArchiveStateIcon({ state, description }: { state: 'unfinished' | 'archived'; description: string }) {
  const tone = state === 'archived' ? 'var(--accent)' : 'var(--gold)';
  return (
    <span
      title={description}
      aria-label={description}
      style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, color: tone }}
    >
      <svg
        viewBox="0 0 24 24"
        width={14}
        height={14}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {state === 'archived' ? (
          <>
            <path d="M4 8.5h16v11H4z" />
            <path d="M3 4.5h18v4H3z" />
            <path d="m8.5 13.5 2.2 2.2 4.8-5" />
          </>
        ) : (
          <>
            <circle cx="12" cy="12" r="8.5" />
            <path d="M12 7.5V12l3 2" />
          </>
        )}
      </svg>
    </span>
  );
}

/** 波次三（重构计划 §9.2/§12）：图标坞槽位。48×48 最小热区、SVG 图标居中、
 *  title 与 aria-label 同源（悬停与键盘聚焦都给出名称）、选中态以 aria-current 表达。
 *  零 emoji，一律 lucide SVG。 */
function DockSlot({ testid, label, onClick, selected, emphasis, danger, children }: {
  testid: string; label: string; onClick: () => void; selected?: boolean; emphasis?: boolean;
  danger?: boolean; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testid}
      title={label}
      aria-label={label}
      aria-current={selected ? 'page' : undefined}
      onClick={onClick}
      data-emphasis={emphasis || undefined}
      data-danger={danger || undefined}
      className="wb-dock-slot"
    >
      {children}
    </button>
  );
}

export function RailDock({ railRef, railIconBarPx, setRailCollapsed, patientPopoverOpen, catalogOpen, phase, expandDockTo }: {
  railRef: React.Ref<HTMLDivElement>;
  railIconBarPx: number;
  setRailCollapsed: (collapsed: boolean) => void;
  patientPopoverOpen: boolean;
  catalogOpen: boolean;
  phase: Phase;
  expandDockTo: (card: 'profile' | 'catalog' | 'safety') => void;
}) {
  return (
    <div
      ref={railRef}
      data-testid="rail-icon-bar"
      data-rail-icon-bar-px={railIconBarPx}
      role="navigation"
      aria-label="工作台导航坞"
      style={{
        width: `${railIconBarPx}px`,
        backgroundColor: 'var(--bg-panel)',
        borderRight: '0.5px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 'var(--s-1)',
        paddingTop: 'var(--s-2)',
        paddingBottom: 'var(--s-2)',
        userSelect: 'none',
      }}
    >
      <DockSlot testid="rail-expand" label="展开导航面板" onClick={() => setRailCollapsed(false)}>
        <PanelLeftOpen size={18} />
      </DockSlot>
      <DockSlot
        testid="dock-new-profile"
        label="新建健康档案"
        emphasis
        onClick={() => window.dispatchEvent(new Event('tcm-profile-create-requested'))}
      >
        <Plus size={18} />
      </DockSlot>
      <DockSlot testid="dock-profile" label="健康档案中心" selected={patientPopoverOpen} onClick={() => expandDockTo('profile')}>
        <User size={18} />
      </DockSlot>
      <DockSlot testid="dock-catalog" label="专科辨证分类" selected={catalogOpen} onClick={() => expandDockTo('catalog')}>
        <Leaf size={18} />
      </DockSlot>
      {/* 系统设置只保留在顶栏工具区，左栏不再重复占位 */}
      {/* 危急提醒：底部固定红标（marginTop:auto 推到底） */}
      <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'var(--s-1)' }}>
        <DockSlot testid="dock-safety" label="危急提醒" danger selected={phase === 'hard_stop'} onClick={() => expandDockTo('safety')}>
          <ShieldAlert size={18} />
        </DockSlot>
      </div>
    </div>
  );
}
