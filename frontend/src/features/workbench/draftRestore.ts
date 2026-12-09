// P3 草稿恢复判定（《2026-11-13-P3草稿生命周期字段级专项合同》§3.4 A2/A10 分支表）
//
// 抽成纯函数的原因：链 A（左栏选人/显式条目）与链 B（工作台挂载对账）必须用**同一套**
// 判定，否则两处分支表会各自漂移；纯函数也让「什么形态写什么 draftVerification」
// 可以被单独物理断言，而不依赖组件渲染。
import {
  DRAFT_INSPECT_SCHEMA,
  DRAFT_RECEIPT_SCHEMA,
  REINSPECT_CODES,
  type DraftReceipt,
  type InspectDraftResponse,
  type RestoreDraftResponse,
} from '../../api/drafts';

export interface VerificationState {
  code: string;
  draftId: string | null;
  at: number;
}

/** §6.4 错误续办表的操作者可见提示（code → 短提示）。 */
export const VERIFICATION_TIPS: Record<string, string> = {
  draft_read_failed: '草稿状态暂不可核验',
  draft_corrupt: '草稿状态暂不可核验',
  draft_shape_invalid: '草稿状态暂不可核验',
  draft_scope_mismatch: '草稿归属异常，需人工核验',
  draft_ownership_conflict: '该建议属于另一次分析或归属无法核验，未载入；请返回原分析查看。',
  draft_absent: '该分析没有待确认建议',
  draft_receipt_mismatch: '草稿已被更新，请重新查看',
  draft_command_conflict: '本次恢复命令与已执行内容不一致',
  session_not_pristine: '当前分析现场已有内容，未覆盖',
  hydrate_failed: '该建议无法载入到待确认状态',
  invalid_draft_status: '草稿状态不可恢复',
  invalid_receipt: '草稿记录不完整，需人工核验',
  deleting: '该分析正在删除',
  scope_conflict: '分析归属不一致，未载入',
  validation_failed: '查询参数不合法',
  persistence_failed: '草稿状态暂不可核验',
  not_found: '该分析没有待确认建议',
  command_conflict: '本次恢复命令与已执行内容不一致',
  state_conflict: '分析现场状态已变化，未载入',
  unverifiable_response: '结果暂不可核验',
};

/** 未列码一律归一为 unverifiable_response（DraftVerificationCode 封闭联合）。 */
export function normalizeVerificationCode(raw: string | undefined | null): string {
  if (!raw) return 'unverifiable_response';
  return Object.prototype.hasOwnProperty.call(VERIFICATION_TIPS, raw)
    ? raw
    : 'unverifiable_response';
}

export interface InspectDecision {
  /** 是否继续执行显式恢复 */
  proceed: boolean;
  receipt?: DraftReceipt;
  /** 非 null 时写入 draftVerification；null 表示「正常无草稿」或「可继续」 */
  verification: VerificationState | null;
}

/**
 * A2 分支表：自上而下先命中先返回，末行兜底，保证任意输入恰命中一行。
 * 失败响应不携带 schema_version，不得因缺该字段判为不可验证。
 */
export function decideInspectOutcome(
  resp: InspectDraftResponse,
  at: number,
): InspectDecision {
  const stop = (code: string): InspectDecision => ({
    proceed: false,
    verification: { code, draftId: resp.receipt?.draft_id ?? null, at },
  });

  if (resp.result === 'unverifiable_response') return stop('unverifiable_response');
  if (resp.result === 'inspected' && resp.schema_version !== DRAFT_INSPECT_SCHEMA) {
    return stop('unverifiable_response');
  }
  // 正常无草稿：不是错误，不显示提示条
  if (resp.result === 'inspected' && resp.status === 'absent') {
    return { proceed: false, verification: null };
  }
  if (
    resp.restorable === false &&
    (resp.block_reason === 'invalid_receipt' ||
      resp.block_reason === 'invalid_draft_status' ||
      resp.block_reason === 'deleting')
  ) {
    return stop(resp.block_reason);
  }
  if (resp.result === 'validation_failed') {
    return { proceed: false, verification: { code: 'validation_failed', draftId: null, at } };
  }
  if (resp.result === 'persistence_failed') {
    return {
      proceed: false,
      verification: {
        code: normalizeVerificationCode(resp.error?.code ?? 'persistence_failed'),
        draftId: null,
        at,
      },
    };
  }
  // 成功前提：present + 有回执 + 明确可恢复
  if (
    resp.result === 'inspected' &&
    resp.status === 'present' &&
    !!resp.receipt &&
    resp.restorable === true
  ) {
    return { proceed: true, receipt: resp.receipt, verification: null };
  }
  // 末行兜底：其余形态
  return stop('unverifiable_response');
}

export interface RestoreDecision {
  /** 是否应用后端草稿（setEpisode + applyBackendDraft） */
  applied: boolean;
  verification: VerificationState | null;
}

/**
 * A10 分支表：成功要求三处 state_version 一致（session_version / 回执 / 纯读回执），
 * 任一不一致只展示本地已有内容，绝不伪造恢复工作面。
 */
export function decideRestoreOutcome(
  out: RestoreDraftResponse,
  receipt: DraftReceipt,
  at: number,
): RestoreDecision {
  const isSuccess = out.result === 'restored' || out.result === 'idempotent_replay';
  if (isSuccess) {
    const aligned =
      out.hydrated === true &&
      !!out.draft &&
      out.receipt?.draft_id === receipt.draft_id &&
      out.session_version === out.receipt?.state_version &&
      out.receipt?.state_version === receipt.state_version;
    if (aligned) return { applied: true, verification: null };
    return {
      applied: false,
      verification: { code: 'unverifiable_response', draftId: receipt.draft_id, at },
    };
  }
  return {
    applied: false,
    verification: {
      code: normalizeVerificationCode(out.error?.code ?? out.result),
      draftId: receipt.draft_id,
      at,
    },
  };
}

/** 「重新查看」按钮显示唯一判据（三张分支表与 §6.4 一律以此为准）。 */
export function shouldShowReinspect(code: string): boolean {
  return REINSPECT_CODES.has(code);
}

/**
 * P3 §4：保存回执可校验性。`accepted`/`idempotent_replay` 只有回执可证明
 * 才允许显示「已保存为草稿」；缺回执不得显示已保存，也不得宣称未落盘。
 */
export function isReceiptVerifiable(
  receipt: DraftReceipt | null | undefined,
): receipt is DraftReceipt {
  return (
    !!receipt &&
    receipt.schema_version === DRAFT_RECEIPT_SCHEMA &&
    !!receipt.draft_id &&
    typeof receipt.state_version === 'number' &&
    receipt.state_version >= 1
  );
}
