import { useEffect, useState } from 'react';
import { projectAnalysisRun } from '../../store/analysisRun';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const labels = ['检索参考', '推理辨证', '独立复核', '研析就绪'];
const steps = { preflight: -1, retrieval: 0, reasoning: 1, review: 2, publish: 2 };

export default function AgentProgress() {
  const { analysisRun, agents } = useWorkbenchStore();
  const run = analysisRun.activeRun;
  const [, tick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const p = projectAnalysisRun(analysisRun);
  const active = !!run && ['preflight', 'retrieval', 'reasoning', 'reasoning_visible', 'reviewing', 'publishing'].includes(run.state);
  useEffect(() => {
    if (!active || analysisRun.interrupted) return;
    const timer = window.setInterval(() => tick(n => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active, analysisRun.interrupted]);
  const index = run ? run.state === 'ready' || p.effective ? 3 : run.state === 'blocked' && !run.reasoning ? -1 : p.stage ? steps[p.stage] : -1
    : agents.review === 'done' ? 3 : agents.review === 'run' ? 2 : agents.reasoning === 'run' ? 1 : -1;
  const seconds = Math.floor(p.elapsedMs / 1000);
  const act = async (action: () => Promise<void>) => {
    setBusy(true); setFailed(false);
    try { await action(); } catch { setFailed(true); } finally { setBusy(false); }
  };
  const store = useWorkbenchStore.getState();
  if (!run && !store.pendingRun) return <div className="agents">{([
    ['分析席', 'intake'], ['推理辨证席', 'reasoning'], ['审核质控席', 'review'],
  ] as const).map(([label, seat]) => <div key={seat} className="agent-row" data-state={agents[seat]}><span className="ar-name">{label}</span><span className="ar-state">{{ wait: '待运行', run: '运行中', done: '完成', stop: '安全停止' }[agents[seat]]}</span></div>)}</div>;
  return <section data-testid="p2-run-steps" className="p2-run-steps">
    <ol aria-live="polite">{labels.map((label, i) => <li key={label} data-step-state={i < index || index === 3 ? 'done' : i === index ? 'current' : 'waiting'} aria-current={i === index ? 'step' : undefined}>{label}</li>)}</ol>
    {run && <span>已用 {String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}</span>}
    {(p.reasoningElapsedMs != null || p.reviewElapsedMs != null) && <div className="t-meta" aria-label="分项耗时">
      {p.reasoningElapsedMs != null && <span>推理推演：{run?.state === 'reasoning' && !analysisRun.interrupted ? '进行中 ' : ''}{(p.reasoningElapsedMs / 1000).toFixed(1)}s</span>}
      {p.reasoningElapsedMs != null && p.reviewElapsedMs != null && ' · '}
      {p.reviewElapsedMs != null && <span>安全复核：{run?.state === 'reviewing' && !analysisRun.interrupted ? '进行中 ' : ''}{(p.reviewElapsedMs / 1000).toFixed(1)}s</span>}
    </div>}
    {analysisRun.interrupted ? <div role="status">连接中断，正在核对进度 <button className="btn" disabled={busy} onClick={() => void act(store.recoverRun)}>重新核对</button></div> : <div aria-live="polite">
      {(!run || run.state === 'preflight') && '正在准备本次分析'}
      {run?.state === 'failed_reasoning' && '建议暂未生成'}
      {run?.state === 'failed_review' && '建议已保留，复核未完成，暂不能归档'}
      {run?.state === 'cancelled' && '本次分析已取消'}
      {run?.state === 'failed_other' && '本次分析暂未完成，请核对进度'}
      {active && p.stageElapsedMs > 35000 && <p>本步用时较长，仍在处理。{p.canCancel && '你可以继续等待或取消本次分析。'}</p>}
    </div>}
    {p.canCancel && <button className="btn" disabled={busy} onClick={() => void act(store.cancelRun)}>取消本次推演</button>}
    {p.canRetryReview ? <button className="btn" disabled={busy} onClick={() => void act(store.retryReview)}>重新复核</button> : p.canRetryReasoning && <button className="btn" disabled={busy} onClick={() => void act(store.retryReasoning)}>重新推演</button>}
    {failed && <p role="alert">操作暂未确认，请核对当前进度后再试。</p>}
  </section>;
}
