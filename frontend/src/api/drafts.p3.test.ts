// P3 草稿 API 层（合同 C3.5 §3.4「API 返回契约」）：两个函数永不抛错。
// 覆盖 C3.4 阻塞点① —— 超时/网络异常/{__raw__}/非法 result/成功 schema 不符
// 一律合成 unverifiable_response，调用方无需 try/catch。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), apiPost: vi.fn() }));
vi.mock('../lib/client', () => ({
  apiGet: mocks.apiGet,
  apiPost: mocks.apiPost,
  COMMAND_TIMEOUT_MS: 1000,
  CONFIRM_TIMEOUT_MS: 1000,
}));

import { inspectDraft, restoreDraftExplicit } from './drafts';

const ARGS = {
  commandId: 'cmd-1',
  workflowId: 'wf-1',
  profileId: 'prof-a',
  episodeId: 'ep-1',
  expectedDraftId: 'draft-abc',
  expectedStateVersion: 3,
  expectedGenerationId: 'gen-x',
};

beforeEach(() => {
  mocks.apiGet.mockReset();
  mocks.apiPost.mockReset();
});

describe('inspectDraft 永不抛错', () => {
  it('正控：present 原样返回', async () => {
    const body = {
      result: 'inspected',
      schema_version: 'draft_inspect.v1',
      status: 'present',
      receipt: { draft_id: 'draft-abc', state_version: 3 },
      restorable: true,
      block_reason: null,
    };
    mocks.apiGet.mockResolvedValue(body);
    await expect(inspectDraft('prof-a', 'ep-1')).resolves.toEqual(body);
  });

  it('反例：absent 也算合法响应（不判不可验证）', async () => {
    const body = { result: 'inspected', schema_version: 'draft_inspect.v1', status: 'absent', receipt: null, restorable: false, block_reason: null };
    mocks.apiGet.mockResolvedValue(body);
    const resp = await inspectDraft('prof-a', 'ep-1');
    expect(resp.result).toBe('inspected');
    expect(resp.status).toBe('absent');
  });

  it('反例：raw / 非法 result / 成功缺 schema / 抛错 一律 unverifiable_response', async () => {
    mocks.apiGet.mockResolvedValueOnce({ __raw__: '<html>' });
    expect((await inspectDraft('p', 'e')).result).toBe('unverifiable_response');

    mocks.apiGet.mockResolvedValueOnce({ result: 'weird' });
    expect((await inspectDraft('p', 'e')).result).toBe('unverifiable_response');

    mocks.apiGet.mockResolvedValueOnce({ result: 'inspected', status: 'present', restorable: true });
    expect((await inspectDraft('p', 'e')).result).toBe('unverifiable_response');

    mocks.apiGet.mockRejectedValueOnce(new Error('timeout'));
    expect((await inspectDraft('p', 'e')).result).toBe('unverifiable_response');
  });

  it('反例：4xx 失败响应缺 schema_version 不得判为不可验证', async () => {
    const body = { result: 'validation_failed', violations: ['缺少 profile_id'] };
    mocks.apiGet.mockResolvedValue(body);
    const resp = await inspectDraft('', '');
    expect(resp.result).toBe('validation_failed');
    expect(resp.violations).toEqual(['缺少 profile_id']);
  });
});

describe('restoreDraftExplicit 永不抛错且逐字段映射', () => {
  it('正控：成功响应原样返回，请求体为 snake_case 七键', async () => {
    const body = {
      result: 'restored',
      schema_version: 'draft_restore.v1',
      draft: { draft_id: 'draft-abc' },
      receipt: { draft_id: 'draft-abc', state_version: 3 },
      hydrated: true,
      session_version: 3,
    };
    mocks.apiPost.mockResolvedValue(body);
    const resp = await restoreDraftExplicit(ARGS);
    expect(resp).toEqual(body);
    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    const [path, payload] = mocks.apiPost.mock.calls[0];
    expect(path).toBe('/workbench/draft/restore');
    expect(payload).toEqual({
      command_id: 'cmd-1',
      workflow_id: 'wf-1',
      profile_id: 'prof-a',
      episode_id: 'ep-1',
      expected_draft_id: 'draft-abc',
      expected_state_version: 3,
      expected_generation_id: 'gen-x',
    });
    // 不得用 spread 多带字段
    expect(Object.keys(payload).sort()).toEqual([
      'command_id',
      'episode_id',
      'expected_draft_id',
      'expected_generation_id',
      'expected_state_version',
      'profile_id',
      'workflow_id',
    ]);
  });

  it('反例：成功但缺 draft_restore.v1 判不可验证；失败响应缺 schema 仍原样返回', async () => {
    mocks.apiPost.mockResolvedValueOnce({ result: 'restored', hydrated: true });
    expect((await restoreDraftExplicit(ARGS)).result).toBe('unverifiable_response');

    const conflict = { result: 'state_conflict', error: { code: 'session_not_pristine' } };
    mocks.apiPost.mockResolvedValueOnce(conflict);
    const resp = await restoreDraftExplicit(ARGS);
    expect(resp.result).toBe('state_conflict');
    expect(resp.error?.code).toBe('session_not_pristine');
  });

  it('反例：raw / 非法 result / 抛错 一律 unverifiable_response', async () => {
    mocks.apiPost.mockResolvedValueOnce({ __raw__: 'oops' });
    expect((await restoreDraftExplicit(ARGS)).result).toBe('unverifiable_response');

    mocks.apiPost.mockResolvedValueOnce({ result: 'unknown_result' });
    expect((await restoreDraftExplicit(ARGS)).result).toBe('unverifiable_response');

    mocks.apiPost.mockRejectedValueOnce(new Error('network down'));
    expect((await restoreDraftExplicit(ARGS)).result).toBe('unverifiable_response');
  });

  it('expected_generation_id 允许显式 null', async () => {
    mocks.apiPost.mockResolvedValue({
      result: 'restored',
      schema_version: 'draft_restore.v1',
      receipt: { draft_id: 'draft-abc', state_version: 3 },
      hydrated: true,
      session_version: 3,
    });
    await restoreDraftExplicit({ ...ARGS, expectedGenerationId: null });
    expect(mocks.apiPost.mock.calls[0][1].expected_generation_id).toBeNull();
  });
});
