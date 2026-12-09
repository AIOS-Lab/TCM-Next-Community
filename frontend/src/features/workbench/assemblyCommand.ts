// UI 联合装配的 command_id 复用（2026-11-13 装配超时事故闭环）。
//
// 背景事实：装配内部是**一次**同步模型调用，上限由后端 provider 超时决定
// （`engineering_thresholds.provider_request_timeout_ms`，当前 240s），实测单次
// 曾达 194.5s。后端 `UISurfaceAssembler._idem` 按 `command_id` 缓存装配结果，
// 命中即直接返回、不再调用模型。
//
// 旧实现每次点「进行下一步」都 `genId('asm')` 生成新命令号，导致：
// ① 前端 120s 超时后用户点「重试装配」必然重新付一次近 200s 的模型调用；
// ② 后端那次成功的装配结果虽已入缓存，却永远不会被再取用。
//
// 因此这里把 command_id 与「本次装配请求的载荷指纹」绑定并落 sessionStorage：
// - 载荷未变（含流程身份）→ 复用同一 command_id，后端命中缓存即秒回；
// - 载荷变化（改了主诉 / 换档案 / 换菜单锚点）→ 必须换新 command_id，
//   否则会拿到与当前输入不匹配的旧工作面（等价于伪造结果）。
// - 装配成功后清除，下一次进入 Step 1 是全新装配。
//
// 只用 sessionStorage：这是单标签页内的重试优化，不做跨标签共享，也不参与
// 任何权威状态；读写异常一律降级为「不复用」（宁可慢一次，不可用错结果）。

import { genId } from '../../lib/id';
import { assertProfileWritable } from '../../lib/profileDeletionLocal';

export const ASSEMBLY_COMMAND_KEY = 'tcm-next.workbench.assemblyCommand.v1';

export type AssemblyCommandRecord = {
  workflowId: string;
  profileId: string | null;
  fingerprint: string;
  commandId: string;
};

export type AssemblyFingerprintInput = {
  workflowId: string;
  profileId: string | null;
  chiefComplaint: string;
  diseaseId: string | null;
  diseaseLabel: string;
  encounterType: string;
  patientProfile: Record<string, unknown>;
};

/** 载荷指纹：只覆盖会改变装配结果的因素，键序固定以保证可比。 */
export function assemblyFingerprint(input: AssemblyFingerprintInput): string {
  return JSON.stringify({
    workflowId: input.workflowId,
    profileId: input.profileId,
    chiefComplaint: input.chiefComplaint.trim(),
    diseaseId: input.diseaseId,
    diseaseLabel: input.diseaseLabel,
    encounterType: input.encounterType,
    patientProfile: input.patientProfile,
  });
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function readAssemblyCommand(): AssemblyCommandRecord | null {
  const st = storage();
  if (!st) return null;
  try {
    const raw = st.getItem(ASSEMBLY_COMMAND_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AssemblyCommandRecord>;
    if (
      typeof parsed?.workflowId !== 'string' ||
      typeof parsed?.fingerprint !== 'string' ||
      typeof parsed?.commandId !== 'string' ||
      !parsed.commandId
    ) {
      return null;
    }
    return {
      workflowId: parsed.workflowId,
      profileId: typeof parsed.profileId === 'string' ? parsed.profileId : null,
      fingerprint: parsed.fingerprint,
      commandId: parsed.commandId,
    };
  } catch {
    return null;
  }
}

/**
 * 取本次装配应使用的 command_id：指纹一致则复用（后端可命中缓存），
 * 否则生成新号并登记。返回的命令号一律非空。
 */
export function resolveAssemblyCommand(
  workflowId: string,
  profileId: string | null,
  fingerprint: string,
): string {
  assertProfileWritable(profileId);
  const prev = readAssemblyCommand();
  if (prev && prev.workflowId === workflowId && prev.fingerprint === fingerprint) {
    return prev.commandId;
  }
  const commandId = genId('asm');
  const st = storage();
  if (st) {
    try {
      st.setItem(
        ASSEMBLY_COMMAND_KEY,
        JSON.stringify({ workflowId, profileId, fingerprint, commandId }),
      );
    } catch {
      // 写不进去不影响本次请求：只是下次重试无法复用
    }
  }
  return commandId;
}

/** Strict deletion cleanup; the ordinary best-effort reset cannot prove erasure. */
export function purgeAssemblyProfile(profileId: string): void {
  const raw = sessionStorage.getItem(ASSEMBLY_COMMAND_KEY);
  if (raw === null) return;
  const value = JSON.parse(raw);
  if (!value || typeof value.workflowId !== 'string' || !(value.profileId === null || typeof value.profileId === 'string') || typeof value.fingerprint !== 'string' || typeof value.commandId !== 'string') throw new Error('本标签装配记录归属不可核验');
  const fingerprint = JSON.parse(value.fingerprint);
  if (fingerprint.profileId !== value.profileId || fingerprint.workflowId !== value.workflowId) throw new Error('本标签装配指纹身份不一致');
  if (value.profileId !== profileId) return;
  sessionStorage.removeItem(ASSEMBLY_COMMAND_KEY);
  if (sessionStorage.getItem(ASSEMBLY_COMMAND_KEY) !== null) throw new Error('本标签装配记录未清理');
}

export function clearAssemblyCommand(): void {
  const st = storage();
  if (!st) return;
  try {
    st.removeItem(ASSEMBLY_COMMAND_KEY);
  } catch {
    // 忽略：残留只会导致下次装配多走一次缓存命中，不影响正确性
  }
}
