import { describe, expect, it, vi } from 'vitest';
import { loadDeletionProfileSummary } from './profileDeleteSummary';
import { sampleRequest } from '../../api/feedback';
vi.mock('../../api/feedback', () => ({ sampleRequest: vi.fn() }));
const request = vi.mocked(sampleRequest);
describe('删除摘要复诊轮次', () => {
  it('按同一病程内归档轮次计数', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'p', name: '甲' }] as never;
      if (path.endsWith('/episodes')) return [{ episode_id: 'e', encounter_type: 'first_visit' }] as never;
      return { entries: [{ round_index: 0 }, { round_index: 1 }, { round_index: 2 }] } as never;
    });
    const summary = await loadDeletionProfileSummary('p', '甲');
    expect(summary.followUpCount).toBe(2);
    expect(summary.degraded).toBe(false);
  });
  it('历史不可读时明确标记信息不完整', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/profiles') return [{ profile_id: 'p', name: '甲' }] as never;
      if (path.endsWith('/episodes')) return [{ episode_id: 'e' }] as never;
      throw new Error('unavailable');
    });
    expect((await loadDeletionProfileSummary('p', '甲')).degraded).toBe(true);
  });
});
