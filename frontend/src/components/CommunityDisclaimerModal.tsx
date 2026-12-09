import { useState } from 'react';

export const DISCLAIMER_KEY = 'tcm_community_disclaimer_v1';
export function hasAcceptedDisclaimer(): boolean {
  try { return typeof window !== 'undefined' && window.localStorage.getItem(DISCLAIMER_KEY) === 'accepted'; }
  catch { return false; }
}

export default function CommunityDisclaimerModal({ onAccepted }: { onAccepted?: () => void }) {
  const [accepted, setAccepted] = useState(hasAcceptedDisclaimer);
  const [checked, setChecked] = useState(false);
  if (accepted) return null;
  return <div style={{ position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,.65)', display: 'grid', placeItems: 'center', padding: 24 }}>
    <section onKeyDown={event => {
      if (event.key !== 'Tab') return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])'));
      const index = controls.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
    }} role="dialog" aria-modal="true" aria-labelledby="community-disclaimer-title" style={{ background: 'var(--bg-panel, white)', color: 'var(--text, black)', padding: 28, maxWidth: 600, borderRadius: 12 }}>
      <h2 id="community-disclaimer-title">社区版使用须知与免责声明</h2>
      <p>本工具为开源中医研析与辅助学习工作台，<strong>非医疗诊断、非处方建议</strong>。</p>
      <p>任何判断、采纳与最终签收权均归属操作者本人，遇急重症请立即就医。</p>
      <p>第三方大模型 API 密钥由用户自行配置，调用费用自理，本软件零遥测、不回传数据。主动调用模型时，相关输入会发送至您配置的模型服务。</p>
      <label><input autoFocus type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />我已阅读并知情同意</label>
      <p><button className="btn btn-primary" disabled={!checked} onClick={() => {
        try { window.localStorage.setItem(DISCLAIMER_KEY, 'accepted'); } catch { /* 存储不可用时仅在本次会话确认。 */ }
        setAccepted(true); onAccepted?.();
      }}>我已知情并同意进入</button></p>
    </section>
  </div>;
}
