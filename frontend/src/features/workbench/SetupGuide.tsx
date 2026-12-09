import React, { useEffect, useRef, useState } from 'react';
import { X, RefreshCw, Settings } from 'lucide-react';
import { sampleRequest } from '../../api/feedback';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
type StepId = 'orientation' | 'dependencies' | 'models' | 'authorization' | 'capabilities';
interface Setup { schema_version: 'sample_setup.v1'; version: number; steps: { id: StepId; status: string }[]; next_step: StepId | null; ready_features: string[]; repair_reasons: string[] }
const labels: Record<StepId, string> = { orientation: '使用与安全提示', dependencies: '检查本机依赖', models: '配置模型', authorization: '本地测试授权', capabilities: '核对可用能力' };
const statusLabels: Record<string, string> = { pending: '待处理', completed: '已完成', skipped: '已跳过', ready: '已就绪', failed: '待修复', blocked: '暂不可用' };
const reasonLabels: Record<string, string> = {
  dependency_not_ready: '本机知识资料或 SQLite 本地存储尚未就绪',
  openviking_not_ready: '本地知识资料尚未就绪，社区版无需启动额外存储服务',
  model_not_configured: '模型路由或凭据尚未配置',
  authorization_required: '尚未加载本地测试授权',
  orientation_pending: '尚未确认使用与安全提示',
};
const featureLabels: Record<string, string> = {
  knowledge_read: '典籍与知识检索',
  profile_archive: '健康档案读写',
  ai_inference: 'AI 辨证推演',
  follow_up: '复诊连续分析',
};
export default function SetupGuide({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<Setup>(); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [read, setRead] = useState(false); const [step, setStep] = useState<StepId>('orientation');
  const pending = useRef<{ command_id: string; expected_version: number; step_id: StepId; action: string }>();
  async function load() {
    const data = await sampleRequest<Setup>('/system/setup');
    if (data.schema_version !== 'sample_setup.v1') throw new Error('向导状态不可读取');
    setView(data); setStep(data.next_step || 'capabilities');
  }
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : '向导操作失败'); } finally { setBusy(false); } };
  useEffect(() => { void run(load); }, []);
  async function update(action: string) {
    if (!view) return;
    if (!pending.current || pending.current.expected_version !== view.version || pending.current.step_id !== step || pending.current.action !== action) pending.current = { command_id: crypto.randomUUID(), expected_version: view.version, step_id: step, action };
    const data = await sampleRequest<Setup>('/system/setup', pending.current, 'PATCH');
    if (data.schema_version !== 'sample_setup.v1') throw new Error('服务端未确认向导操作');
    pending.current = undefined; setView(data); setStep(data.next_step || 'capabilities');
  }
  return <section role="dialog" aria-modal="true" aria-label="首次使用向导" className="sample-panel">
    <header className="sample-row"><h2>首次使用与修复引导</h2><button className="btn btn-sm" aria-label="关闭首次使用向导" onClick={onClose}><X size={16} /></button></header>
    <p>可以跳过并进入浏览。跳过不授予模型计算权益，也不代表依赖已就绪。</p>
    {error && <p role="alert" className="sample-error">{error}</p>}
    <nav className="sample-row">{view?.steps.map(s => <button className="btn btn-sm" key={s.id} aria-pressed={step === s.id} onClick={() => setStep(s.id)}>{labels[s.id]} · {statusLabels[s.status] ?? '待确认'}</button>)}</nav>
    <h3>{labels[step]}</h3>
    {step === 'orientation' && <><p>新建分析前核对本次诉求与特征。健康档案用于查看历史，反馈近况不等于正式出方。推荐不等于采纳，终审归档不等于服药。现实危急重症请立即线下急救；本工具不替代专业诊疗。</p><label><input type="checkbox" checked={read} onChange={e => setRead(e.target.checked)} />我已阅读使用与安全提示</label></>}
    {step === 'dependencies' && <p>检查本机服务、SQLite 本地存储、知识资产与安全规则。未就绪项会如实保留原因，不会显示为已验证。</p>}
    {step === 'models' && <p>在系统设置配置三席模型与自有凭据。配置存在不代表连通性已验证，只有显式测试才会调用模型。</p>}
    {step === 'authorization' && <p>当前为本地测试授权，不是正式商业签名。可进入设置加载测试码或跳过；未授权时不能据“跳过”获得权益。</p>}
    <p>当前实际可用：{view?.ready_features.map(f => featureLabels[f] ?? (/^[a-z0-9_.-]+$/i.test(f) ? '已配置基础能力' : f)).join('、') || '暂无已证明可用能力'}</p>
    {Boolean(view?.repair_reasons.length) && <aside><h4>待修复原因</h4><ul>{view?.repair_reasons.map(reason => <li key={reason}>{reasonLabels[reason] ?? (/^[a-z0-9_.-]+$/i.test(reason) ? '存在未就绪项，请检查本机服务与设置' : reason)}</li>)}</ul></aside>}
    <div className="sample-row"><button className="btn" disabled={busy} onClick={() => void run(load)}><RefreshCw size={14} />重新检查</button><button className="btn" onClick={() => { useWorkbenchStore.getState().openSettings(); onClose(); }}><Settings size={14} />打开系统设置</button><button className="btn" disabled={busy || !view || (step === 'orientation' && !read)} onClick={() => void run(() => update('complete'))}>确认此步完成</button><button className="btn" disabled={busy || !view} onClick={() => void run(() => update('skip'))}>跳过此步</button><button className="btn" disabled={busy || !view} onClick={() => void run(() => update('reopen'))}>重新办理此步</button></div>
    {view?.next_step === null && <p role="status">向导步骤已处理，可关闭；实时故障与能力仍以健康检查为准。</p>}
  </section>;
}
