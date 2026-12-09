import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import PageFrame from './PageFrame';

afterEach(cleanup);

describe('PageFrame 外壳合同', () => {
  it('页面动作位于独立动作区，内容仍在独立滚动容器中', () => {
    render(
      <PageFrame title="当前任务" description="只服务当前任务" actions={<button type="button">主动作</button>}>
        <div>长内容</div>
      </PageFrame>,
    );
    expect(screen.getByTestId('page-action-bar').textContent).toContain('主动作');
    expect(screen.getByTestId('page-action-bar').parentElement).toBe(screen.getByTestId('page-frame'));
    expect(screen.getByText('长内容').closest('.page-frame-body')).toBeTruthy();
  });

  it('没有动作时不渲染空动作区，避免伪造下一步', () => {
    render(<PageFrame title="只读参考">历史内容</PageFrame>);
    expect(screen.queryByTestId('page-action-bar')).toBeNull();
  });

  it('忙碌状态向辅助技术暴露 aria-busy', () => {
    render(<PageFrame title="正在分析" busy>内容</PageFrame>);
    expect(screen.getByTestId('page-frame').getAttribute('aria-busy')).toBe('true');
  });

  it('页面不复制阶段页签标题', () => {
    render(<PageFrame compact eyebrow="初次分析" title="诉求与特征">内容</PageFrame>);
    expect(screen.getByTestId('page-frame').querySelector('.page-frame-head')).toBeNull();
    expect(screen.getByTestId('page-frame').getAttribute('aria-label')).toBe('诉求与特征');
  });
});
