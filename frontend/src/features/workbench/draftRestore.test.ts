// P3 草稿恢复判定表（合同 C3.5 §3.4 A2/A10 + §6.4 + T08-9/T08-10 逻辑层）
// 纯函数层：逐形态断言「写什么 draftVerification / 是否应用后端草稿」。
import { describe, expect, it } from 'vitest';
import {
  decideInspectOutcome,
  decideRestoreOutcome,
  isReceiptVerifiable,
  normalizeVerificationCode,
  shouldShowReinspect,
} from './draftRestore';
import type { DraftReceipt, InspectDraftResponse, RestoreDraftResponse } from '../../api/drafts';

const AT = 1700000000000;

function receipt(overrides: Partial<DraftReceipt> = {}): DraftReceipt {
  return {
    schema_version: 'draft_receipt.v1',
    draft_id: 'draft-abc',
    state_version: 3,
    generation_id: 'gen-x',
    saved_at: 1790000000,
    status: 'awaiting_operator_confirmation',
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    review_status: 'pending',
    scope: { profile_id: 'prof-a', episode_id: 'ep-1', workflow_id: 'wf-1' },
    ...overrides,
  };
}

function present(overrides: Partial<InspectDraftResponse> = {}): InspectDraftResponse {
  return {
    result: 'inspected',
    schema_version: 'draft_inspect.v1',
    status: 'present',
    receipt: receipt(),
    restorable: true,
    block_reason: null,
    delete_status_known: true,
    ...overrides,
  };
}

describe('A2 分支表（纯读结果 → 是否继续恢复）', () => {
  it('正控：present + 可恢复回执 → 继续恢复，不写提示', () => {
    const d = decideInspectOutcome(present(), AT);
    expect(d.proceed).toBe(true);
    expect(d.receipt?.draft_id).toBe('draft-abc');
    expect(d.verification).toBeNull();
  });

  it('序 3：absent 是正常无草稿，不写提示条', () => {
    const d = decideInspectOutcome(
      { result: 'inspected', schema_version: 'draft_inspect.v1', status: 'absent', receipt: null, restorable: false, block_reason: null },
      AT,
    );
    expect(d.proceed).toBe(false);
    expect(d.verification).toBeNull();
  });

  it('反例：不可验证与 schema 不符均写 unverifiable_response', () => {
    expect(
      decideInspectOutcome({ result: 'unverifiable_response', error: { code: 'unverifiable_response' } }, AT).verification?.code,
    ).toBe('unverifiable_response');
    expect(
      decideInspectOutcome(present({ schema_version: undefined }), AT).verification?.code,
    ).toBe('unverifiable_response');
  });

  it('反例：三种 block_reason 分别落对应码且不改 restorable 判据', () => {
    for (const reason of ['invalid_receipt', 'invalid_draft_status', 'deleting'] as const) {
      const d = decideInspectOutcome(present({ restorable: false, block_reason: reason }), AT);
      expect(d.proceed).toBe(false);
      expect(d.verification?.code).toBe(reason);
      expect(d.verification?.draftId).toBe('draft-abc');
    }
  });

  it('反例：validation_failed / persistence_failed 各按其码落提示', () => {
    expect(
      decideInspectOutcome({ result: 'validation_failed', violations: ['x'] }, AT).verification?.code,
    ).toBe('validation_failed');
    expect(
      decideInspectOutcome({ result: 'persistence_failed', error: { code: 'draft_corrupt' } }, AT).verification?.code,
    ).toBe('draft_corrupt');
  });

  it('末行兜底：present 但缺回执、或 restorable 非 true 一律 unverifiable', () => {
    expect(decideInspectOutcome(present({ receipt: null }), AT).verification?.code).toBe('unverifiable_response');
    expect(decideInspectOutcome(present({ restorable: undefined }), AT).verification?.code).toBe('unverifiable_response');
    // restorable=false 但 block_reason 非法/缺失 → 不命中三条 block 行，落末行兜底
    expect(
      decideInspectOutcome(present({ restorable: false, block_reason: undefined }), AT).verification?.code,
    ).toBe('unverifiable_response');
  });
});

describe('A10 分支表（显式恢复结果 → 是否应用后端草稿）', () => {
  function restored(overrides: Partial<RestoreDraftResponse> = {}): RestoreDraftResponse {
    return {
      result: 'restored',
      schema_version: 'draft_restore.v1',
      draft: { draft_id: 'draft-abc', state_version: 3 } as never,
      receipt: receipt(),
      hydrated: true,
      session_version: 3,
      ...overrides,
    };
  }

  it('正控：三处 state_version 一致且 hydrated → 应用后端草稿', () => {
    const d = decideRestoreOutcome(restored(), receipt(), AT);
    expect(d.applied).toBe(true);
    expect(d.verification).toBeNull();
  });

  it('幂等重放同样按成功判定', () => {
    const d = decideRestoreOutcome(restored({ result: 'idempotent_replay' }), receipt(), AT);
    expect(d.applied).toBe(true);
  });

  it('T08-9 反例：session_version 与回执不一致 → 待核验且不应用', () => {
    const d = decideRestoreOutcome(restored({ session_version: 4 }), receipt(), AT);
    expect(d.applied).toBe(false);
    expect(d.verification?.code).toBe('unverifiable_response');
    expect(d.verification?.draftId).toBe('draft-abc');
  });

  it('T08-9 反例：纯读回执与服务端回执版本不一致 → 待核验且不应用', () => {
    const d = decideRestoreOutcome(restored(), receipt({ state_version: 2 }), AT);
    expect(d.applied).toBe(false);
    expect(d.verification?.code).toBe('unverifiable_response');
  });

  it('反例：缺 hydrated / 缺 draft / 回执 draft_id 不符 一律不应用', () => {
    expect(decideRestoreOutcome(restored({ hydrated: false }), receipt(), AT).applied).toBe(false);
    expect(decideRestoreOutcome(restored({ draft: undefined }), receipt(), AT).applied).toBe(false);
    expect(
      decideRestoreOutcome(restored({ receipt: receipt({ draft_id: 'other' }) }), receipt(), AT).applied,
    ).toBe(false);
  });

  it('反例：各错误码如实落 draftVerification', () => {
    const cases: Array<[string, string]> = [
      ['draft_receipt_mismatch', 'draft_receipt_mismatch'],
      ['draft_command_conflict', 'draft_command_conflict'],
      ['session_not_pristine', 'session_not_pristine'],
      ['draft_scope_mismatch', 'draft_scope_mismatch'],
      ['draft_ownership_conflict', 'draft_ownership_conflict'],
      ['draft_absent', 'draft_absent'],
      ['scope_conflict', 'scope_conflict'],
    ];
    for (const [code, expected] of cases) {
      const d = decideRestoreOutcome(
        { result: 'state_conflict', error: { code } },
        receipt(),
        AT,
      );
      expect(d.applied).toBe(false);
      expect(d.verification?.code).toBe(expected);
    }
  });

  it('未列错误码归一为 unverifiable_response', () => {
    const d = decideRestoreOutcome(
      { result: 'persistence_failed', error: { code: 'something_new' } },
      receipt(),
      AT,
    );
    expect(d.verification?.code).toBe('unverifiable_response');
  });
});

describe('「重新查看」按钮判定（§3.4 通用规则 / T08-10）', () => {
  it('四码显示、集合外不显示', () => {
    for (const code of ['draft_receipt_mismatch', 'draft_read_failed', 'draft_corrupt', 'draft_shape_invalid']) {
      expect(shouldShowReinspect(code)).toBe(true);
    }
    for (const code of [
      'draft_scope_mismatch',
      'invalid_receipt',
      'invalid_draft_status',
      'deleting',
      'session_not_pristine',
      'draft_absent',
      'scope_conflict',
      'draft_command_conflict',
      'unverifiable_response',
    ]) {
      expect(shouldShowReinspect(code)).toBe(false);
    }
  });

  it('归一函数对未列码兜底', () => {
    expect(normalizeVerificationCode('draft_corrupt')).toBe('draft_corrupt');
    expect(normalizeVerificationCode(undefined)).toBe('unverifiable_response');
    expect(normalizeVerificationCode('unknown_code')).toBe('unverifiable_response');
  });
});

describe('保存回执可校验性（T06-2 / P3 §4）', () => {
  it('正控：完整回执可校验', () => {
    expect(isReceiptVerifiable(receipt())).toBe(true);
  });

  it('反例：缺回执、schema 不符、draft_id 为空、版本 < 1 一律不可校验', () => {
    expect(isReceiptVerifiable(null)).toBe(false);
    expect(isReceiptVerifiable(undefined)).toBe(false);
    expect(isReceiptVerifiable({ ...receipt(), schema_version: 'other' as never })).toBe(false);
    expect(isReceiptVerifiable({ ...receipt(), draft_id: '' })).toBe(false);
    expect(isReceiptVerifiable({ ...receipt(), state_version: 0 })).toBe(false);
  });
});
