import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useEpisodes, useProfiles } from './queries';
import { verifyFollowupSource } from '../features/workbench/followupSource';
import { resetPrincipal } from './feedback';
import type { ReactNode } from 'react';

afterEach(() => { cleanup(); resetPrincipal(); vi.unstubAllGlobals(); });

it('病程列表非2xx即使数组合法也显示错误', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([{ episode_id: 'e' }]), { status: 503 })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useEpisodes('p'), { wrapper });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.data).toBeUndefined();
});

it('来源核验非2xx即使 schema 合法也必须失败', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/v1/system/session') return new Response(JSON.stringify({ token: 'test-source-token', principal_id: 'operator' }), { status: 200 });
    if (url === '/api/v1/profiles/p/episodes/e/selection-reference') return new Response(JSON.stringify({ schema_version: 'episode_selection_reference.v1', profile_id: 'p', episode_id: 'e' }), { status: 404 });
    throw new Error(`未预期请求：${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  await expect(verifyFollowupSource('p', 'e')).rejects.toThrow(/HTTP 404/);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenCalledWith('/api/v1/profiles/p/episodes/e/selection-reference', expect.objectContaining({
    headers: expect.objectContaining({ 'X-TCM-Principal-Token': 'test-source-token' }),
  }));
});

it.each([
  [503, { error: { message: '服务不可用' } }],
  [200, { unexpected: true }],
])('档案列表 HTTP %s 异常不伪装为空列表', async (status, body) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useProfiles(), { wrapper });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.data).toBeUndefined();
});
