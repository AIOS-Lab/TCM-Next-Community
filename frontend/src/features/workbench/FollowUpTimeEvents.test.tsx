// 组件单元层：保存冲突与恢复失败（网络替身）。
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FollowUpTimeEvents from './FollowUpTimeEvents';
import { feedbackAction, SampleApiError, type FeedbackSession } from '../../api/feedback';
vi.mock('../../api/feedback', async original => ({ ...await original<object>(), feedbackAction: vi.fn() }));
afterEach(() => { cleanup(); sessionStorage.clear(); vi.resetAllMocks(); });
it('保存冲突且刷新失败时显示诊断并保留输入', async () => {
 vi.mocked(feedbackAction).mockRejectedValueOnce(new SampleApiError('version_conflict', '保存冲突', 409)).mockRejectedValueOnce(new Error('offline'));
 const saved = vi.fn();
 render(<FollowUpTimeEvents session={{ feedback_session_id: 'test', version: 1 } as FeedbackSession} disabled={false} onSaved={saved} onDirty={vi.fn()} onBusy={vi.fn()} />);
 fireEvent.change(screen.getByRole('textbox'), { target: { value: '昨晚出现不适' } });
 fireEvent.click(screen.getByRole('button', { name: '确认并保存时间' }));
 expect((await screen.findByRole('alert')).textContent).toContain('时间记录未能保存，也未能重新读取最新记录');
 expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('昨晚出现不适');
 expect(saved).not.toHaveBeenCalled();
 expect(vi.mocked(feedbackAction).mock.calls[1][1]).toBe('hydrate');
});
