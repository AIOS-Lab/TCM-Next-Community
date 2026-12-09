// P4 确认意图持久化（《2026-11-13-P4接受归档字段级专项合同》C4.4 §6.1）。
//
// 存在理由：接受归档是「本地点击 → 服务端写确认事件 → 写结案事件 → 后处理」
// 的跨阶段事务。响应丢失时若前端换一个新 command_id 重试，服务端会把它当成
// 一次**新**确认，从而在账本里多记一条确认（违反合同 §1.3）。
//
// 因此：发送前把 command_id 与完整请求严格写入本地；结果未知时保留，
// 重试必须复用同一 command_id 与同一 request_body。

export const CONFIRM_INTENT_KEY = 'tcm-next.confirmIntent.v1';

export interface ConfirmIntentScope {
  profile_id: string;
  episode_id: string;
  workflow_id: string;
}

export interface ConfirmIntent {
  schema_version: 'confirm_intent.v1';
  command_id: string;
  /** 17 键：与 buildConfirmBody 完全同源，不含 command_id */
  request_body: Record<string, unknown>;
  scope: ConfirmIntentScope;
  phase: 'prepared' | 'uncertain';
  created_at: number;
  updated_at: number;
}

const SCHEMA = 'confirm_intent.v1';

function readRaw(): string | null {
  return localStorage.getItem(CONFIRM_INTENT_KEY);
}

function scopeMatches(intent: ConfirmIntent): boolean {
  const body = intent.request_body || {};
  return (
    body.profile_id === intent.scope.profile_id &&
    body.episode_id === intent.scope.episode_id &&
    body.workflow_id === intent.scope.workflow_id
  );
}

function isValid(intent: unknown): intent is ConfirmIntent {
  if (!intent || typeof intent !== 'object') return false;
  const v = intent as Partial<ConfirmIntent>;
  if (v.schema_version !== SCHEMA) return false;
  if (typeof v.command_id !== 'string' || !v.command_id) return false;
  if (v.phase !== 'prepared' && v.phase !== 'uncertain') return false;
  if (!v.scope || typeof v.scope !== 'object') return false;
  if (!v.request_body || typeof v.request_body !== 'object') return false;
  if (typeof v.created_at !== 'number' || typeof v.updated_at !== 'number') return false;
  return scopeMatches(v as ConfirmIntent);
}

/**
 * 严格写：原生 setItem + 精确回读。
 * 回读失败或内容不符一律返回 ok:false —— 调用方**不得**在此时发请求，
 * 否则会出现「服务端已写账、前端却没有任何本地记录可用于重试」。
 */
export function writeConfirmIntent(intent: ConfirmIntent): { ok: boolean; code?: string } {
  try {
    const payload = JSON.stringify(intent);
    localStorage.setItem(CONFIRM_INTENT_KEY, payload);
    const back = localStorage.getItem(CONFIRM_INTENT_KEY);
    if (back !== payload) return { ok: false, code: 'readback_mismatch' };
    const parsed = back ? JSON.parse(back) : null;
    if (!isValid(parsed)) return { ok: false, code: 'readback_invalid' };
    if (parsed.command_id !== intent.command_id) return { ok: false, code: 'readback_invalid' };
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e instanceof Error ? e.name : 'write_failed' };
  }
}

/**
 * 读：区分「无意图」「损坏」两种状态。
 *
 * 损坏时**不能**当作「没有待确认命令」——那样界面会允许用新 command_id 再提交一次，
 * 正是合同 §1.3 禁止的重复归档。
 */
export function readConfirmIntent(): { view: ConfirmIntent | null; corrupt: boolean } {
  try {
    const raw = readRaw();
    if (raw === null || raw === '') return { view: null, corrupt: false };
    const parsed = JSON.parse(raw);
    if (!isValid(parsed)) return { view: null, corrupt: true };
    return { view: parsed, corrupt: false };
  } catch {
    return { view: null, corrupt: true };
  }
}

/** 挂载时水合：残留 `prepared` 一律升级为 `uncertain`（发过但结果不明）。 */
export function hydrateConfirmIntent(now: number = Date.now()): {
  view: ConfirmIntent | null;
  corrupt: boolean;
  warning: string;
} {
  const { view, corrupt } = readConfirmIntent();
  if (corrupt) {
    return { view: null, corrupt: true, warning: '上次归档记录损坏，请先核验归档状态再操作。' };
  }
  if (!view) return { view: null, corrupt: false, warning: '' };
  if (view.phase !== 'prepared') return { view, corrupt: false, warning: '' };
  const upgraded: ConfirmIntent = { ...view, phase: 'uncertain', updated_at: now };
  const written = writeConfirmIntent(upgraded);
  return {
    view: upgraded,
    corrupt: false,
    warning: written.ok
      ? ''
      : '上次归档结果未确认，且本地状态未能可靠保存：请先核验归档状态，不要重复归档。',
  };
}

/** 清除：成功返回 true；失败时调用方不得放行新命令、不得显示归档成功。 */
export function clearConfirmIntent(expected: Pick<ConfirmIntent, 'command_id' | 'scope'>): boolean {
  try {
    const current = readConfirmIntent();
    if (current.corrupt || !current.view || current.view.command_id !== expected.command_id ||
        current.view.scope.profile_id !== expected.scope.profile_id ||
        current.view.scope.episode_id !== expected.scope.episode_id ||
        current.view.scope.workflow_id !== expected.scope.workflow_id) return false;
    localStorage.removeItem(CONFIRM_INTENT_KEY);
    return localStorage.getItem(CONFIRM_INTENT_KEY) === null;
  } catch {
    return false;
  }
}
