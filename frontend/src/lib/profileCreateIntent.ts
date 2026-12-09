// P2 建档意图持久化（合同 C1.2 §4.2）。
// 目的：请求发出前严格记录原命令；结果未知时跨刷新保留原 command_id，禁止重复建档。
// 该指纹只用于检测服务实例漂移，不是重放凭证，也不能证明同地址数据未被替换/回滚。

export const PROFILE_CREATE_INTENT_KEY = 'tcm-next.profileCreateIntent.v1';

export interface ProfileCreateIntent {
  schema_version: 'profile_create_intent.v1';
  command_id: string;
  scope_fingerprint: string;
  request_body: {
    command_id: string;
    expected_version: 0;
    profile: {
      name: string;
      gender: string;
      birth_year: number | null;
      relationship_tag: string | null;
    };
  };
  phase: 'prepared' | 'uncertain' | 'response_saved';
  response_body: { result: string; profile: { profile_id: string } } | null;
  created_at: number;
  updated_at: number;
}

/**
 * server_instance_id 为空（health 不可达）时返回 ''。
 * 该指纹只用于漂移检测与「禁止自动重放」的判定，**不作为建档准入门禁**：
 * 本轮本就不自动重放（uncertain 只读待核验），把探测做成硬前置只会新增一个
 * 与真实风险无关的失败点。指纹为空表示「服务实例不可证明」，结果未知时保持待核验。
 */
export function computeScopeFingerprint(serverInstanceId: string): string {
  return typeof serverInstanceId === 'string' && serverInstanceId ? `fp1:${serverInstanceId}` : '';
}

export type IntentSaveOutcome =
  | { ok: true }
  | { ok: false; reason: 'serialization_failed' | 'write_failed' | 'readback_mismatch' };

/** 单键严格写入：原生 setItem 不吞异常，写后回读精确相等并校验关键字段。 */
export function strictSaveProfileCreateIntent(intent: ProfileCreateIntent): IntentSaveOutcome {
  let json: string;
  try {
    json = JSON.stringify(intent);
  } catch {
    return { ok: false, reason: 'serialization_failed' };
  }
  try {
    localStorage.setItem(PROFILE_CREATE_INTENT_KEY, json);
  } catch {
    return { ok: false, reason: 'write_failed' };
  }
  try {
    const back = localStorage.getItem(PROFILE_CREATE_INTENT_KEY);
    if (back !== json) return { ok: false, reason: 'readback_mismatch' };
    const parsed = JSON.parse(back) as ProfileCreateIntent;
    if (
      parsed.schema_version !== 'profile_create_intent.v1' ||
      parsed.command_id !== intent.command_id ||
      parsed.phase !== intent.phase
    ) return { ok: false, reason: 'readback_mismatch' };
  } catch {
    return { ok: false, reason: 'readback_mismatch' };
  }
  return { ok: true };
}

/** 结构不合法返回 null，不吞成默认意图。 */
export function readProfileCreateIntent(): ProfileCreateIntent | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(PROFILE_CREATE_INTENT_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as ProfileCreateIntent;
    if (!v || typeof v !== 'object') return null;
    if (v.schema_version !== 'profile_create_intent.v1') return null;
    if (typeof v.command_id !== 'string' || !v.command_id) return null;
    if (!['prepared', 'uncertain', 'response_saved'].includes(v.phase)) return null;
    if (!v.request_body || typeof v.request_body !== 'object') return null;
    if (v.request_body.command_id !== v.command_id) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * 刷新后水合：持久化残留的 `prepared` 只能说明「意图已落盘、响应未落盘」，
 * 无法证明 POST 是否发出或是否被受理，因此结果未知。
 * 保留原 command_id 与原载荷升级为 `uncertain`，不生成新键、不发网络、不自动重放。
 * 返回 warning 供 UI 在严格写回失败时明示「本地状态未保存，请勿重复建档」。
 */
export function hydrateProfileCreateIntent(now: number = Date.now()): {
  view: ProfileCreateIntent | null;
  warning: string;
} {
  const v = readProfileCreateIntent();
  if (!v) return { view: null, warning: '' };
  if (v.phase !== 'prepared') return { view: v, warning: '' };
  const upgraded: ProfileCreateIntent = { ...v, phase: 'uncertain', updated_at: now };
  const saved = strictSaveProfileCreateIntent(upgraded);
  return {
    view: upgraded,
    warning: saved.ok
      ? ''
      : '上次建档结果未确认，且本地状态未能可靠保存：请勿重复建档，先人工核验档案是否已创建。',
  };
}

export function clearProfileCreateIntent(): boolean {
  try {
    localStorage.removeItem(PROFILE_CREATE_INTENT_KEY);
    return localStorage.getItem(PROFILE_CREATE_INTENT_KEY) === null;
  } catch {
    return false;
  }
}
