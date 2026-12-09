// P2 建档意图分层测试（合同 C1.2 §4.2/§4.3，T02/T03）：纯逻辑 + jsdom localStorage。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROFILE_CREATE_INTENT_KEY,
  clearProfileCreateIntent,
  computeScopeFingerprint,
  hydrateProfileCreateIntent,
  readProfileCreateIntent,
  strictSaveProfileCreateIntent,
  type ProfileCreateIntent,
} from './profileCreateIntent';

function makeIntent(phase: ProfileCreateIntent['phase'] = 'prepared'): ProfileCreateIntent {
  return {
    schema_version: 'profile_create_intent.v1',
    command_id: '11111111-1111-4111-8111-111111111111',
    scope_fingerprint: '',
    request_body: {
      command_id: '11111111-1111-4111-8111-111111111111',
      expected_version: 0,
      profile: { name: '合成档案甲', gender: 'unknown', birth_year: null, relationship_tag: null },
    },
    phase,
    response_body: null,
    created_at: 1,
    updated_at: 1,
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('建档意图严格写入与指纹', () => {
  it('正控：prepared 意图严格写入并可精确回读', () => {
    const intent = makeIntent();
    expect(strictSaveProfileCreateIntent(intent)).toEqual({ ok: true });
    expect(readProfileCreateIntent()).toEqual(intent);
  });

  it('反例：QuotaExceededError 不得吞成成功', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    expect(strictSaveProfileCreateIntent(makeIntent())).toEqual({ ok: false, reason: 'write_failed' });
    expect(readProfileCreateIntent()).toBeNull();
  });

  it('反例：回读内容被篡改判为 readback_mismatch', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) =>
      key === PROFILE_CREATE_INTENT_KEY ? '{"tampered":true}' : null);
    expect(strictSaveProfileCreateIntent(makeIntent())).toEqual({ ok: false, reason: 'readback_mismatch' });
  });

  it('坏 JSON / 未知 schema / command_id 不一致一律返回 null，不吞成默认意图', () => {
    localStorage.setItem(PROFILE_CREATE_INTENT_KEY, '{broken');
    expect(readProfileCreateIntent()).toBeNull();
    localStorage.setItem(PROFILE_CREATE_INTENT_KEY, JSON.stringify({ ...makeIntent(), schema_version: 'other.v9' }));
    expect(readProfileCreateIntent()).toBeNull();
    localStorage.setItem(PROFILE_CREATE_INTENT_KEY, JSON.stringify({ ...makeIntent(), request_body: { ...makeIntent().request_body, command_id: 'different' } }));
    expect(readProfileCreateIntent()).toBeNull();
  });

  it('指纹只做漂移检测：空实例 ID 返回空串，不伪造可信身份', () => {
    expect(computeScopeFingerprint('')).toBe('');
    expect(computeScopeFingerprint('srv-1')).toBe('fp1:srv-1');
    expect(computeScopeFingerprint('srv-2')).not.toBe(computeScopeFingerprint('srv-1'));
  });

  it('三个相位都可严格写入；response_saved 携带服务端 ID', () => {
    for (const phase of ['prepared', 'uncertain', 'response_saved'] as const) {
      const intent = phase === 'response_saved'
        ? { ...makeIntent(phase), response_body: { result: 'created', profile: { profile_id: 'prof-server' } } }
        : makeIntent(phase);
      expect(strictSaveProfileCreateIntent(intent).ok).toBe(true);
      expect(readProfileCreateIntent()?.phase).toBe(phase);
    }
    expect(readProfileCreateIntent()?.response_body?.profile.profile_id).toBe('prof-server');
  });
});

describe('建档意图状态机出边（T03）', () => {
  it('uncertain 可跨「重新读取模块」保留同一 command_id 与原载荷（刷新等价）', () => {
    const intent = makeIntent('uncertain');
    expect(strictSaveProfileCreateIntent(intent).ok).toBe(true);
    // 模拟刷新后重新读取：不生成新键、不换 command_id
    const afterReload = readProfileCreateIntent();
    expect(afterReload?.command_id).toBe(intent.command_id);
    expect(afterReload?.request_body).toEqual(intent.request_body);
    expect(afterReload?.phase).toBe('uncertain');
    expect(afterReload?.response_body).toBeNull(); // 不产出判定
  });

  it('确定性 schema 拒绝（422）后清除意图，允许修正输入，不锁死', () => {
    strictSaveProfileCreateIntent(makeIntent('prepared'));
    expect(clearProfileCreateIntent()).toBe(true);
    expect(readProfileCreateIntent()).toBeNull();
    // 修正后可重新建立意图（不同载荷也允许，因为原命令已清除）
    const revised = makeIntent();
    revised.command_id = '22222222-2222-4222-8222-222222222222';
    revised.request_body = { ...revised.request_body, command_id: revised.command_id, profile: { ...revised.request_body.profile, name: '修正姓名' } };
    expect(strictSaveProfileCreateIntent(revised).ok).toBe(true);
    expect(readProfileCreateIntent()?.request_body.profile.name).toBe('修正姓名');
  });

  it('人工选定档案后由人的明确选择迁移到 response_saved，而非自动判定', () => {
    strictSaveProfileCreateIntent(makeIntent('uncertain'));
    const current = readProfileCreateIntent();
    expect(current?.phase).toBe('uncertain');
    // 只读重读不改变相位
    expect(readProfileCreateIntent()?.phase).toBe('uncertain');
    const resolved: ProfileCreateIntent = {
      ...current!,
      phase: 'response_saved',
      response_body: { result: 'created', profile: { profile_id: 'prof-selected-by-operator' } },
      updated_at: 2,
    };
    expect(strictSaveProfileCreateIntent(resolved).ok).toBe(true);
    expect(readProfileCreateIntent()?.response_body?.profile.profile_id).toBe('prof-selected-by-operator');
  });

  it('二次确认放弃清除意图，不留残键', () => {
    strictSaveProfileCreateIntent(makeIntent('uncertain'));
    expect(clearProfileCreateIntent()).toBe(true);
    expect(localStorage.getItem(PROFILE_CREATE_INTENT_KEY)).toBeNull();
  });
});

describe('刷新后水合：prepared 不得把用户锁死', () => {
  it('残留 prepared 升级为 uncertain，保留原 command_id 与原载荷，不产出判定', () => {
    const intent = makeIntent('prepared');
    expect(strictSaveProfileCreateIntent(intent).ok).toBe(true);
    const { view, warning } = hydrateProfileCreateIntent(99);
    expect(warning).toBe('');
    expect(view?.phase).toBe('uncertain');
    expect(view?.command_id).toBe(intent.command_id);
    expect(view?.request_body).toEqual(intent.request_body);
    expect(view?.response_body).toBeNull();
    expect(readProfileCreateIntent()?.phase).toBe('uncertain');
  });

  it('response_saved 水合保持原相位与服务端 ID，不退回不确定', () => {
    strictSaveProfileCreateIntent({
      ...makeIntent('response_saved'),
      response_body: { result: 'created', profile: { profile_id: 'prof-keep' } },
    });
    const { view, warning } = hydrateProfileCreateIntent(99);
    expect(warning).toBe('');
    expect(view?.phase).toBe('response_saved');
    expect(view?.response_body?.profile.profile_id).toBe('prof-keep');
  });

  it('无意图时不凭空生成状态', () => {
    expect(hydrateProfileCreateIntent(99)).toEqual({ view: null, warning: '' });
  });

  it('反例：升级写回失败仍不得放行，必须给出「勿重复建档」警告', () => {
    expect(strictSaveProfileCreateIntent(makeIntent('prepared')).ok).toBe(true);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const { view, warning } = hydrateProfileCreateIntent(99);
    expect(view?.phase).toBe('uncertain');
    expect(warning).toContain('请勿重复建档');
  });
});
