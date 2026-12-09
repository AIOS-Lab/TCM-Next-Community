// P4 确认意图持久化（合同 C4.4 §6.1 / T11-10、T11-13 逻辑层）
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFIRM_INTENT_KEY,
  clearConfirmIntent,
  hydrateConfirmIntent,
  readConfirmIntent,
  writeConfirmIntent,
  type ConfirmIntent,
} from './confirmIntent';

const SCOPE = { profile_id: 'A', episode_id: 'ep-1', workflow_id: 'wf-1' };

function intent(overrides: Partial<ConfirmIntent> = {}): ConfirmIntent {
  return {
    schema_version: 'confirm_intent.v1',
    command_id: '3f9a1c2e-7b41-4f0d-9a6c-2d5e8b1f0c37',
    request_body: {
      workflow_id: 'wf-1',
      profile_id: 'A',
      episode_id: 'ep-1',
      action: 'confirm',
      operator_memo: '',
    },
    scope: SCOPE,
    phase: 'prepared',
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('确认意图严格写读', () => {
  it('正控：写入后可原样读回', () => {
    expect(writeConfirmIntent(intent())).toEqual({ ok: true });
    const { view, corrupt } = readConfirmIntent();
    expect(corrupt).toBe(false);
    expect(view?.command_id).toBe(intent().command_id);
  });

  it('反例：配额失败返回 ok:false 且不留半条记录', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const res = writeConfirmIntent(intent());
    expect(res.ok).toBe(false);
    expect(typeof res.code).toBe('string');
    expect(res.code).toBeTruthy();
  });

  it('反例：回读不一致返回 ok:false', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('{"tampered":true}');
    const res = writeConfirmIntent(intent());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('readback_mismatch');
  });

  it('反例：scope 与请求体字段不一致视为损坏', () => {
    const bad = intent({ scope: { ...SCOPE, profile_id: 'B' } });
    localStorage.setItem(CONFIRM_INTENT_KEY, JSON.stringify(bad));
    expect(readConfirmIntent()).toEqual({ view: null, corrupt: true });
  });

  it('反例：坏 JSON / 未知 schema / 缺字段均判损坏', () => {
    localStorage.setItem(CONFIRM_INTENT_KEY, '{bad json');
    expect(readConfirmIntent().corrupt).toBe(true);

    localStorage.setItem(CONFIRM_INTENT_KEY, JSON.stringify(intent({ schema_version: 'other' as never })));
    expect(readConfirmIntent().corrupt).toBe(true);

    localStorage.setItem(CONFIRM_INTENT_KEY, JSON.stringify({ ...intent(), command_id: '' }));
    expect(readConfirmIntent().corrupt).toBe(true);
  });

  it('存储读取失败必须阻断而非视为无记录', () => {
    writeConfirmIntent(intent());
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('不可读取'); });
    expect(readConfirmIntent()).toEqual({ view: null, corrupt: true });
  });

  it('无记录时 corrupt=false（区别于「损坏」）', () => {
    expect(readConfirmIntent()).toEqual({ view: null, corrupt: false });
  });
});

describe('水合与清除', () => {
  it('残留 prepared 升级为 uncertain 并保留原 command_id', () => {
    writeConfirmIntent(intent());
    const { view, warning } = hydrateConfirmIntent(99);
    expect(view?.phase).toBe('uncertain');
    expect(view?.command_id).toBe(intent().command_id);
    expect(warning).toBe('');
    expect(readConfirmIntent().view?.phase).toBe('uncertain');
  });

  it('uncertain 不会被水合改动', () => {
    writeConfirmIntent(intent({ phase: 'uncertain' }));
    const { view } = hydrateConfirmIntent(99);
    expect(view?.phase).toBe('uncertain');
  });

  it('损坏时水合给出 warning 且 view 为 null', () => {
    localStorage.setItem(CONFIRM_INTENT_KEY, '{bad json');
    const { view, corrupt, warning } = hydrateConfirmIntent(99);
    expect(view).toBeNull();
    expect(corrupt).toBe(true);
    expect(warning).toContain('核验');
  });

  it('升级写回失败仍返回 uncertain 视图并给 warning', () => {
    writeConfirmIntent(intent());
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const { view, warning } = hydrateConfirmIntent(99);
    expect(view?.phase).toBe('uncertain');
    expect(warning).toContain('不要重复归档');
  });

  it('命令或范围不匹配时不可清除意图', () => {
    writeConfirmIntent(intent());
    expect(clearConfirmIntent(intent({ command_id: 'other' }))).toBe(false);
    expect(clearConfirmIntent(intent({ scope: { ...SCOPE, episode_id: 'other' } }))).toBe(false);
    expect(readConfirmIntent().view?.command_id).toBe(intent().command_id);
  });

  it('清除成功返回 true；清除后读为空', () => {
    writeConfirmIntent(intent());
    expect(clearConfirmIntent(intent())).toBe(true);
    expect(readConfirmIntent().view).toBeNull();
  });
});
