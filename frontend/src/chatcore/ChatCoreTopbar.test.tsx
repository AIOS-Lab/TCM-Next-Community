import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import ChatCoreTopbar from './ChatCoreTopbar';
import { useChatCoreStore } from './store';
afterEach(cleanup);
it('顶栏保留会话标题，不显示或复制内部编号', () => {
  useChatCoreStore.setState({ activeSessionId: 'session-private-123', sessions: [{ session_id: 'session-private-123', title: '经典研读' } as never] });
  const { container } = render(<ChatCoreTopbar />);
  expect(screen.getByTestId('active-session-title').textContent).toContain('经典研读');
  expect(container.textContent).not.toMatch(/ID:|session-private-123/);
  expect(screen.queryByTestId('copy-session-id-btn')).toBeNull();
});
