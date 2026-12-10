import { useEffect, useState } from 'react';
import builtinCatalog from '../../../../config/ui/provider-catalog.json';
import { apiGet } from '../../lib/client';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { buildAgentHelperPrompt, type ProviderCatalogData } from './agentHelperPrompt';
import { exitDemo, finishTour } from './demoCase';
import './SpotlightTour.css';

const steps = [
  ['left-rail', '档案与专科目录', '可管理最多 8 份健康档案，按专科目录开始研习；内置演示不占配额。'],
  ['center-intake', '主诉与四诊', '按三步流程整理主诉、四诊与待核对信息。这里已填入公版经典原文。'],
  ['right-results', '研析与独立复核', '查看六段式三代理研析与独立复核，最终由操作者本人签收。'],
  ['topbar-settings', '体验完成 · 连接您的 AI 服务', '您可以自行填入已有密钥、从下方挑一家平台注册领新手额度，或一键复制指令让豆包 / WorkBuddy 等本地助手帮您配好。'],
] as const;

const FALLBACK_CATALOG = builtinCatalog as ProviderCatalogData;

export default function SpotlightTour() {
  const [step, setStep] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [catalog, setCatalog] = useState<ProviderCatalogData>(FALLBACK_CATALOG);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    void apiGet<{ data?: ProviderCatalogData } & Partial<ProviderCatalogData>>('/system/cloud/providers')
      .then((res) => {
        if (!active) return;
        const candidate = res?.data?.providers ? res.data : res?.providers ? (res as ProviderCatalogData) : null;
        if (candidate && Array.isArray(candidate.providers) && candidate.providers.length > 0) {
          setCatalog(candidate);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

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
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('keydown', keydown);
    };
  }, [step]);

  const handleCopyPrompt = async () => {
    const text = buildAgentHelperPrompt(catalog);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    } catch {
      setCopied(true);
    }
  };

  const isFinalStep = step === 3;
  const cardTop = !isFinalStep && rect ? Math.max(12, Math.min(window.innerHeight - 260, rect.top + Math.min(rect.height, 100) + 16)) : undefined;

  return (
    <div className="tcm-guide-spot">
      {rect && <><div className="tcm-guide-spot-hole" style={rect} /><div className="tcm-guide-spot-ring" style={rect} /></>}
      <section
        className={`tcm-guide-card${isFinalStep || !rect ? ' is-centered' : ''}${isFinalStep ? ' is-final' : ''}`}
        role="dialog"
        aria-label="新手体验向导"
        style={!isFinalStep && rect ? { top: cardTop, right: 20 } : undefined}
      >
        <p className="tcm-guide-meta">{step + 1} / 4 · 按 Escape 随时退出</p>
        <h2>{steps[step][1]}</h2>
        <p>{steps[step][2]}</p>

        {isFinalStep && (
          <div className="tcm-guide-final-body" data-testid="tour-final-onboarding">
            <div className="tcm-guide-section">
              <div className="tcm-guide-section-title">还没有密钥？挑一家平台注册领新手额度</div>
              <div className="tcm-guide-provider-list">
                {catalog.providers.map((item) => (
                  <div key={item.id} className="tcm-guide-provider-item">
                    <div className="tcm-guide-provider-info">
                      <strong>{item.name}</strong>
                      <span className="tcm-guide-badge">{item.badge}</span>
                    </div>
                    <a
                      className="btn"
                      href={item.register_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      去注册
                    </a>
                  </div>
                ))}
              </div>
              <p className="tcm-guide-disclosure">{catalog.disclosure}</p>
            </div>

            <div className="tcm-guide-section tcm-guide-agent-box">
              <div>
                <div className="tcm-guide-section-title">不太会填 API 配置？让本地 AI 助手帮您配</div>
                <p className="tcm-guide-hint">复制下方指令粘贴到豆包、WorkBuddy 等 Agent 对话框，助手会一步步引导并帮您完成配置。</p>
              </div>
              <button
                type="button"
                className="btn"
                data-testid="tour-copy-agent-prompt"
                onClick={() => void handleCopyPrompt()}
              >
                {copied ? '已复制代配指令包' : '一键复制代配指令包'}
              </button>
            </div>
          </div>
        )}

        <div className="tcm-guide-actions">
          {step > 0 && <button type="button" className="btn" onClick={() => setStep(step - 1)}>上一步</button>}
          {!isFinalStep ? (
            <>
              <button type="button" className="btn" onClick={() => finishTour('skipped')}>退出引导</button>
              <button type="button" className="btn btn-primary" onClick={() => setStep(step + 1)}>下一步</button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => finishTour('done')}>稍后自己逛</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => { finishTour('done'); exitDemo(); useWorkbenchStore.getState().openSettings(); }}
              >
                去连接 AI 服务
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
