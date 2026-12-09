import { Ban } from 'lucide-react';
import type { AdjustDiff } from '../../../api/drafts';
import { DECISION_LABEL, Kv } from './ReviewDetails';

/** 新旧差异面板（2026-09-21 SPEC §6.5）：只展示有变化的条目 */
export function AdjustDiffPanel({ diff }: { diff: AdjustDiff }) {
  const syndrome = diff.syndrome_changed;
  const treatment = diff.treatment_changed;
  const doses = diff.suggested_doses_changed;
  const review = diff.review_decision_changed;
  const hasSyndrome = !!syndrome && syndrome.old !== syndrome.new;
  const hasTreatment = !!treatment && treatment.old !== treatment.new;
  const hasDoses = !!doses && doses.old !== doses.new;
  const hasReview = !!review && review.old !== review.new;
  const herbChanges =
    (diff.herbs_added?.length ?? 0) +
    (diff.herbs_removed?.length ?? 0) +
    (diff.dose_changes?.length ?? 0);
  if (!hasSyndrome && !hasTreatment && !herbChanges && !hasDoses && !hasReview) return null;
  return (
    <div className="panel" data-testid="adjust-diff-panel">
      <div className="panel-head">
        <span className="t-label">
          <Ban className="ic-14" /> 调整前后差异（新候选仍为待确认）
        </span>
      </div>
      <div className="panel-body">
        <div className="stack" style={{ marginTop: 'var(--s-3)' }}>
          {hasSyndrome && <Kv k="辨证结论变化" v={`${syndrome!.old ?? '—'} → ${syndrome!.new ?? '—'}`} />}
          {hasTreatment && <Kv k="治法变化" v={`${treatment!.old ?? '—'} → ${treatment!.new ?? '—'}`} />}
          {(diff.herbs_added?.length ?? 0) > 0 && (
            <Kv k="新增药味" v={(diff.herbs_added ?? []).join('、')} />
          )}
          {(diff.herbs_removed?.length ?? 0) > 0 && (
            <Kv k="删去药味" v={(diff.herbs_removed ?? []).join('、')} />
          )}
          {(diff.dose_changes?.length ?? 0) > 0 && (
            <Kv
              k="剂量变化"
              v={(diff.dose_changes ?? [])
                .map((d) => `${d.herb} ${d.old ?? '—'}→${d.new ?? '—'}`)
                .join('；')}
            />
          )}
          {hasDoses && (
            <Kv k="剂数变化" v={`${doses!.old ?? '—'} 剂 → ${doses!.new ?? '—'} 剂`} />
          )}
          {hasReview && (
            <Kv
              k="审核结论变化"
              v={`${DECISION_LABEL[review!.old ?? ''] ?? review!.old ?? '—'} → ${
                DECISION_LABEL[review!.new ?? ''] ?? review!.new ?? '—'
              }`}
            />
          )}
        </div>
      </div>
    </div>
  );
}
