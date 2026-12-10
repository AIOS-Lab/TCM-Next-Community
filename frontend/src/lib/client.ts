import { assertLiveTransport } from './demoIsolation';
// 最小化 fetch 包装：支持自适应 Electron 注入的动态端点或默认 /api/v1
// 后端以「传输层状态码 + 业务 result 字段」双重表达（见 SPEC 第 11 节），
// 因此即便返回 4xx/5xx 也解析 JSON 体交上层依据 result 分流，不在此抛异常。
//
// 超时纪律（强制）：浏览器原生 fetch 无超时，连接半开或服务端僵死时
// Promise 可能长时间不 settle，调用方若只有 `running / failed` 两个终态，
// 界面就会永久卡在"进行中"且重试入口不可达。因此所有请求一律带
// AbortController 超时；超时抛出普通 Error，交由调用方如实呈现。
//
// 超时值按业务耗时分级（后端单次模型调用上限见 `engineering_thresholds.provider_request_timeout_ms`，
// 2026-09-29 实测由 120s 上调为 240s：审核席单次曾达 90.1s，原 120s 上限余量不足会偶发 503）：
// - 研析（单次模型）：120s
// - 推演命令（最多 3 次模型：UI 装配 + 推理 + 审核，可能含第 2 轮重推）：480s
// - 终审、查询：60s / 30s
// - UI 联合装配（单次模型）：300s
export const CONSULT_TIMEOUT_MS = 120_000;
export const COMMAND_TIMEOUT_MS = 480_000;
// 整档案删除要逐项走存储冻结、删除、回读与提交；对象较多时是分钟级长任务，
// 不能沿用普通命令的 480s，否则前端先放弃、服务端仍在执行，留下"结果未知"。
export const DELETION_TIMEOUT_MS = 1_800_000;
export const CONFIRM_TIMEOUT_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * 复诊会话写入专用超时：每次写入都要经真实 OpenViking create + 公开回读核验，
 * 真实依赖繁忙时单次可能超过通用 30s；按 30s 提前 abort 会让会话停在半途，
 * 操作者只能重来且产生多个孤儿会话。宁可等待可判定结果，也不制造假失败。
 */
export const FEEDBACK_ACTION_TIMEOUT_MS = 120_000;

/**
 * UI 联合装配（`POST /workbench/genui/assemble`）专用超时。
 *
 * 铁律：**必须 ≥ 后端 `engineering_thresholds.provider_request_timeout_ms`（当前 240s）+ 余量**。
 * 装配内部是**一次**同步模型调用，其上限由后端 provider 超时决定；若前端先放弃，
 * 会出现「前端报请求超时、后端其实成功并把结果写入 `_idem` 缓存」的假失败
 * （2026-11-13 实测：装配 194.5s 成功返回，前端 120s 已断开，操作者看到超时提示，
 * 被迫重试并再付一次近 200s 的模型调用）。
 * 300s = 240s 上限 + 60s 传输与序列化余量；调整后端阈值时必须同步本常量。
 */
export const ASSEMBLE_TIMEOUT_MS = 300_000;

export async function getBase(): Promise<string> {
  if (typeof window === 'undefined') return '/api/v1';
  const host = window as Window & { desktop?: { getApiBase?: () => string | Promise<string> }; __customApiBase?: string };
  if (host.__customApiBase) return host.__customApiBase.replace(/\/$/, '');
  if (host.desktop?.getApiBase) {
    try {
      const base = await host.desktop.getApiBase();
      if (typeof base === 'string' && /^https?:\/\//.test(base)) {
        host.__customApiBase = base.replace(/\/$/, '');
        return host.__customApiBase;
      }
    } catch {}
  }
  return '/api/v1';
}

async function parse(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { __raw__: text };
  }
}

/** 带超时的 fetch：超时主动 abort 并抛出可识别的错误，绝不无限挂起。 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  assertLiveTransport();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(`请求超时：服务端在 ${Math.round(timeoutMs / 1000)} 秒内未响应`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function apiGet<T = unknown>(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const res = await fetchWithTimeout(
    `${await getBase()}${path}`,
    { headers: { Accept: 'application/json' } },
    timeoutMs,
  );
  return (await parse(res)) as T;
}

export async function apiGetChecked<T = unknown>(path: string, timeoutMs = DEFAULT_TIMEOUT_MS, authenticated = false): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (authenticated) {
    const { getPrincipal } = await import('../api/feedback');
    headers['X-TCM-Principal-Token'] = (await getPrincipal()).token;
  }
  const res = await fetchWithTimeout(`${await getBase()}${path}`, { headers }, timeoutMs);
  if (!res.ok) throw new Error(`请求失败（HTTP ${res.status}）`);
  return (await parse(res)) as T;
}

export async function apiPost<T = unknown>(
  path: string,
  body: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  return (await apiPostWithStatus<T>(path, body, timeoutMs)).body;
}

export async function apiPostWithStatus<T = unknown>(
  path: string,
  body: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ body: T; status: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (path.startsWith('/workbench/')) {
    const { getPrincipal } = await import('../api/feedback');
    headers['X-TCM-Principal-Token'] = (await getPrincipal()).token;
    headers['X-TCM-Feedback-Protocol'] = '2';
  }
  const res = await fetchWithTimeout(
    `${await getBase()}${path}`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
  const data = await parse(res);
  const quota = profileQuotaMessage(res.status, data);
  if (quota) throw new Error(quota);
  return { body: data as T, status: res.status };
}

export async function apiPut<T = unknown>(
  path: string,
  body: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const res = await fetchWithTimeout(
    `${await getBase()}${path}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
  return (await parse(res)) as T;
}

export async function apiPatch<T = unknown>(
  path: string,
  body: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const res = await fetchWithTimeout(
    `${await getBase()}${path}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
  return (await parse(res)) as T;
}

export const PROFILE_QUOTA_MESSAGE = '已达到社区版个人/家庭档案上限（8 份）。您可安全删除不再需要的旧档案以释放名额，或了解面向机构/诊所的无上限商业版。';
export function profileQuotaMessage(status: number, body: unknown): string | null {
  if (status !== 409 || !body || typeof body !== 'object') return null;
  const data = body as { code?: string; error?: { code?: string }; detail?: { code?: string } };
  return [data.code, data.error?.code, data.detail?.code].includes('PROFILE_QUOTA_EXCEEDED') ? PROFILE_QUOTA_MESSAGE : null;
}
