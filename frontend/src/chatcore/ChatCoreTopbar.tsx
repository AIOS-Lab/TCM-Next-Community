import React from 'react';
import { Leaf, BookOpen, ShieldCheck, Type, Moon, Sun, Settings, PanelLeft } from 'lucide-react';
import ModeSegment from '../components/ModeSegment';
import { useChatCoreStore } from './store';
import { useWorkbenchStore, type FontScale } from '../store/useWorkbenchStore';

interface ChatCoreTopbarProps {
  isRailCollapsed?: boolean;
  isRailDrawerOpen?: boolean;
  onToggleRailDrawer?: () => void;
}

export default function ChatCoreTopbar({
  isRailCollapsed = false,
  isRailDrawerOpen = false,
  onToggleRailDrawer,
}: ChatCoreTopbarProps) {
  const sessions = useChatCoreStore((s) => s.sessions);
  const activeSessionId = useChatCoreStore((s) => s.activeSessionId);
  const activeSession = sessions.find((s) => s.session_id === activeSessionId);
  const fontScale = useWorkbenchStore((s) => s.fontScale);
  const setFontScale = useWorkbenchStore((s) => s.setFontScale);
  const theme = useWorkbenchStore((s) => s.theme);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const openSettings = useWorkbenchStore((s) => s.openSettings);


  return (
    <header className="chatcore-topbar" data-testid="chatcore-topbar">
      {isRailCollapsed && (
        <button
          type="button"
          className="btn btn-sm chatcore-rail-toggle"
          data-testid="chatcore-rail-drawer-trigger"
          title={isRailDrawerOpen ? '收起会话与话题栏' : '打开会话与话题栏'}
          aria-label={isRailDrawerOpen ? '收起会话与话题栏' : '打开会话与话题栏'}
          aria-expanded={isRailDrawerOpen}
          aria-controls="chatcore-rail-left"
          onClick={onToggleRailDrawer}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 'var(--s-1)',
            padding: '3px 8px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border)',
            backgroundColor: isRailDrawerOpen ? 'var(--accent-soft)' : 'var(--bg-sunken)',
            color: isRailDrawerOpen ? 'var(--accent)' : 'var(--text)',
            cursor: 'pointer',
            fontSize: 'var(--fs-12)',
          }}
        >
          <PanelLeft size={13} />
          <span>会话与话题</span>
        </button>
      )}

      <div className="chatcore-topbar-title">
        <Leaf size={18} color="var(--accent)" />
        <span>TCM-Next</span>
        <ModeSegment mode="chat" />
      </div>

      <span className="chatcore-topbar-badge">
        <BookOpen size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
        洋葱心循证驱动
      </span>

      <span className="chatcore-topbar-badge">
        <ShieldCheck size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
        学术研讨与调理建议
      </span>

      {activeSession && (
        <div
          data-testid="active-session-title"
          style={{
            fontSize: 'var(--fs-12)',
            color: 'var(--text-secondary)',
            marginLeft: 'var(--s-2)',
          }}
        >
          当前会话：{activeSession.title}
        </div>
      )}

      <div style={{ flex: 1 }} />

      <div className="chatcore-font-scale" role="group" aria-label="调节全局阅读字号" data-testid="chatcore-font-scale">
        <Type size={13} aria-hidden="true" />
        {(['sm', 'md', 'lg'] as FontScale[]).map((scale) => {
          const labelMap: Record<FontScale, string> = { sm: '小', md: '中', lg: '大' };
          return (
            <button
              key={scale}
              type="button"
              className="chatcore-font-scale-button"
              aria-pressed={fontScale === scale}
              data-testid={`font-scale-${scale}`}
              onClick={() => setFontScale(scale)}
            >
              {labelMap[scale]}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        className="chatcore-theme-toggle"
        title={theme === 'light' ? '当前为浅色宣纸模式，点击切换至深色墨阶模式' : '当前为深色墨阶模式，点击切换至浅色宣纸模式'}
        aria-label={theme === 'light' ? '切换至深色墨阶模式' : '切换至浅色宣纸模式'}
        data-testid="chatcore-theme-toggle-btn"
        onClick={toggleTheme}
      >
        {theme === 'light' ? <Moon size={13} /> : <Sun size={13} />}
        <span>{theme === 'light' ? '墨阶' : '宣纸'}</span>
      </button>

      <button
        type="button"
        className="btn btn-icon btn-sm"
        title="系统设置"
        data-testid="chatcore-settings-btn"
        onClick={openSettings}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '4px',
          borderRadius: 'var(--r-sm)',
          border: '1px solid var(--border)',
          backgroundColor: 'var(--bg-sunken)',
          color: 'var(--text)',
          cursor: 'pointer',
        }}
      >
        <Settings size={14} />
      </button>

    </header>
  );
}
