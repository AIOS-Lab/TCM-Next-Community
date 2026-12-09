import React from 'react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

type PageFrameProps = {
  title: string;
  description?: string;
  eyebrow?: string;
  status?: React.ReactNode;
  children: React.ReactNode;
  actions?: React.ReactNode;
  testId?: string;
  contentTestId?: string;
  actionTestId?: string;
  busy?: boolean;
  /** 紧凑头部：眉题与标题并排、缩小上下留白，用于首屏纵向空间紧张的表单页。 */
  compact?: boolean;
};

/**
 * 中栏任务页统一骨架：独立滚动内容 / 可编辑状态的固定动作区。
 * 动作区使用页面内部 flex 固定，不依赖 sticky 或负边距；内容区自行滚动，
 * 因而长表单和窄屏下主动作都不会被内容尾端或底栏裁切。
 */
export default function PageFrame({
  title,
  description,
  eyebrow,
  status,
  children,
  actions,
  testId = 'page-frame',
  contentTestId,
  actionTestId = 'page-action-bar',
  busy = false,
  compact = false,
}: PageFrameProps) {
  const readOnly = useWorkbenchStore(s => s.viewStep !== null || s.viewRoundIndex !== null || s.phase === "closed");
  void description; void eyebrow; void status; void compact;
  return (
    <section
      className="page-frame" aria-label={title}
      data-testid={testId}
      aria-busy={busy || undefined}
    >
      <div className="page-frame-body" data-testid={contentTestId}>
        <div className="page-frame-content">{children}</div>
      </div>
      {actions && !readOnly && (
        <footer className="page-action-bar" data-testid={actionTestId}>
          <div className="page-action-bar-inner">{actions}</div>
        </footer>
      )}
    </section>
  );
}
