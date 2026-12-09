import type { IntakeFact } from '../../api/intake';
import type { WorkbenchState } from '../types';

export function newUuid(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const rand = (Math.random() * 16) | 0;
    const value = char === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function upsertCaptureFact(
  facts: IntakeFact[], key: string, state: IntakeFact['state'], value: IntakeFact['value'],
  valueKind: IntakeFact['value_kind'],
  sourceKind: IntakeFact['source']['kind'] = 'operator',
  originalText?: string,
): IntakeFact[] {
  const previous = facts.find((fact) => fact.key === key);
  const next: IntakeFact = {
    fact_id: previous?.fact_id ?? newUuid(),
    key,
    state,
    value_kind: valueKind,
    value,
    ...(originalText ? { original_text: originalText } : {}),
    time_scope: 'current',
    source: { kind: sourceKind },
    captured_at: new Date().toISOString(),
    fact_revision: (previous?.fact_revision ?? 0) + 1,
  };
  return [...facts.filter((fact) => fact.key !== key), next];
}

export const supplementFactVersion = (fact: IntakeFact) => `${fact.fact_id}:${fact.fact_revision}`;

export function closeSupplement(s: WorkbenchState): Partial<WorkbenchState> {
  return {
    supplementRound: null, supplementQuestions: [],
    supplementState: s.supplementState === 'pending' ? 'invalidated' : s.supplementState === 'success' ? 'empty' : s.supplementState,
    supplementError: s.supplementState === 'pending' ? '补问已中止，可显式重试' : s.supplementError,
  };
}

/**
 * 建档阶段的占位档案身份：`ensureEncounterScope` 在工作流尚未建档案时回填
 * `prof-<workflowId>`。服务端返回的真实档案 id 由其生成，不会等于该组合；
 * 因此判定只看 id，不看姓名——姓名一旦填写就把占位 id 误当成已安装档案，
 * 会让左栏与顶栏去请求一个不存在的档案（404 与假错误提示）。
 */
export function isPlaceholderProfileIdentity(profileId: unknown, workflowId: unknown): boolean {
  return typeof profileId === 'string' && typeof workflowId === 'string' &&
    workflowId.length > 0 && profileId === `prof-${workflowId}`;
}
