import { Check, Loader2 } from 'lucide-react';
import { operatorMessage } from '../../../lib/operatorMessage';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import type { FactDecision } from '../../../api/drafts';
import { FACT_DECISION_LABEL } from './formatting';

type Props = { factCandidates: ReturnType<typeof useWorkbenchStore.getState>['factCandidates']; confirming: string | null; confirmNotice: string | null; decide: (item: { fact_key: string; fact_val: string }, decision: FactDecision) => Promise<void>; };

export function FactCandidates({ factCandidates, confirming, confirmNotice, decide }: Props) {
  return <>
        {/* 交流中浮现的待确认事实（§6.3）：一次点击完成三态裁定，未确认前不入推理信封 */}
        {factCandidates.length > 0 && (
          <div
            data-testid="fact-candidates"
            style={{
              marginTop: 'var(--s-3)',
              padding: 'var(--s-3)',
              border: '0.5px solid var(--gold-border, var(--border-strong))',
              borderRadius: 'var(--r-md)',
              backgroundColor: 'var(--bg-panel-2)',
            }}
          >
            <div className="t-label" style={{ marginBottom: 'var(--s-2)' }}>
              交流中发现的待确认事实（{factCandidates.length} 条 · 确认后才进入推演）
            </div>
            {factCandidates.map((c) => {
              const token = `${c.fact_key}|${c.fact_val}`;
              return (
                <div
                  key={token}
                  data-testid="fact-candidate-item"
                  style={{
                    padding: '6px 8px',
                    marginBottom: '6px',
                    borderRadius: 'var(--r-sm)',
                    backgroundColor: 'var(--bg-elevated)',
                    border: '0.5px solid var(--border-subtle)',
                  }}
                >
                  <div style={{ fontSize: 'var(--fs-12)', fontWeight: 600 }}>
                    {c.fact_key.replace('四诊.', '')}
                    <span style={{ marginLeft: '6px', color: 'var(--accent)' }}>{c.fact_val}</span>
                  </div>
                  {c.basis && (
                    <div className="t-meta" style={{ marginTop: '2px' }}>
                      依据：{c.basis}
                    </div>
                  )}
                  <div className="row" style={{ marginTop: '4px', gap: '6px' }}>
                    {(['observed', 'denied', 'unknown', 'discard'] as FactDecision[]).map((d) => (
                      <button
                        key={d}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        data-testid={`fact-decide-${d}`}
                        disabled={confirming === token}
                        onClick={() => void decide(c, d)}
                      >
                        {FACT_DECISION_LABEL[d]}
                      </button>
                    ))}
                    {confirming === token && <Loader2 className="ic-14 spin" />}
                  </div>
                </div>
              );
            })}
            {factCandidates.length > 1 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                data-testid="fact-decide-all-observed"
                disabled={!!confirming}
                onClick={() => {
                  const items = [...useWorkbenchStore.getState().factCandidates];
                  void (async () => {
                    for (const item of items) {
                      // 逐条确认（服务端逐次落账，保持账本可追溯）
                      // eslint-disable-next-line no-await-in-loop
                      await decide(item, 'observed');
                    }
                  })();
                }}
              >
                全部确认为阳性
              </button>
            )}
          </div>
        )}

        {confirmNotice && (
          <div className="t-meta" data-testid="fact-confirm-notice" style={{ marginTop: 'var(--s-2)' }}>
            <Check className="ic-14" color="var(--success)" /> {operatorMessage(confirmNotice)}
          </div>
        )}
  </>;
}
