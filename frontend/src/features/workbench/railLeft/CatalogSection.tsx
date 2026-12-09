import React from 'react';
import { ChevronDown, Leaf, ShieldAlert, Wind } from 'lucide-react';
import type { WorkbenchState } from '../../../store/useWorkbenchStore';
import type { ClinicalEntryGroup } from '../diseaseCatalog';
import { ICON_MAP, type EntryTab } from './entryTab';

export function CatalogSection({
  catalogOpen,
  toggleLeftSection,
  entryTab,
  handleSwitchTab,
  normalGroups,
  activeGroupId,
  setProfileDrawerMode,
  openLeftSection,
  setActiveGroupId,
  safetyGroup,
}: {
  catalogOpen: boolean;
  toggleLeftSection: WorkbenchState['toggleLeftSection'];
  entryTab: EntryTab;
  handleSwitchTab: (tab: EntryTab) => void;
  normalGroups: ClinicalEntryGroup[];
  activeGroupId: string | null;
  setProfileDrawerMode: (mode: null) => void;
  openLeftSection: WorkbenchState['openLeftSection'];
  setActiveGroupId: React.Dispatch<React.SetStateAction<string | null>>;
  safetyGroup: ClinicalEntryGroup | undefined;
}) {
  return (
    <>
      {/* 中部：中医专科辨证目录手风琴卡片（重构计划 §3.2/§9.2，默认展开，内联零遮挡） */}
      <div
        data-testid="catalog-section"
        data-collapsed={catalogOpen ? 'false' : 'true'}
        className="wb-catalog-section"
      >
        <button
          type="button"
          data-testid="catalog-accordion-toggle"
          aria-expanded={catalogOpen}
          aria-controls="catalog-accordion-panel"
          onClick={() => toggleLeftSection('catalog')}
          className="wb-rail-section-btn"
        >
          <Leaf size={15} style={{ flexShrink: 0, color: 'var(--accent)' }} />
          <span className="rail-section-title">中医专科辨证目录</span>
          <ChevronDown size={14} style={{ flexShrink: 0, transform: catalogOpen ? 'rotate(180deg)' : 'none', transition: 'var(--t)' }} />
        </button>
        {catalogOpen && (
        <div id="catalog-accordion-panel" data-testid="catalog-accordion-panel" className="wb-catalog-panel">
        <div
          role="tablist"
          aria-label="入口分类模式"
          className="wb-catalog-tabs"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              handleSwitchTab(entryTab === 'classic' ? 'lifestyle' : 'classic');
            } else if (e.key === 'Home') {
              e.preventDefault();
              handleSwitchTab('classic');
            } else if (e.key === 'End') {
              e.preventDefault();
              handleSwitchTab('lifestyle');
            }
          }}
        >
          <button
            type="button"
            role="tab"
            data-testid="tab-entry-classic"
            aria-selected={entryTab === 'classic'}
            tabIndex={entryTab === 'classic' ? 0 : -1}
            onClick={() => handleSwitchTab('classic')}
            className="wb-catalog-tab"
          >
            传统全科
          </button>
          <button
            type="button"
            role="tab"
            data-testid="tab-entry-lifestyle"
            aria-selected={entryTab === 'lifestyle'}
            tabIndex={entryTab === 'lifestyle' ? 0 : -1}
            onClick={() => handleSwitchTab('lifestyle')}
            className="wb-catalog-tab"
          >
            现代调理
          </button>
        </div>
        {normalGroups.map((g: ClinicalEntryGroup) => {
          const Icon = ICON_MAP[g.iconToken] || Wind;
          const isActive = activeGroupId === g.groupId;
          return (
            <div
              key={g.groupId}
              data-testid="entry-group"
              data-group-id={g.groupId}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => { setProfileDrawerMode(null); openLeftSection('catalog'); setActiveGroupId((prev) => prev === g.groupId ? null : g.groupId); }}
              className="wb-catalog-item"
            >
              <Icon size={15} color={isActive ? 'var(--accent)' : 'var(--text-muted)'} style={{ flexShrink: 0 }} />
              <div className="wb-catalog-item-text">
                <span className="wb-catalog-item-title">{g.label}</span>
                {g.subtitle && entryTab === 'lifestyle' && (
                  <span className="wb-catalog-item-sub">
                    {g.subtitle}
                  </span>
                )}
              </div>
            </div>
          );
        })}
        </div>
        )}
      </div>

      {/* 底部独立安全专席：危急重症 */}
      {safetyGroup && (
        <div className="wb-rail-safety-dock">
          <button
            type="button"
            className="rail-safety-entry"
            aria-expanded={catalogOpen && activeGroupId === safetyGroup.groupId}
            onClick={() => { setProfileDrawerMode(null); openLeftSection('catalog'); setActiveGroupId((prev) => prev === safetyGroup.groupId ? null : safetyGroup.groupId); }}
          >
            <ShieldAlert size={15} />
            <span>{safetyGroup.label}</span>
          </button>
        </div>
      )}
    </>
  );
}
