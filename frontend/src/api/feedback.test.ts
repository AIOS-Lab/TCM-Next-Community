import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, createFollowUpSession, resetPrincipal, sampleRequest, savePriorExecution } from './feedback';
afterEach(() => { vi.unstubAllGlobals(); resetPrincipal(); });
describe('S4 HTTP与规范化', () => {
  it('复诊创建重试使用调用方提供的同一命令标识', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token', principal_id: 'operator' })))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ session: {}, version: 1 })));
    vi.stubGlobal('fetch', fetcher);
    await expect(createFollowUpSession('p', 'e', 'stable-id')).rejects.toThrow();
    await createFollowUpSession('p', 'e', 'stable-id');
    expect(JSON.parse(fetcher.mock.calls[1][1].body).command_id).toBe('stable-id');
    expect(JSON.parse(fetcher.mock.calls[2][1].body).command_id).toBe('stable-id');
  });
  it('已归档的执行内容修改返回中性提示', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token', principal_id: 'operator' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'ENCOUNTER_ALREADY_SEALED', message: 'internal' }), { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    const body = { command_id: 'cmd', expected_version: 1, workflow_id: 'w', medication_kind: 'none', adherence: 'unable_to_confirm', administration_consistency: 'unknown', operator_text: '' } as const;
    await expect(savePriorExecution('sid', body)).rejects.toMatchObject({ code: 'ENCOUNTER_ALREADY_SEALED', message: '该分析已归档，无法修改' });
  });
  it('HTTP503即使返回JSON也拒绝，不伪报空列表或成功', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'dependency_unready', message: '依赖不可用' }), { status: 503 })));
    await expect(sampleRequest('/profiles')).rejects.toMatchObject({ status: 503, code: 'dependency_unready' });
  });
  it('反馈写带协议头而只读GET不要求协议头', async () => {
    const fetcher = vi.fn().mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    await sampleRequest('/feedback-sessions/session/scope', {}, 'POST');
    expect(fetcher.mock.calls[0][1].headers['X-TCM-Feedback-Protocol']).toBe('2');
    await sampleRequest('/profiles');
    expect(fetcher.mock.calls[1][1].headers['X-TCM-Feedback-Protocol']).toBeUndefined();
  });
  it('排序键、Unicode与浮点使用ECMAScript序列化，不猜事实状态', () => {
    expect(canonicalJson({ z: -0, a: [1e30, 1e-7, '中医'], n: null })).toBe('{"a":[1e+30,1e-7,"中医"],"n":null,"z":0}');
    expect(() => canonicalJson(NaN)).toThrow();
    expect(() => canonicalJson(undefined)).toThrow();
  });
  it('后端重启后旧令牌失效时自动续签并只重放一次请求', async () => {
    resetPrincipal();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'old-token', principal_id: 'operator_default' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'dependency_unready', message: '当前可信主体不可证明' }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'new-token', principal_id: 'operator_default' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetcher);

    await expect(sampleRequest('/profiles', undefined, 'GET', true)).resolves.toEqual({ items: [] });

    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[1][1].headers['X-TCM-Principal-Token']).toBe('old-token');
    expect(fetcher.mock.calls[3][1].headers['X-TCM-Principal-Token']).toBe('new-token');
  });
});
