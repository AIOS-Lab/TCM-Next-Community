import type { Review } from '../../../types/api';
import { StageReviewDetails } from './ReviewDetails';

export function RiskConfirmDialog({ stageReview, kept, isSubmitting, onClose, onAccept }: {
  stageReview?: Review | null;
  kept: boolean;
  isSubmitting: boolean;
  onClose: () => void;
  onAccept: () => void;
}) {
  return (
      <div className="p2-risk" role="dialog" aria-modal="true" aria-labelledby="p2-risk-title" data-testid="p2-risk-confirm" onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
        <h3 id="p2-risk-title">确认理解复核提示</h3>
        {stageReview && <StageReviewDetails review={stageReview} blocked={false} />}
        {kept && <p>本轮未重新生成，保留当前方案及原复核提示。</p>}
        <button autoFocus className="btn" onClick={onClose}>返回查看</button>
        <button className="btn" disabled={isSubmitting} onClick={onAccept}>我已阅读并理解提示，继续归档</button>
      </div>
  );
}
