import { operatorMessage } from '../../../lib/operatorMessage';
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, RefreshCw, SendHorizonal, Sparkles, Wand2, X } from 'lucide-react';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import { consultCommand } from '../../../api/consult';
import {
  adjustCommand,
  confirmFacts,
  type AdjustDiff,
  type FactDecision,
  type FactDecisionItem,
} from '../../../api/drafts';
import { genId } from '../../../lib/id';
import type { FinalPack, ConsultResponse } from '../../../types/api';
import { buildFactLayers } from './factLayers';
import { describeFailure, describeAdjustFailure, buildAdjustPrefill, FACT_DECISION_LABEL, EVIDENCE_LABEL, mergeSummary } from './formatting';
import { FactCandidates } from './FactCandidates';
import { AdjustComposer, AdjustNotice } from './AdjustComposer';

export function FormalConsultPanel() {
  const workflowId = useWorkbenchStore((s) => s.workflowId);
  const profileId = useWorkbenchStore((s) => s.profileId);
  const episodeId = useWorkbenchStore((s) => s.episodeId);
  const phase = useWorkbenchStore((s) => s.phase);
  const backendDraft = useWorkbenchStore((s) => s.backendDraft);
  const setBackendDraft = useWorkbenchStore((s) => s.setBackendDraft);
  const setConfirmMeta = useWorkbenchStore((s) => s.setConfirmMeta);
  const messages = useWorkbenchStore((s) => s.consultMessages);
  const state = useWorkbenchStore((s) => s.consultState);
  const adjustState = useWorkbenchStore((s) => s.adjustState);
  const pushConsultMessage = useWorkbenchStore((s) => s.pushConsultMessage);
  const setConsultState = useWorkbenchStore((s) => s.setConsultState);
  const resetConsult = useWorkbenchStore((s) => s.resetConsult);
  const setAdjustState = useWorkbenchStore((s) => s.setAdjustState);
  const applyAdjustResult = useWorkbenchStore((s) => s.applyAdjustResult);
  const pushThinking = useWorkbenchStore((s) => s.pushThinking);
  const factCandidates = useWorkbenchStore((s) => s.factCandidates);
  const setFactCandidates = useWorkbenchStore((s) => s.setFactCandidates);
  // 界面当前显示的待终审方案与事实层：研析对象就是操作者屏幕上所见，
  // 随请求下传以便服务端在无草稿/重启后仍能恢复上下文继续交流。
  const currentResult = useWorkbenchStore((s) => s.result);
  const currentReview = useWorkbenchStore((s) => s.review);
  const currentDecision = useWorkbenchStore((s) => s.decision);
  const confirmedFacts = useWorkbenchStore((s) => s.confirmedFacts);
  const ensureEncounterScope = useWorkbenchStore((s) => s.ensureEncounterScope);

  const [text, setText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [lastAsk, setLastAsk] = useState<{ text: string; commandId: string } | null>(null);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustText, setAdjustText] = useState('');
  const [adjustNotice, setAdjustNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmNotice, setConfirmNotice] = useState<string | null>(null);
  /** 已确认事实的累计调整意见：操作者确认任意一条后即可一步重推 */
  const [rerunSummary, setRerunSummary] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, state, adjustState]);

  const send = async (ask: string, commandId?: string) => {
    const question = ask.trim();
    if (!question || state === 'running') return;
    const cid = commandId ?? genId('cst');
    const startedAtWorkflow = workflowId;
    const startedAtGeneration = useWorkbenchStore.getState().generationId;
    // 纪元快照：即使 generationId 为 null（未保存草稿窗口），弃用/调整/新推演仍会自增纪元，
    // 在途的旧方案交流响应据此被整体丢弃（2026-09-21 SPEC §5.4）
    const startedAtEpoch = useWorkbenchStore.getState().encounterEpoch;
    setLastAsk({ text: question, commandId: cid });
    setNotice(null);
    pushConsultMessage({
      messageId: genId('m'),
      role: 'operator',
      text: question,
      references: [],
      createdAt: Date.now(),
    });
    setText('');
    setConsultState('running');

    let resp: ConsultResponse;
    try {
      resp = await consultCommand({
        workflowId: startedAtWorkflow,
        profileId,
        episodeId,
        draftId: backendDraft?.draftId ?? null,
        generationId: startedAtGeneration,
        message: question,
        commandId: cid,
        currentCandidate: currentResult,
        factLayers: buildFactLayers(confirmedFacts),
        currentReview,
        currentDecision,
      });
    } catch (e) {
      // 传输层异常同样如实呈现，不伪造回复
      const st = useWorkbenchStore.getState();
      if (
        st.workflowId === startedAtWorkflow &&
        st.generationId === startedAtGeneration &&
        st.encounterEpoch === startedAtEpoch
      ) {
        setConsultState('failed');
        setNotice(`研析请求未送达：${String(e)}`);
      } else if (useWorkbenchStore.getState().consultState === 'running') {
        setConsultState('idle');
      }
      return;
    }

    // 代次守卫（§5.4）：分析、推演代次或方剂轮次纪元已切换 → 整个响应作废，不部分合并。
    // 同时解除本面板的“进行中”态：否则被丢弃的响应会使输入区永久禁用（无法再提问）。
    const stNow = useWorkbenchStore.getState();
    if (
      stNow.workflowId !== startedAtWorkflow ||
      stNow.generationId !== startedAtGeneration ||
      stNow.encounterEpoch !== startedAtEpoch
    ) {
      if (useWorkbenchStore.getState().consultState === 'running') setConsultState('idle');
      return;
    }

    if (resp.result === 'discussed' || resp.result === 'idempotent_replay') {
      pushConsultMessage({
        messageId: resp.consult_id || genId('m'),
        role: 'agent',
        text: resp.reply || '',
        references: resp.references ?? [],
        createdAt: Date.now(),
        // 现实约束承接句与剂型替代候选（2026-10-23 SPEC §4.2）：
        // 结构化承载「明确指向」，不让操作者从长文里自己归纳。
        conditionAcknowledged: resp.condition_acknowledged || undefined,
        dosageFormOptions: resp.dosage_form_options ?? [],
      });
      // 交流中浮现的待确认事实（§6.3）：并入候选列表，等待操作者一键裁定
      const incoming = resp.fact_candidates ?? [];
      if (incoming.length > 0) {
        const existing = useWorkbenchStore.getState().factCandidates;
        const seen = new Set(existing.map((c) => `${c.fact_key}|${c.fact_val}`));
        const merged = [
          ...existing,
          ...incoming.filter((c) => !seen.has(`${c.fact_key}|${c.fact_val}`)),
        ];
        setFactCandidates(merged);
      }
      setConsultState('idle');
      return;
    }
    setConsultState('failed');
    setNotice(describeFailure(resp));
  };

  /** 根据交流调整方剂（§6）：操作者确认调整摘要后提交，新候选经独立审核后切换 */
  const submitAdjust = async (summaryOverride?: string) => {
    const summary = (summaryOverride ?? adjustText).trim();
    if (!summary || adjustState === 'running' || !profileId || !episodeId) return;
    const startedAtWorkflow = workflowId;
    const startedAtGeneration = useWorkbenchStore.getState().generationId;
    const startedAtEpoch = useWorkbenchStore.getState().encounterEpoch;
    setAdjustNotice(null);
    setAdjustState('running');
    pushThinking('已提交调整确认，推理席正基于当前事实、原方剂与调整意见生成新候选...');

    let resp;
    try {
      resp = await adjustCommand({
        workflowId: startedAtWorkflow,
        profileId,
        episodeId,
        draftId: backendDraft?.draftId ?? null,
        generationId: startedAtGeneration,
        adjustSummary: summary,
      });
    } catch (e) {
      const st = useWorkbenchStore.getState();
      if (st.workflowId === startedAtWorkflow) {
        setAdjustState('failed');
        setAdjustNotice(`调整请求未送达：${String(e)}。原方剂保留不变。`);
      } else {
        setAdjustState('idle');
      }
      return;
    }

    const stNow = useWorkbenchStore.getState();
    const responseGeneration = resp.generation_id ?? (resp.final_pack as FinalPack | undefined)?.generation_id ?? null;
    const sameAdjustmentAlreadyApplied =
      resp.result === 'adjusted' &&
      !!responseGeneration &&
      stNow.generationId === responseGeneration &&
      ((stNow.result as FinalPack | null)?.command_id === resp.command_id ||
        (stNow.result as FinalPack | null)?.operation_kind === 'adjustment');

    // 真正旧响应保护：如果页面已经进入另一个不相关的代次（比如重开了新分析或再次发起了另一条调整），
    // 且既不是原起点代次、也不是当前返回的代次，才整体丢弃并收口。
    const isOutdatedResponse =
      !sameAdjustmentAlreadyApplied &&
      stNow.generationId !== startedAtGeneration &&
      stNow.encounterEpoch !== startedAtEpoch;

    if (isOutdatedResponse) {
      setAdjustState('idle');
      return;
    }

    if (resp.result === 'adjusted' && resp.final_pack) {
      if (!sameAdjustmentAlreadyApplied) {
        applyAdjustResult(
          resp.final_pack as FinalPack,
          (resp.diff ?? null) as AdjustDiff | null,
          {
            state: resp.state || 'AWAITING_OPERATOR_CONFIRMATION',
            version: resp.version ?? 1,
            generationId: resp.generation_id ?? null,
            backendDraft: resp.draft_id
              ? {
                  draftId: resp.draft_id,
                  stateVersion: resp.version ?? 1,
                  savedAt: Math.floor(Date.now() / 1000),
                  generationId: resp.generation_id ?? null,
                }
              : null,
          },
        );
      } else {
        // SSE 先到时补齐 diff、draft 元数据，不覆盖已渲染新方案，收口 loading。
        if (resp.diff) useWorkbenchStore.setState({ adjustDiff: resp.diff as AdjustDiff });
        if (resp.draft_id) {
          useWorkbenchStore.setState({
            backendDraft: {
              draftId: resp.draft_id,
              stateVersion: resp.version ?? 1,
              savedAt: Math.floor(Date.now() / 1000),
              generationId: resp.generation_id ?? null,
            },
          });
        }
      }
      setAdjustState('idle');
      setAdjustOpen(false);
      setAdjustText('');
      setRerunSummary('');
      setFactCandidates([]);
      if (resp.draft_persisted === false) {
        setAdjustNotice('新候选已生成，但草稿持久化失败：请重新点击「保存为草稿」。');
      }
      return;
    }
    setAdjustState('failed');
    setAdjustNotice(describeAdjustFailure(resp));
  };

  /**
   * 候选事实三态裁定（2026-09-21 SPEC §6.3 自动化）：
   * 一次点击即完成确认——服务端追加写入不可变账本、同步会话与草稿事实层，
   * 并返回可直接提交的调整摘要；无需操作者回四诊界面手工查找选项。
   */
  const decide = async (item: { fact_key: string; fact_val: string }, decision: FactDecision) => {
    let effectiveEpisodeId = episodeId;
    let effectiveProfileId = profileId;
    if ((!effectiveProfileId || !effectiveEpisodeId) && workflowId) {
      const scope = ensureEncounterScope();
      effectiveProfileId = scope.profileId;
      effectiveEpisodeId = scope.episodeId;
    }
    if (confirming || !effectiveProfileId || !effectiveEpisodeId) {
      setConfirmNotice('当前缺少分析现场，无法保存裁定事实');
      return;
    }
    const token = `${item.fact_key}|${item.fact_val}`;
    const startedAtWorkflow = workflowId;
    const startedAtEpoch = useWorkbenchStore.getState().encounterEpoch;
    setConfirming(token);
    setConfirmNotice(null);
    try {
      const decisionItem: FactDecisionItem = {
        fact_key: item.fact_key,
        fact_val: item.fact_val,
        decision,
      };
      const latest = useWorkbenchStore.getState();
      const resp = await confirmFacts({
        workflowId,
        profileId: effectiveProfileId,
        episodeId: effectiveEpisodeId,
        // 每次点击（包括“全部确认”的逐条循环）都从 store 读取最新版本，
        // 不使用组件渲染时的旧闭包值，避免第二条确认携带旧版本被 409。
        expectedVersion: latest.backendDraft?.stateVersion
          ?? latest.confirmMeta?.version
          ?? 1,
        generationId: latest.backendDraft?.generationId ?? latest.generationId,
        decisions: [decisionItem],
        currentResult: (currentResult as unknown as Record<string, unknown>) ?? null,
      });
      const stNow = useWorkbenchStore.getState();
      if (stNow.workflowId !== startedAtWorkflow || stNow.encounterEpoch !== startedAtEpoch) return;

      if (resp.result === 'confirmed' || resp.result === 'idempotent_replay') {
        // 服务端确认事实后会推进草稿/状态机版本；前端必须同步版本口径，
        // 否则随后点击“确认归档”仍用旧版本而得到 409。
        if (resp.version && resp.state) {
          setConfirmMeta(resp.state, resp.version);
          if (resp.draft_id) {
            setBackendDraft({
              draftId: resp.draft_id,
              stateVersion: resp.version,
              savedAt: Math.floor(Date.now() / 1000),
              generationId: resp.generation_id ?? useWorkbenchStore.getState().generationId,
            });
          }
        }
        // 该候选已裁定：从待确认列表移除，并累计一步重推的调整意见
        setFactCandidates(
          useWorkbenchStore
            .getState()
            .factCandidates.filter((c) => `${c.fact_key}|${c.fact_val}` !== token),
        );
        if (decision !== 'discard' && resp.adjust_summary_suggestion) {
          setRerunSummary((prev) => mergeSummary(prev, resp.adjust_summary_suggestion as string));
          setConfirmNotice(
            `已确认：${item.fact_key.replace('四诊.', '')} = ${item.fact_val}（${FACT_DECISION_LABEL[decision]}）`
            + (resp.draft_persisted === false ? '；但草稿同步失败，请重新保存草稿。' : ''),
          );
        } else {
          setConfirmNotice(`已忽略候选：${item.fact_key.replace('四诊.', '')}`);
        }
      } else {
        setConfirmNotice(`事实确认未完成：${resp.message || resp.result}`);
      }
    } catch (e) {
      setConfirmNotice(`事实确认请求失败：${String(e)}`);
    } finally {
      setConfirming(null);
    }
  };

  /** 一步重推：直接使用已确认事实组装的调整意见（无需再编辑） */
  const rerunWithConfirmedFacts = async () => {
    if (!rerunSummary) return;
    await submitAdjust(rerunSummary);
  };

  const lastAgentReply = [...messages].reverse().find((m) => m.role === 'agent')?.text ?? '';
  const canAdjust = phase === 'awaiting' && messages.some((m) => m.role === 'agent');
  const isAdjusting = adjustState === 'running';

  return (
    <div className="consult-pane" data-testid="consult-pane">
      <div className="consult-head">
        <span className="t-label">
          <Sparkles className="ic-14" /> 与 AI 研析化裁（当前分析专属）
        </span>
        <div className="spacer" />
        {messages.length > 0 && (
          <button className="btn btn-ghost btn-sm" onClick={resetConsult} title="清空本地研析显示（后端草稿中的历史不受影响）">
            清空
          </button>
        )}
      </div>

      <div className="consult-scroll" ref={scrollRef} data-testid="consult-scroll">
        <div className="consult-scope">
          研析范围限于当前分析待确认建议的依据与疑点讨论，不产出可执行方剂；研析不会修改当前建议，
          调整须由你确认后另行生成新候选并再次审核。
        </div>

        {messages.length === 0 && (
          <div className="empty-hint">可就当前辨证与方剂方向提出疑问，例如「为何以此法为主」。</div>
        )}

        {messages.map((m) => (
          <div
            key={m.messageId}
            className={`consult-msg consult-msg-${m.role}`}
            data-testid="consult-message"
            data-role={m.role}
          >
            <div className="consult-who">{m.role === 'operator' ? '操作者' : '研析席'}</div>
            {m.role === 'agent' && m.conditionAcknowledged && (
              <div className="consult-ack" data-testid="consult-condition-ack">
                <span className="ack-label">已识别的现实约束</span>
                <span className="ack-text">{m.conditionAcknowledged}</span>
              </div>
            )}
            <div className={`consult-bubble ${m.role === 'operator' ? 'bubble-op' : 'bubble-ag'}`}>
              {m.text || '（未返回文本）'}
            </div>
            {m.role === 'agent' && (m.dosageFormOptions?.length ?? 0) > 0 && (
              <div className="consult-options" data-testid="consult-dosage-options">
                <div className="opts-head">
                  剂型等效替代候选（辨证结论与治法不变，仅换剂型）
                </div>
                {[...(m.dosageFormOptions ?? [])]
                  .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
                  .map((opt, i) => (
                    <div className="opt-card" key={`${opt.product_name}-${i}`}>
                      <div className="opt-title">
                        <span className="opt-rank">{opt.priority ?? i + 1}</span>
                        <span className="opt-name">{opt.product_name}</span>
                        <span className="opt-form">{opt.form}</span>
                        <span className={`opt-evi evi-${opt.evidence_status ?? 'unverified'}`}>
                          {EVIDENCE_LABEL[opt.evidence_status ?? 'unverified'] ?? '未核验'}
                        </span>
                      </div>
                      {opt.efficacy_match && <div className="opt-line">{opt.efficacy_match}</div>}
                      {opt.usage_spec && (
                        <div className="opt-line opt-usage">用法：{opt.usage_spec}</div>
                      )}
                      {(opt.overlap_with_current?.length ?? 0) > 0 && (
                        <div className="opt-line opt-overlap">
                          与本方重复药味：{opt.overlap_with_current!.join('、')}
                        </div>
                      )}
                      {(opt.avoid_if?.length ?? 0) > 0 && (
                        <div className="opt-line opt-avoid">
                          不可用情形：{opt.avoid_if!.join('；')}
                        </div>
                      )}
                    </div>
                  ))}
              </div>
            )}
            {m.role === 'agent' && m.references.length > 0 && (
              <div className="consult-refs">
                {m.references.map((r, i) => (
                  <span key={i} className="consult-ref">
                    {r}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}

        {state === 'running' && (
          <div className="consult-running">
            <Loader2 className="ic-14 spin" /> 研析中，请稍候…
          </div>
        )}

        {notice && (
          <div className="alert alert-warning" style={{ marginTop: 'var(--s-3)' }}>
            <AlertCircle className="ic a-icon" />
            <div>
              <div className="a-title">研析未完成</div>
              <div className="a-body">{operatorMessage(notice)}</div>
            </div>
          </div>
        )}

        <AdjustNotice adjustNotice={adjustNotice} />

        <FactCandidates factCandidates={factCandidates} confirming={confirming} confirmNotice={confirmNotice} decide={decide} />

        <AdjustComposer adjustOpen={adjustOpen} adjustText={adjustText} isAdjusting={isAdjusting} setAdjustText={setAdjustText} setAdjustOpen={setAdjustOpen} submitAdjust={submitAdjust} />
      </div>

      <div className="consult-foot">
        {state === 'failed' && lastAsk && (
          <button
            className="btn btn-ghost btn-sm"
            data-testid="consult-retry"
            onClick={() => send(lastAsk.text, lastAsk.commandId)}
          >
            <RefreshCw className="ic-14" /> 重试上一条提问
          </button>
        )}
        {/* 一步重推：确认过事实后直接生成新候选（原方保留至新候选通过审核） */}
        {phase === 'awaiting' && rerunSummary && (
          <button
            className="btn btn-primary btn-sm"
            data-testid="rerun-with-confirmed-facts"
            disabled={adjustState === 'running'}
            onClick={() => void rerunWithConfirmedFacts()}
            title={rerunSummary}
          >
            {adjustState === 'running' ? (
              <>
                <Loader2 className="ic-14 spin" /> 生成新候选中…
              </>
            ) : (
              <>
                <Wand2 className="ic-14" /> 按新确认事实重新推演
              </>
            )}
          </button>
        )}
        {canAdjust && !adjustOpen && (
          <button
            className="btn btn-ghost btn-sm"
            data-testid="adjust-open"
            onClick={() => {
              setAdjustText(rerunSummary || buildAdjustPrefill(lastAgentReply));
              setAdjustOpen(true);
            }}
            title="确认交流意见后，基于当前事实、原方剂与调整意见生成新候选（原方剂保留直至新候选通过审核）"
          >
            <Wand2 className="ic-14" /> 根据交流调整方剂
          </button>
        )}
        <div className="consult-composer">
          <textarea
            data-testid="consult-input"
            value={text}
            placeholder="就当前建议提问（Enter 提交，Shift+Enter 换行）"
            rows={2}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send(text);
              }
            }}
            disabled={state === 'running' || isAdjusting}
          />
          <button
            className="btn btn-primary btn-sm"
            data-testid="consult-submit"
            onClick={() => void send(text)}
            disabled={state === 'running' || isAdjusting || !text.trim()}
          >
            <SendHorizonal className="ic-14" /> 提交
          </button>
        </div>
      </div>
    </div>
  );
}
