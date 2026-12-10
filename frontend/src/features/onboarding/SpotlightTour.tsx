import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react';
import builtinCatalog from '../../../../config/ui/provider-catalog.json';
import { applyTourStep, finishTour } from './demoCase';
import { buildAgentHelperPrompt, type ProviderCatalogData } from './agentHelperPrompt';
import { apiGet } from '../../lib/client';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import './SpotlightTour.css';

interface TourStepDef {
  selector: string;
  fallbackSelector?: string;
  placement: 'right-of-target' | 'top-right-of-target' | 'above-target' | 'left-of-target' | 'below-left-of-target' | 'center';
  padding?: number;
  title: string;
  body: string;
  tip?: string;
}

const STEPS: TourStepDef[] = [
  {
    selector: '[data-tour-target="left-rail"]',
    placement: 'right-of-target',
    title: '1. 建立健康档案与选择专科辨证目录',
    body: '真实工作台启动时左栏默认展开：您可以在这里创建或切换个人/家庭健康档案（社区版支持最多 8 份活跃档案，全部保存在本机 SQLite），并在下方点选对应的「专科辨证目录」作为本次研析锚点。',
    tip: '演示全程仅在内存中展示，绝不写入数据库，也不占用档案配额。',
  },
  {
    selector: '.intake-col-primary',
    fallbackSelector: '[data-tour-target="center-intake"]',
    placement: 'right-of-target',
    padding: 8,
    title: '2. 输入本次诉求与特征',
    body: '在中间主区左侧填写基本体征、主要不适与起病经过（当前以《伤寒论》太阳中风·桂枝汤证为例预填）；填完后点击右下角「进入固定四诊」即可进入下一步。',
  },
  {
    selector: '[data-tour-target="center-intake"]',
    placement: 'top-right-of-target',
    title: '3. 四诊采集与注意事项',
    body: '进入四诊阶段后，左栏会自动收起、为您腾出完整视野。按望（舌象色点矩阵）、闻、问（十问歌卡片）、切（脉象）逐项点选，完成后点右下角进入核对。',
    tip: '注意区分三态：「不确定」代表本人无法判断，「未采集」代表未查看，二者均不等于正常，避免把缺失信息误判为无异常。',
  },
  {
    selector: '[data-testid="trigger-inference"]',
    fallbackSelector: '.page-actions-row',
    placement: 'above-target',
    padding: 10,
    title: '4. 信息核对与发起 AI 推演',
    body: '核对上方汇总的档案与四诊事实无误后，点击下方高亮的「发起推演」按钮，系统便会启动三代理协同研析（采集整理 → 经典辨证推理 → 独立禁忌复核）。',
  },
  {
    selector: '[data-tour-target="right-results"]',
    placement: 'left-of-target',
    title: '5. 查看 AI 推演、典籍引用与独立复核',
    body: '推演开始与生成结果时，左栏保持收起、右栏自动展开。您可以在等待与查看阶段直接点击右栏顶部的《伤寒论》典籍条文核对原文出处，并查看独立复核给出的绿/黄/红标与禁忌提醒。',
    tip: '现在就可以直接点击右栏「对症典籍参考」条文体验原文弹窗。',
  },
  {
    selector: '[data-testid="seg-right-panel"]',
    fallbackSelector: '[data-tour-target="right-results"]',
    placement: 'below-left-of-target',
    padding: 8,
    title: '6. 与 AI 探讨化裁，并由人工最终确认',
    body: '点击上方高亮的「研析结果 / AI 讨论」切换页签，即可针对方证思路与药味加减向 AI 深入追问；所有研析结论必须由人工核对确认，AI 仅作辅助研习。',
  },
  {
    selector: '',
    placement: 'center',
    title: '最后一步：配置大模型（LLM）即可开启真实研析',
    body: '引导演示到此结束。若要运行真实的 AI 辨证与对话，您需要填入一个 OpenAI 兼容的模型 API Key——可直接填写已有密钥，或从下方挑一家平台注册领取新手额度，也可一键复制指令让豆包 / WorkBuddy 帮您代配。',
  },
];

const FINAL_STEP_INDEX = STEPS.length - 1;

type Rect = { top: number; left: number; width: number; height: number };

function computeCardStyle(placement: TourStepDef['placement'], rect: Rect | null): CSSProperties | undefined {
  if (placement === 'center' || !rect) return undefined;
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const cardWidth = 370;

  if (placement === 'right-of-target') {
    const left = Math.min(vw - cardWidth - 24, Math.max(20, rect.left + rect.width + 20));
    const top = Math.min(vh - 340, Math.max(72, rect.top + 16));
    return { top, left, width: cardWidth };
  }

  if (placement === 'left-of-target') {
    const left = Math.max(20, rect.left - cardWidth - 20);
    const top = Math.min(vh - 360, Math.max(72, rect.top + 24));
    return { top, left, width: cardWidth };
  }

  if (placement === 'above-target') {
    const right = Math.max(20, vw - (rect.left + rect.width));
    const bottom = Math.max(96, vh - rect.top + 18);
    return { right, bottom, width: cardWidth };
  }

  if (placement === 'below-left-of-target') {
    const left = Math.min(vw - cardWidth - 24, Math.max(20, rect.left - 180));
    const top = Math.min(vh - 300, rect.top + rect.height + 18);
    return { top, left, width: cardWidth };
  }

  // top-right-of-target: stay at upper-right of the highlighted area, completely clear of bottom action bar
  const right = Math.max(24, vw - (rect.left + rect.width) + 20);
  const top = Math.min(vh - 360, Math.max(88, rect.top + 56));
  return { top, right, width: cardWidth };
}

export default function SpotlightTour() {
  const [step, setStep] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [catalog, setCatalog] = useState<ProviderCatalogData>(builtinCatalog as ProviderCatalogData);
  const [copied, setCopied] = useState(false);

  const current = STEPS[step];
  const isFinalStep = step === FINAL_STEP_INDEX;

  // Apply real Workbench store state for the current step (left/right collapse/expand + real step view)
  useEffect(() => {
    applyTourStep(step);
  }, [step]);

  // Measure target rect reliably after panel transitions settle
  useLayoutEffect(() => {
    if (isFinalStep) {
      setRect(null);
      return;
    }
    const measure = () => {
      const el =
        (current.selector ? document.querySelector(current.selector) : null) ??
        (current.fallbackSelector ? document.querySelector(current.fallbackSelector) : null);
      const box = el?.getBoundingClientRect();
      const pad = current.padding ?? 0;
      setRect(
        box && box.width > 1 && box.height > 1
          ? {
              top: Math.max(0, box.top - pad),
              left: Math.max(0, box.left - pad),
              width: box.width + pad * 2,
              height: box.height + pad * 2,
            }
          : null,
      );
    };
    measure();
    const rafId = window.requestAnimationFrame(measure);
    const settleTimer = window.setTimeout(measure, 180);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [step, isFinalStep, current.selector, current.fallbackSelector, current.padding]);

  // Escape rule: on Steps 1-6 jump to final LLM reminder; on final step exit completely
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!isFinalStep) {
        setStep(FINAL_STEP_INDEX);
      } else {
        finishTour('skipped');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isFinalStep]);

  const handleCopyPrompt = async () => {
    const text = buildAgentHelperPrompt(catalog);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2400);
  };

  const cardStyle = computeCardStyle(current.placement, rect);

  return (
    <div className="tcm-guide-spot">
      {!isFinalStep && rect && (
        <>
          <div className="tcm-guide-spot-hole" style={rect} />
          <div className="tcm-guide-spot-ring" style={rect} />
        </>
      )}
      {isFinalStep && <div className="tcm-guide-backdrop" />}
      <section
        className={`tcm-guide-card${isFinalStep || !rect ? ' is-centered' : ''}${isFinalStep ? ' is-final' : ''}`}
        role="dialog"
        aria-label="新手体验向导"
        data-tour-step={step + 1}
        data-card-side={isFinalStep ? 'center' : step >= 4 ? 'left' : 'right'}
        style={cardStyle}
      >
        <p className="tcm-guide-meta">
          {isFinalStep ? '引导收尾 · 配置大模型提醒' : `${step + 1} / ${STEPS.length} · 真实工作台交互演示`}
        </p>
        <h2>{current.title}</h2>
        <p>{current.body}</p>
        {current.tip && <p className="tcm-guide-tip">{current.tip}</p>}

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
              {catalog.disclosure && <p className="tcm-guide-disclosure">{catalog.disclosure}</p>}
            </div>

            <div className="tcm-guide-section tcm-guide-agent-box">
              <div>
                <div className="tcm-guide-section-title">不太会填 API 配置？让本地 AI 助手帮您配</div>
                <p className="tcm-guide-hint">
                  复制下方指令粘贴到豆包、WorkBuddy 等 Agent 对话框，助手会一步步引导并帮您完成配置。
                </p>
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
          {step > 0 && (
            <button type="button" className="btn" onClick={() => setStep(step - 1)}>
              上一步
            </button>
          )}
          {!isFinalStep ? (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setStep(FINAL_STEP_INDEX)}
              >
                结束引导
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setStep(step + 1)}
              >
                {step === FINAL_STEP_INDEX - 1 ? '完成并配置 AI' : '下一步'}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => finishTour('done')}>
                稍后自己配置，先逛逛
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  finishTour('done');
                  useWorkbenchStore.getState().openSettings();
                   window.dispatchEvent(new CustomEvent('tcm:settings-model'));
                }}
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
