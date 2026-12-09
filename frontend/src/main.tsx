import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { initFontScale, initThemeMode, useWorkbenchStore } from './store/useWorkbenchStore';
import './styles/design-tokens.css';
import './styles/app.css';

// 字号与主题偏好必须在首帧前恢复，否则会出现闪烁或跨端点跳转重置
useWorkbenchStore.setState({
  fontScale: initFontScale(),
  theme: initThemeMode(),
});

// 临床心流归零（Master 2026-11-01 定案）：
// 启动时默认呈现洁净的新建健康档案态（Step 1），不自动强行灌入历史残留推演草稿；
// 历史待决断草稿由使用者按需从草稿箱主动召回，保持门诊开诊的纯净与从容。
if (import.meta.env.DEV) {
  (window as Window & { __wb?: typeof useWorkbenchStore }).__wb = useWorkbenchStore;
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});
window.addEventListener('tcm-profile-list-changed', () => { void queryClient.invalidateQueries({ queryKey: ['profiles'] }); });
window.addEventListener('tcm-profile-deletion', () => { void queryClient.invalidateQueries({ queryKey: ['profiles'] }); });
window.addEventListener('storage', event => {
  if (event.key?.startsWith('tcm-next.profile-deletion.v1.')) void queryClient.invalidateQueries({ queryKey: ['profiles'] });
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);
