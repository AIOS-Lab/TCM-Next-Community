import { useEffect, useState } from 'react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { exitDemo, finishTour } from './demoCase';
import './SpotlightTour.css';

const steps = [
  ['left-rail', '档案与专科目录', '可管理最多 8 份健康档案，按专科目录开始研习；内置演示不占配额。'],
  ['center-intake', '主诉与四诊', '按三步流程整理主诉、四诊与待核对信息。这里已填入公版经典原文。'],
  ['right-results', '研析与独立复核', '查看六段式三代理研析与独立复核，最终由操作者本人签收。'],
  ['topbar-settings', '准备好后再连接 AI', '密钥自备，可在设置中连接 AI 服务。也可以继续离线浏览。'],
] as const;

export default function SpotlightTour() {
  const [step, setStep] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useEffect(() => {
    const update = () => {
      const box = document.querySelector(`[data-tour-target="${steps[step][0]}"]`)?.getBoundingClientRect();
      const next = box && box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth
        ? { left: box.left - 6, top: box.top - 6, width: box.width + 12, height: box.height + 12 } : null;
      setRect(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape') finishTour('skipped'); };
    const observer = new MutationObserver(update);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.addEventListener('keydown', keydown);
    update();
    return () => { observer.disconnect(); window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); window.removeEventListener('keydown', keydown); };
  }, [step]);
  const cardTop = rect ? Math.max(12, Math.min(window.innerHeight - 260, rect.top + Math.min(rect.height, 100) + 16)) : undefined;
  return <div className="tcm-guide-spot">
    {rect && <><div className="tcm-guide-spot-hole" style={rect} /><div className="tcm-guide-spot-ring" style={rect} /></>}
    <section className={`tcm-guide-card${rect ? '' : ' is-centered'}`} role="dialog" aria-label="新手体验向导" style={rect ? { top: cardTop, right: 20 } : undefined}>
      <p>{step + 1} / 4 · 按 Escape 随时退出</p><h2>{steps[step][1]}</h2><p>{steps[step][2]}</p>
      <div className="tcm-guide-actions">
        {step > 0 && step < 3 && <button type="button" className="btn" onClick={() => setStep(step - 1)}>上一步</button>}
        {step < 3 ? <><button type="button" className="btn" onClick={() => finishTour('skipped')}>退出引导</button><button type="button" className="btn" onClick={() => setStep(step + 1)}>下一步</button></> : <>
          <button type="button" className="btn" onClick={() => finishTour('done')}>稍后自己逛</button>
          <button type="button" className="btn" onClick={() => { finishTour('done'); exitDemo(); useWorkbenchStore.getState().openSettings(); }}>去连接 AI 服务</button>
        </>}
      </div>
    </section>
  </div>;
}
