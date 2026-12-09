import type { Review } from '../../../types/api';
import { readableAnalysisText } from '../ConsultPanel';

export const Kv = ({ k, v }: { k: string; v: string }) => (
  <div className="kv">
    <span className="k">{k}</span>
    <span className="v t-mono">{v}</span>
  </div>
);

/**
 * 裁决/事实来源的中文表述（R3-4 §5.3）：界面零工程术语。
 * 原始枚举值只用于程序判断，绝不直接渲染给操作者。
 */
export const DECISION_LABEL: Record<string, string> = {
  pass: '通过',
  retry: '存在争议 · 重推',
  soft_risk: '存在风险 · 待裁决',
  low_confidence: '低置信度待裁决',
  hard_stop: '硬拦截',
};

function TextList({ values, firstTestId }: { values: (string | null | undefined)[]; firstTestId?: string }) {
  const texts = [...new Set(values.map(readableAnalysisText).filter(Boolean))];
  return texts.length ? <ul>{texts.map((text, index) => <li key={text} data-testid={index === 0 ? firstTestId : undefined}>{text}</li>)}</ul> : null;
}

export function StageReviewDetails({ review, blocked, retry }: { review: Review; blocked: boolean; retry?: { retry_reasons: string[]; objections: string[]; correction_requests: string[] } | null }) {
  const band = blocked ? '有安全风险，当前建议不能归档' : review.band === 'green' ? '本次未发现明显问题' : review.band === 'amber' ? '有事项需留意' : review.band === 'red' ? '有风险需核对' : '本次未提供风险等级';
  const values = review.readable_opinions ?? [review.opinion, review.classical_note, review.modern_note,
    ...(review.issues ?? []).flatMap(issue => [issue.target, issue.description, issue.correction_request]),
    ...(retry?.retry_reasons ?? []), ...(retry?.objections ?? []), ...(retry?.correction_requests ?? []),
    ...(review.objections ?? []), ...(review.unresolved_conflicts ?? []),
    ...(review.unchecked ?? []).map(item => `未核查：${readableAnalysisText(item.reason) || '未提供原因'}`),
    review.challenge, review.challenge_result_reason, review.confidence_display];
  return <><p><strong>{band}</strong></p><TextList values={values} firstTestId="review-opinion-text" /></>;
}
