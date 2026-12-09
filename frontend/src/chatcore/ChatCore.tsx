import React, { useEffect, useRef, useState } from 'react';
import ChatCoreTopbar from './ChatCoreTopbar';
import RailLeft from './RailLeft';
import CenterMain from './CenterMain';
import RightSide from './RightSide';
import { useChatCoreStore } from './store';
import SplitterHandle from './SplitterHandle';
import { useChatCoreLayout } from './layout';
import { useClinicalRuntime, toLayoutConfig } from '../api/queries';
import { useWorkbenchStore } from '../store/useWorkbenchStore';
import './chatcore.css';

export default function ChatCore() {
  const fetchSessions = useChatCoreStore((s) => s.fetchSessions);
  const layout = useChatCoreLayout();
  const [isRailDrawerOpen, setIsRailDrawerOpen] = useState(false);

  // 运行时布局配置加载（FIX-07：直接进入自由对话亦可取得统一配置）
  const { data: runtime } = useClinicalRuntime();
  const setLayoutConfig = useWorkbenchStore((s) => s.setLayoutConfig);

  useEffect(() => {
    if (runtime?.layout) {
      try {
        setLayoutConfig(toLayoutConfig(runtime));
      } catch {
        // 配置缺字段时保留既定默认值
      }
    }
  }, [runtime, setLayoutConfig]);

  useEffect(() => {
    fetchSessions();
  }, [fetchSessions]);

  // 视口变宽恢复时自动关闭抽屉
  useEffect(() => {
    if (!layout.metrics.railCollapsed) {
      setIsRailDrawerOpen(false);
    }
  }, [layout.metrics.railCollapsed]);

  // 抽屉打开时按 Escape 关闭，并在开关时归还/移入焦点 (FIX-05)
  const wasRailDrawerOpen = useRef(false);
  useEffect(() => {
    if (isRailDrawerOpen) {
      document.getElementById('chatcore-rail-left')?.focus();
    } else if (wasRailDrawerOpen.current) {
      document.querySelector<HTMLElement>('[data-testid="chatcore-rail-drawer-trigger"]')?.focus();
    }
    wasRailDrawerOpen.current = isRailDrawerOpen;
    if (!isRailDrawerOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsRailDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isRailDrawerOpen]);

  return (
    <div className="chatcore-container" data-testid="chatcore-page">
      <ChatCoreTopbar
        isRailCollapsed={layout.metrics.railCollapsed}
        isRailDrawerOpen={isRailDrawerOpen}
        onToggleRailDrawer={() => setIsRailDrawerOpen((v) => !v)}
      />
      <div
        className={`chatcore-body${layout.metrics.artifactCollapsed ? ' artifact-collapsed' : ''}${
          layout.metrics.railCollapsed ? ' rail-collapsed' : ''
        }${isRailDrawerOpen ? ' rail-drawer-open' : ''}`}
        style={{
          '--chatcore-center-width': `${layout.metrics.centerWidth}px`,
          '--chatcore-artifact-width': `${layout.metrics.artifactWidth}px`,
          '--chatcore-rail-width': `${layout.metrics.railWidth}px`,
          '--chatcore-handle-width': `${layout.config.handlePx}px`,
        } as React.CSSProperties}
      >
        <RailLeft
          onSessionSelected={() => {
            if (layout.metrics.railCollapsed) setIsRailDrawerOpen(false);
          }}
        />

        {isRailDrawerOpen && (
          <div
            className="chatcore-rail-drawer-backdrop"
            data-testid="chatcore-rail-drawer-backdrop"
            onClick={() => setIsRailDrawerOpen(false)}
            aria-hidden="true"
          />
        )}

        {!layout.metrics.railCollapsed && (
          <SplitterHandle
            testId="chatcore-rail-splitter"
            className={`chatcore-rail-splitter${layout.isDraggingRail ? ' dragging' : ''}`}
            ariaLabel="调整左侧栏宽度"
            value={layout.draftRailWidth}
            min={layout.config.railMinPx}
            max={layout.config.railMaxPx}
            step={layout.config.keyboardStepPx}
            ariaValueNow={layout.draftRailWidth}
            ariaValueText={`左侧栏宽度 ${layout.draftRailWidth} 像素`}
            title="拖拽调节左栏宽度，双击复位默认值（回车确认，Esc取消）"
            onBegin={layout.beginRailDraft}
            onChange={layout.setDraftRailWidth}
            onCommit={layout.commitRailDraft}
            onCancel={layout.cancelRailDraft}
            onReset={layout.resetRailWidth}
            onAdjust={layout.adjustRailBy}
            onExtremum={(ext) =>
              layout.setDraftRailWidth(ext === 'min' ? layout.config.railMinPx : layout.config.railMaxPx)
            }
          />
        )}

        <CenterMain />

        {!layout.metrics.artifactCollapsed && (
          <SplitterHandle
            testId="chatcore-splitter"
            className="chatcore-splitter"
            ariaLabel="调整对话区与循证内容栏宽度"
            value={layout.draftCenterWeight}
            min={layout.config.weightMin}
            max={layout.config.weightMax}
            step={layout.config.keyboardStep}
            ariaValueNow={layout.draftCenterWeight}
            ariaValueText={`对话区权重 ${layout.draftCenterWeight}，循证内容栏权重 ${10 - layout.draftCenterWeight}`}
            title="拖拽调节对话区与循证内容栏比例，双击复位默认比例（回车确认，Esc取消）"
            onBegin={layout.beginDraft}
            onMove={(event, rect) => {
              const available = Math.max(
                1,
                rect.width - layout.metrics.railWidth - layout.config.handlePx - layout.config.splitterPx,
              );
              const centerWidth = event.clientX - rect.left - layout.metrics.railWidth - layout.config.handlePx;
              const nextWeight = (centerWidth / available) * 10;
              layout.setDraftCenterWeight(nextWeight);
            }}
            onCommit={layout.commitDraft}
            onCancel={layout.cancelDraft}
            onReset={layout.resetCenterWeight}
            onAdjust={layout.adjustBy}
            onExtremum={(ext) =>
              layout.setDraftCenterWeight(ext === 'min' ? layout.config.weightMin : layout.config.weightMax)
            }
          />
        )}

        <RightSide />

        {layout.metrics.artifactCollapsed && (
          <button
            type="button"
            className="chatcore-artifact-drawer-trigger"
            data-testid="chatcore-artifact-drawer-trigger"
            onClick={(event) => event.currentTarget.parentElement?.classList.toggle('artifact-drawer-open')}
          >
            打开循证内容栏
          </button>
        )}
      </div>
    </div>
  );
}
