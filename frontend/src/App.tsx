import CommunityDisclaimerModal, { hasAcceptedDisclaimer } from './components/CommunityDisclaimerModal';
import { apiGet } from './lib/client';
import type { ConfigView } from './components/SettingsModal/types';
import React, { useEffect, useState, Component, Suspense, lazy, type ReactNode } from 'react';
import { useWorkbenchStore } from './store/useWorkbenchStore';

// 路由级代码分割：进入 /chatcore 不应先下载工作台全部业务模块，反之亦然。
const Workbench = lazy(() => import('./features/workbench/Workbench'));
const ChatCore = lazy(() => import('./chatcore/ChatCore'));
const SettingsModal = lazy(() => import('./components/SettingsModal/SettingsModal'));

interface Props {
  children?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
}

class RootErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[RootErrorBoundary] 捕获未处理的渲染异常:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            padding: 'var(--s-8) var(--s-6)',
            maxWidth: '600px',
            margin: '40px auto',
            backgroundColor: 'var(--bg-panel)',
            border: '1px solid var(--danger-border)',
            borderRadius: 'var(--r-lg)',
            color: 'var(--text)',
            fontFamily: 'var(--font-sans)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-4)',
          }}
        >
          <div style={{ color: 'var(--danger)', fontWeight: 700, fontSize: 'var(--fs-16)' }}>
            界面渲染遇到异常，请刷新或重试
          </div>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            页面暂时无法显示，重新加载后可继续查看。
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              alignSelf: 'flex-start',
              padding: '6px 16px',
              borderRadius: 'var(--r-sm)',
              border: 'none',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-inverse)',
              fontWeight: 600,
              cursor: 'pointer',
              fontSize: 'var(--fs-13)',
            }}
          >
            重新加载页面
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// 路由：支持工作台 (/workbench /) 与自由对话 (/chatcore /chat)
export default function App() {
  const [accepted, setAccepted] = useState(hasAcceptedDisclaimer);
  useEffect(() => {
    if (!accepted) return;
    let active = true;
    void apiGet<ConfigView>('/system/config').then(view => {
      if (!active || !view?.config_public) return;
      const providers = view.config_public.providers as Record<string, { enabled?: boolean; api_key?: string }> | undefined;
      const configured = Object.entries(providers ?? {}).some(([id, provider]) =>
        provider.enabled !== false && provider.api_key?.trim() !== 'YOUR_API_KEY_HERE' &&
        (view.credentials?.[id]?.configured === true || Boolean(provider.api_key?.trim())));
      if (!configured) useWorkbenchStore.getState().openSettings();
    }).catch(() => { if (active) useWorkbenchStore.getState().openSettings(); });
    return () => { active = false; };
  }, [accepted]);
  const path = typeof window !== 'undefined' ? window.location.pathname : '/';
  const isChatCore = path.startsWith('/chatcore') || path.startsWith('/chat');
  const isSettingsOpen = useWorkbenchStore((s) => s.isSettingsOpen);
  const closeSettings = useWorkbenchStore((s) => s.closeSettings);

  if (!accepted) return <CommunityDisclaimerModal onAccepted={() => setAccepted(true)} />;
  return (
    <RootErrorBoundary>
      <Suspense
        fallback={
          <div
            data-testid="route-loading-fallback"
            aria-busy="true"
            style={{ minHeight: '100vh', backgroundColor: 'var(--bg-canvas)' }}
          />
        }
      >
        {isChatCore ? <ChatCore /> : <Workbench />}
      </Suspense>
      {isSettingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal isOpen onClose={closeSettings} />
        </Suspense>
      )}
    </RootErrorBoundary>
  );
}

