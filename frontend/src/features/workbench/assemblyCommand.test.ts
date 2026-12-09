// 装配命令号复用（2026-11-13 装配超时事故闭环）。
// 目标：同一份输入的重试必须复用同一 command_id（后端按此命中装配缓存），
// 输入变化必须换新号（否则会拿到与当前输入不匹配的旧工作面）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSEMBLY_COMMAND_KEY,
  assemblyFingerprint,
  clearAssemblyCommand,
  readAssemblyCommand,
  resolveAssemblyCommand,
} from './assemblyCommand';

const base = {
  workflowId: 'wf-1',
  profileId: 'prof-1',
  chiefComplaint: '咽部异物感',
  diseaseId: 'd-1',
  diseaseLabel: '梅核气',
  encounterType: 'first_visit',
  patientProfile: { age: 44, gender: 'female' },
};

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('装配命令号复用', () => {
  it('同一份输入重复解析返回同一 command_id', () => {
    const fp = assemblyFingerprint(base);
    const first = resolveAssemblyCommand('wf-1', 'prof-1', fp);
    const second = resolveAssemblyCommand('wf-1', 'prof-1', assemblyFingerprint({ ...base }));
    expect(second).toBe(first);
    expect(readAssemblyCommand()?.commandId).toBe(first);
  });

  it('主诉变化即换新号（不得复用旧工作面）', () => {
    const first = resolveAssemblyCommand('wf-1', 'prof-1', assemblyFingerprint(base));
    const second = resolveAssemblyCommand(
      'wf-1',
      'prof-1',
      assemblyFingerprint({ ...base, chiefComplaint: '咳嗽两周' }),
    );
    expect(second).not.toBe(first);
    expect(readAssemblyCommand()?.fingerprint).toBe(
      assemblyFingerprint({ ...base, chiefComplaint: '咳嗽两周' }),
    );
  });

  it('换档案换工作流即换新号', () => {
    const fp = assemblyFingerprint(base);
    const first = resolveAssemblyCommand('wf-1', 'prof-1', fp);
    const other = resolveAssemblyCommand(
      'wf-2',
      'prof-2',
      assemblyFingerprint({ ...base, workflowId: 'wf-2', profileId: 'prof-2' }),
    );
    expect(other).not.toBe(first);
  });

  it('清除后重新解析得到新号（成功路径不复用）', () => {
    const fp = assemblyFingerprint(base);
    const first = resolveAssemblyCommand('wf-1', 'prof-1', fp);
    clearAssemblyCommand();
    expect(readAssemblyCommand()).toBeNull();
    const again = resolveAssemblyCommand('wf-1', 'prof-1', fp);
    expect(again).not.toBe(first);
  });

  it('存储损坏一律降级为不复用，不抛错', () => {
    sessionStorage.setItem(ASSEMBLY_COMMAND_KEY, '{bad json');
    expect(readAssemblyCommand()).toBeNull();
    const id = resolveAssemblyCommand('wf-1', 'prof-1', 'fp-x');
    expect(id).toMatch(/^asm-/);
  });

  it('写存储失败不影响本次返回命令号', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const id = resolveAssemblyCommand('wf-1', 'prof-1', 'fp-y');
    expect(id).toMatch(/^asm-/);
  });
});
