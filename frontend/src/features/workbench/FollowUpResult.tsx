import { hasCurrentFormula, noCurrentFormulaMessage, suggestedDoseLabel } from './recommendationDisplay';
// 肆 · 复诊结果驻留页：刷新后由后端待确认草稿恢复时，
// 本次复诊可能不再持有前端内存中的会话句柄，但结果与执行事实已经完整。
// 此时仍必须停留在复诊页，而不是把第三步的要素核对页搬到第四步。
import React from 'react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export default function FollowUpResult() {
  const facts = useWorkbenchStore((s) => s.confirmedFacts);
  const result = useWorkbenchStore((s) => s.result);
  const chiefComplaint = useWorkbenchStore((s) => s.chiefComplaint);
  const phase = useWorkbenchStore((s) => s.phase);

  const fact = (key: string) => text(facts[key]?.factVal);
  const inference = (result?.inference ?? {}) as Record<string, unknown>;

  const lastPrescription =
    fact('历史就诊基准.last_prescription_name') ||
    fact('历史就诊基准.prescription_name') ||
    fact('历史就诊基准.prescription.prescription_name') ||
    '未形成结构化记录';
  const lastSyndrome =
    fact('历史就诊基准.last_syndrome') ||
    fact('历史就诊基准.syndrome') ||
    fact('历史就诊基准.prescription.syndrome');
  const lastDoses =
    fact('历史就诊基准.suggested_doses_text') ||
    (fact('历史就诊基准.confirmed_doses') ? `${fact('历史就诊基准.confirmed_doses')} 剂` : '');
  const lastFrequency = fact('历史就诊基准.suggested_frequency_text');
  const execution = fact('实际服药执行.actual_description');
  const warning = fact('实际服药执行.coherence_warning');
  const complaint = fact('患者主诉') || chiefComplaint;
  const complaintItems = complaint
    .split('；')
    .map((item) => item.trim())
    .filter(Boolean);

  const syndrome = text(inference.syndrome) || '未返回证型';
  const prescription = text(inference.prescription_name) || '—';

  return (
    <div
      data-testid="followup-result" className="page-frame-content"
    >
      <header className="section-card review-hero">
        <h2>复诊结果</h2>
        <div className="section-muted">
          {hasCurrentFormula(inference) ? '药味与审核意见可在右栏查看。' : '审核意见可在右栏查看。'}
        </div>
      </header>

      <section className="section-card ui-section-card">
        <div className="t-label" style={{ marginBottom: 8 }}>上次建议与实际执行</div>
        <div style={{ display: 'grid', gap: 6, fontSize: 'var(--fs-13)' }}>
          <div><span style={{ color: 'var(--text-muted)' }}>上次方剂：</span>{lastPrescription}</div>
          {lastSyndrome && (
            <div><span style={{ color: 'var(--text-muted)' }}>上次辨证：</span>{lastSyndrome}</div>
          )}
          {(lastDoses || lastFrequency) && (
            <div>
              <span style={{ color: 'var(--text-muted)' }}>建议执行：</span>
              {[lastDoses, lastFrequency].filter(Boolean).join(' · ')}
            </div>
          )}
          <div><span style={{ color: 'var(--text-muted)' }}>实际执行：</span>{execution || '未回报实际执行情况'}</div>
          {warning && <div role="status">{warning}</div>}
        </div>
      </section>

      {complaintItems.length > 0 && (
        <section className="section-card ui-section-card">
          <div className="t-label" style={{ marginBottom: 8 }}>本次复诊核对</div>
          <div style={{ display: 'grid', gap: 6, fontSize: 'var(--fs-13)', color: 'var(--text-secondary)' }}>
            {complaintItems.map((item, index) => <div key={`${index}-${item}`}>{item}</div>)}
          </div>
        </section>
      )}

      <section className="section-card ui-section-card">
        <div className="section-card-title">
          {phase === 'closed' ? '本次复诊已归档' : '本次复诊建议已生成'}
        </div>
        <div style={{ display: 'grid', gap: 6, fontSize: 'var(--fs-13)' }}>
          <div><span style={{ color: 'var(--text-muted)' }}>本次辨证：</span>{syndrome}</div>
          {hasCurrentFormula(inference) ? <>
          <div><span style={{ color: 'var(--text-muted)' }}>AI 方剂建议：</span>{prescription}</div>
          <div><span style={{ color: 'var(--text-muted)' }}>建议剂数：</span>{suggestedDoseLabel(inference)}</div>
          </> : <div>{noCurrentFormulaMessage}</div>}
        </div>
        {phase !== 'closed' && (
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-secondary)' }}>
            当前建议尚未采纳保存；请在右栏审阅后完成确认。
          </div>
        )}
      </section>
    </div>
  );
}
