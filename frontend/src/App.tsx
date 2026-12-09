import CommunityDisclaimerModal, { hasAcceptedDisclaimer } from './components/CommunityDisclaimerModal';
import React, { useState, Component, Suspense, lazy, type ReactNode } from 'react';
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
  const path = typeof window !== 'undefined' ? window.location.pathname : '/';
  const isChatCore = path.startsWith('/chatcore') || path.startsWith('/chat');
  const isSettingsOpen = useWorkbenchStore((s) => s.isSettingsOpen);
  const closeSettings = useWorkbenchStore((s) => s.closeSettings);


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
      {!accepted && <CommunityDisclaimerModal onAccepted={() => setAccepted(true)} />}
      {accepted && isSettingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal isOpen onClose={closeSettings} />
        </Suspense>
      )}
    </RootErrorBoundary>
  );
}

