import { AlertCircle, Loader2, Wand2 } from 'lucide-react';
import { operatorMessage } from '../../../lib/operatorMessage';

export function AdjustNotice({ adjustNotice }: { adjustNotice: string | null }) {
  return <>
        {adjustNotice && (
          <div className="alert alert-warning" style={{ marginTop: 'var(--s-3)' }}>
            <AlertCircle className="ic a-icon" />
            <div>
              <div className="a-title">调整未完成</div>
              <div className="a-body">{operatorMessage(adjustNotice)}</div>
            </div>
          </div>
        )}
  </>;
}

type Props = { adjustOpen: boolean; adjustText: string; isAdjusting: boolean; setAdjustText: (value: string) => void; setAdjustOpen: (value: boolean) => void; submitAdjust: () => Promise<void>; };

export function AdjustComposer({ adjustOpen, adjustText, isAdjusting, setAdjustText, setAdjustOpen, submitAdjust }: Props) {
  return <>
        {adjustOpen && (
          <div
            data-testid="adjust-composer"
            style={{
              marginTop: 'var(--s-3)',
              padding: 'var(--s-3)',
              border: '0.5px solid var(--border-strong)',
              borderRadius: 'var(--r-md)',
              backgroundColor: 'var(--bg-panel-2)',
            }}
          >
            <div className="t-label" style={{ marginBottom: 'var(--s-2)' }}>
              调整摘要（可编辑 · 提交后生成新候选并独立审核，原方剂在新候选失败时保留）
            </div>
            <textarea
              data-testid="adjust-summary-input"
              value={adjustText}
              rows={8}
              onChange={(e) => setAdjustText(e.target.value)}
              disabled={isAdjusting}
              style={{
                width: '100%',
                padding: '8px',
                borderRadius: 'var(--r-sm)',
                border: '0.5px solid var(--border)',
                backgroundColor: 'var(--bg-input)',
                color: 'var(--text)',
                fontSize: 'var(--fs-12)',
                lineHeight: 1.6,
              }}
            />
            <div className="row" style={{ marginTop: 'var(--s-2)' }}>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => setAdjustOpen(false)}
                disabled={isAdjusting}
              >
                取消
              </button>
              <div className="spacer" />
              <button
                className="btn btn-primary btn-sm"
                data-testid="adjust-submit"
                onClick={() => void submitAdjust()}
                disabled={isAdjusting || !adjustText.trim()}
              >
                {isAdjusting ? (
                  <>
                    <Loader2 className="ic-14 spin" /> 生成新候选中…
                  </>
                ) : (
                  <>
                    <Wand2 className="ic-14" /> 确认并生成新候选
                  </>
                )}
              </button>
            </div>
          </div>
        )}
  </>;
}
