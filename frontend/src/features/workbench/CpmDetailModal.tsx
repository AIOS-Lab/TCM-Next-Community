import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getCpmDetail, type CpmDetail } from '../../api/cpm';
import type { CPMAlternativeItem } from '../../types/api';
import { highlightHerbText, highlightDecoctionText, highlightRiskText } from './ResultFlow';

export function ReadingModal({ title, trigger, onClose, children }: {
  title: string; trigger: HTMLElement; onClose: () => void; children: ReactNode;
}) {
  const label = useId();
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    panel.current?.querySelector('button')?.focus();
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
      if (event.key !== 'Tab') return;
      const controls = panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex="0"]');
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!panel.current?.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    }
    document.addEventListener('keydown', handleKey);
    return () => { document.removeEventListener('keydown', handleKey); if (trigger.isConnected) trigger.focus(); };
  }, [trigger]);
  return createPortal(<div className="rs-reading-mask" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="rs-reading-modal" ref={panel} role="dialog" aria-modal="true" aria-labelledby={label}>
      <header className="rs-title-row"><h3 id={label}>{title}</h3><button type="button" className="btn btn-ghost" onClick={onClose}>关闭</button></header>
      {children}
    </section>
  </div>, document.body);
}

export default function CpmDetailModal({ product, trigger, onClose }: {
  product: CPMAlternativeItem; trigger: HTMLElement; onClose: () => void;
}) {
  const [item, setItem] = useState<CpmDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    void getCpmDetail(product).then(detail => { if (current) setItem(detail); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [product, attempt]);
  return <ReadingModal title={item?.product_name || product.product_name} trigger={trigger} onClose={onClose}>
    {failed ? <><p role="alert">标准条目暂不可读取，请稍后重试。</p><button className="btn" type="button" onClick={() => setAttempt(value => value + 1)}>重新读取</button></> : !item ? <p role="status">正在读取标准条目…</p> : <>
      <p>剂型：{item.form || '未记录'} · 标准出处：{item.source || '未记录'}</p>
      {([
        ['完整组成', item.composition_text], ['功能主治', item.efficacy], ['注意事项', item.precautions],
        ['不良反应', item.adverse_reactions], ['禁忌', item.contraindications],
        ['规格与用法用量', item.has_usage_spec !== false ? item.usage_spec : ''],
      ] as const).map(([label, value]) => value?.trim() && <section key={label} className="rs-detail-field"><h4>{label}</h4><p>{label === '完整组成' ? highlightHerbText(value) : label === '规格与用法用量' ? highlightDecoctionText(value) : label === '功能主治' ? value : highlightRiskText(value)}</p></section>)}
      {(item.has_usage_spec === false || !item.usage_spec?.trim()) && <p className="rs-detail-notice">国家标准条目暂未收录具体规格与用法用量，使用前请核对实物药盒及盒内说明书</p>}
    </>}
    {!!product.risk_notes?.length && <section className="rs-detail-field"><h4>本轮参考提醒</h4><ul>{product.risk_notes.map((note, index) => <li key={index}>{highlightRiskText(note)}</li>)}</ul></section>}
  </ReadingModal>;
}
