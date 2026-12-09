import { useState } from 'react';
import { startDemo, ONBOARDING_KEY } from '../features/onboarding/demoCase';

export const DISCLAIMER_KEY = 'tcm_community_disclaimer_v1';
export function hasAcceptedDisclaimer(): boolean {
  try { return typeof window !== 'undefined' && window.localStorage.getItem(DISCLAIMER_KEY) === 'accepted'; }
  catch { return false; }
}
export default function CommunityDisclaimerModal({ onAccepted }: { onAccepted?: () => void }) {
  const [accepted, setAccepted] = useState(hasAcceptedDisclaimer);
  const [checked, setChecked] = useState(false);
  const accept = (demo: boolean) => {
    try {
      localStorage.setItem(DISCLAIMER_KEY, 'accepted');
      if (!demo) localStorage.setItem(ONBOARDING_KEY, 'skipped');
    } catch { /* 存储不可用时仅在本次会话确认。 */ }
    setAccepted(true);
    if (demo) startDemo();
    onAccepted?.();
  };
  if (accepted) return null;
  return <div style={{ position: 'fixed', inset: 0, zIndex: 10001, background: 'rgba(0,0,0,.65)', display: 'grid', placeItems: 'center', padding: 24 }}>
    <section onKeyDown={event => {
      if (event.key !== 'Tab') return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])'));
      const index = controls.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
    }} role="dialog" aria-modal="true" aria-labelledby="community-disclaimer-title" style={{ background: 'var(--bg-panel, white)', color: 'var(--text, black)', padding: 28, maxWidth: 600, maxHeight: '90dvh', overflow: 'auto', borderRadius: 12 }}>
      <h2 id="community-disclaimer-title">社区版使用须知与免责声明</h2>
      <p>本工具辅助中医研习，<strong>非医疗诊断、非处方建议</strong>。任何判断、采纳与人工最终签收均由操作者负责，遇急重症请立即就医。</p>
      <p>第三方大模型 API 密钥自备，调用费用自理。零个人健康数据上传；仅含可在设置中一键关闭的匿名随机标识安装/运行统计。主动调用模型时，相关输入会发送至您配置的模型服务。</p>
      <label><input autoFocus type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />我已阅读并知情同意</label>
      <p><button className="btn btn-primary" disabled={!checked} onClick={() => accept(true)}>我已知情，用内置案例体验完整流程（30 秒）</button></p>
      <p><button className="btn" disabled={!checked} onClick={() => accept(false)}>我已知情，直接进入工作台</button></p>
    </section>
  </div>;
}
