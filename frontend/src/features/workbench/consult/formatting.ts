import type { ConsultResponse } from '../../../types/api';
import type { FactDecision } from '../../../api/drafts';

/** 非 `discussed` 结果的如实说明（界面零工程术语） */
export function describeFailure(resp: ConsultResponse): string {
  switch (resp.result) {
    case 'emergency_stop':
      return '命中现实急症红旗，就地研析已阻断：不出方、不讨论方药，请按警示线下处置。';
    case 'requires_clarification':
      return '语境尚不明确，需先澄清是现实求助还是学术讨论，再行研析。';
    case 'validation_failed': {
      const v = Array.isArray(resp.violation) ? resp.violation.join('；') : resp.violation;
      return `研析请求未通过校验：${v || (resp.violations ?? []).join('；') || '字段不完整'}`;
    }
    case 'model_failed':
      return `推理席位不可用（请稍后再试），研析未产生回复，可重试。`;
    case 'state_conflict':
      return '分析版本已变更（方剂已更新或弃用），本次研析基于旧建议被整体拒绝。请基于当前建议重新提问。';
    default:
      return resp.message || '研析未能完成，请重试。';
  }
}

export function describeAdjustFailure(resp: { result: string; message?: string; reason?: string; category?: string }): string {
  switch (resp.result) {
    case 'model_failed':
      return `调整候选生成失败（请稍后再试）。原方剂保留不变，仍可确认归档或保存草稿，可重试调整。`;
    case 'emergency_stop':
      return '调整候选命中安全红线（急症红旗或配伍禁忌），原方剂保留不变。';
    case 'state_conflict':
      return '分析版本已变更，调整请求被拒绝。原方剂保留不变，请基于当前建议重新研析。';
    case 'not_found':
      return '当前分析没有可调整的待确认方剂。';
    default:
      return resp.message || '调整未能完成，原方剂保留不变。';
  }
}

export function buildAdjustPrefill(lastAgentReply: string): string {
  return [
    '调整目标：',
    '（请简述希望调整的方向）',
    '',
    '交流中形成的建议：',
    lastAgentReply,
    '',
    '尚未确认的问题：',
    '（交流中提及的新症状/漏问项不会进入本轮推理；请先回四诊界面确认后再推演）',
  ].join('\n');
}

/** 三态裁定的中文表述（界面零工程术语） */
export const FACT_DECISION_LABEL: Record<FactDecision, string> = {
  observed: '确认为阳性',
  denied: '明确否认',
  unknown: '无法判断',
  discard: '忽略',
};

/**
 * 剂型替代候选的证据等级中文表述（2026-10-23 SPEC §4.2）。
 * 界面上不出现 kb_verified 之类工程枚举，只告诉操作者「这条依据有多硬」。
 */
export const EVIDENCE_LABEL: Record<string, string> = {
  kb_verified: '库内已收录',
  formula_derived: '按方剂库映射',
  unverified: '按治法推断 · 需核对说明书',
};

/** 多次确认时把服务端摘要合并为一句可直接提交的调整意见 */
export function mergeSummary(prev: string, next: string): string {
  if (!prev) return next;
  const trimmed = prev.replace(/请据此重新辨证并给出新的候选方案。?$/, '');
  return `${trimmed}${next}`;
}

export function readableAnalysisText(value: unknown) {
  const herbFields: Record<string, string> = { name: '药名', herb: '药名', processing: '炮制', role: '配伍说明', dose_gram: '剂量', dose_han: '剂量', dose_original: '原始剂量', conversion: '剂量折算' };
  return (typeof value === 'string' ? value : '')
    .replace(/\/?(?:inference\/)?herbs\/(\d+)((?:\/[a-z0-9_-]+)*)/gi, (_, index, path: string) => `方剂组成第 ${Number(index) + 1} 味${herbFields[path.split('/')[1]] ?? ''}`)
    .replace(/\bev-([a-z0-9][a-z0-9_-]*)\b/gi, (_, ref: string) => /^formula[-_]/i.test(ref) ? '参考方剂依据' : /^classic[-_]/i.test(ref) ? '参考典籍依据' : '参考依据')
    .replace(/\{\{[^}]*\}\}|(?:facts:)?\/(?:[^\s，。；、）)]+)|\.(?:observed|denied|unknown|unobserved)\.[^\s，。；、）)]+|相关内容/gi, '')
    .replace(/\[\s*[a-z][a-z0-9_-]*\s*\]|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b[：:]?/gi, '').trim();
}
