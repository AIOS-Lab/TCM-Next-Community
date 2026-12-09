import { clearConfirmIntent, readConfirmIntent } from '../../lib/confirmIntent';
import { genId } from '../../lib/id';
import { asDecision } from '../../types/api';
import type { Review } from '../../types/api';
import { emptyAnalysisRun, isRunSnapshot } from '../analysisRun';
import { getAnalysisRun, listAnalysisRuns } from '../../api/analysisRuns';
import { safeRemoveItem } from '../persistence/preferences';
import type { Phase, WorkbenchState } from '../types';
import { ACTIVE_ENCOUNTER_KEY, scopedEncounterKey } from '../persistence/encounterStorage';
import { revokeRecoverableEncounter } from '../persistence/recoveryRegistry';
import { analysisScope } from '../projections/snapshots';
import type { StateCreator } from 'zustand';
import { pollAnalysisRun, mergeAnalysisRun, runAnalysisAction } from '../runtime/analysisRunRuntime';

export const createAnalysisSlice = ((set, get) => ({
  analysisRun: emptyAnalysisRun(0), activeRun: null, preview: null, effectiveCandidate: null, pendingRun: null,
  watchAnalysisRun: (scope, commandId, promote) => {
    const s = get();
    const pending = { scope, commandId, promote, epoch: s.navigationEpoch, workflowId: s.workflowId, inputRevision: s.inputRevision, profileId: s.profileId, episodeId: s.episodeId };
    set({ pendingRun: pending });
    void pollAnalysisRun(pending);
  },
  finishRunRequest: (commandId, snapshot, uncertain) => {
    if (snapshot?.command_id === commandId) get().applyRunSnapshot(snapshot);
    const s = get();
    if (s.activeRun?.command_id === commandId) return true;
    if (s.pendingRun?.commandId === commandId) {
      if (uncertain) {
        set({ error: '暂未确认本次分析是否受理，正在核对' });
        return true;
      }
      set({ pendingRun: null });
    }
    return false;
  },
  applyRunEvent: (event, epoch = get().navigationEpoch) => mergeAnalysisRun(epoch, event),
  applyRunSnapshot: (snapshot, epoch = get().navigationEpoch) => mergeAnalysisRun(epoch, snapshot),
  recoverRun: async () => {
    const s = get();
    const scope = analysisScope(s);
    if (!scope || s.pendingRun || s.phase === 'closed' || s.viewRoundIndex !== null || s.analysisInvalidated) return;
    try {
      const snapshot = s.activeRun ? await getAnalysisRun(scope, s.activeRun.run_id) : await listAnalysisRuns(scope);
      const live = get();
      if (live.inputRevision === s.inputRevision && live.navigationEpoch === s.navigationEpoch && live.workflowId === s.workflowId && live.profileId === s.profileId && live.episodeId === s.episodeId && live.activeRun?.run_id === s.activeRun?.run_id && !live.pendingRun) {
        if (!s.activeRun && isRunSnapshot(snapshot)) {
          set({ pendingRun: { scope, commandId: snapshot.command_id, epoch: s.navigationEpoch, workflowId: s.workflowId, inputRevision: s.inputRevision, profileId: s.profileId, episodeId: s.episodeId } });
        }
        live.applyRunSnapshot(snapshot, s.navigationEpoch);
      }
    } catch { /* 保留已知进度，连接恢复后再次核对 */ }
  },
  interruptRun: () => {
    const run = get().analysisRun;
    if (run.activeRun && !run.interrupted) set({ analysisRun: { ...run, interrupted: true, frozenAt: performance.now() } });
  },
  cancelRun: () => runAnalysisAction('cancel'),
  retryReasoning: () => runAnalysisAction('reasoning'),
  retryReview: () => runAnalysisAction('review'),
  resolveReviewRetry: (choice) => runAnalysisAction(choice),
  reviewRetryContext: null, confirmUncertain: false,
  setReviewRetryContext: (reviewRetryContext) => set({ reviewRetryContext }),
  setConfirmUncertain: (confirmUncertain) => set(s => ({ confirmUncertain, error: confirmUncertain ? '保存结果待确认' : s.error === '保存结果待确认' ? null : s.error })),
  recommendationGeneratedAt: null,
  setRecommendationGeneratedAt: (value) => set({ recommendationGeneratedAt: value }),
  adjustState: 'idle',
  adjustDiff: null,
  phase: 'idle',
  result: null,
  analysisInvalidated: false,
  review: null,
  decision: null,
  thinking: [],
  agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
  awaitingState: null,
  connection: 'idle',
  error: null,
  clarify: null,
  hardStop: null,
  confirmMeta: null,
  lowAckChecked: false,
  riskAckChecked: false,
  archivedWithRisk: false,

  setAdjustState: (adjustState) => set({ adjustState }),
  applyAdjustResult: (pack, diff, meta) => {
    const decision =
      asDecision((pack.review as Review | undefined)?.decision) ?? 'pass';
    const awaitingState =
      (pack.awaiting_state as string) || meta.state || 'AWAITING_OPERATOR_CONFIRMATION';
    set({
      result: pack,
      lowAckChecked: false, riskAckChecked: false,
      analysisInvalidated: false,
      review: (pack.review ?? null) as Review | null,
      decision,
      phase: 'awaiting',
      awaitingState,
      confirmMeta: { state: awaitingState, version: meta.version },
      generationId: meta.generationId,
      backendDraft: meta.backendDraft,
      adjustDiff: diff,
      adjustState: 'idle',
      // 换代后旧候选失效（其依据来自上一代次的事实与交流）
      factCandidates: [],
      agents: { intake: 'done', reasoning: 'done', review: 'done' },
      error: null,
      encounterEpoch: get().encounterEpoch + 1,
    });
  },

  setConnection: (c) => set({ connection: c }),
  startRun: () => {
    if (get().viewStep !== null) return;
    set({
      phase: 'running',
      lowAckChecked: false, riskAckChecked: false,
      invocationId: null,
      thinking: [],
      result: null,
      recommendationGeneratedAt: null,
      isRestoredDraft: false,
      review: null,
      decision: null,
      error: null,
      clarify: null,
      agents: { intake: 'run', reasoning: 'wait', review: 'wait' },
      hardStop: null,
    });
  },
  pushThinking: (msg) =>
    set((s) => ({
      thinking: [...s.thinking, msg],
      agents: { ...s.agents, intake: 'done', reasoning: 'run' },
    })),
  applyInference: (inf) =>
    set((s) => ({
      result: { ...(s.result || {}), inference: inf },
      agents: { ...s.agents, reasoning: 'done', review: 'run' },
    })),
  applyReview: (rev) => set((s) => ({ review: rev, agents: { ...s.agents, review: 'done' } })),
  applyFinal: (pack) => {
    const current = get();
    // Reconnecting SSE replays the same immutable final generation. Preserve
    // newer draft/confirm metadata and do not invalidate an in-flight inspect.
    if (pack.generation_id && pack.generation_id === current.generationId && current.phase === 'awaiting' && current.result) {
      const previous = current.result;
      if (current.effectiveCandidate && (pack.evidence || pack.inference)) {
        set({ result: { ...previous, ...(pack.evidence ? { evidence: pack.evidence } : {}), ...(pack.inference ? { inference: { ...pack.inference, cpm_alternatives: previous.inference?.cpm_alternatives ?? pack.inference.cpm_alternatives, cpm_status: previous.inference?.cpm_status ?? pack.inference.cpm_status } } : {}) } });
      }
      return;
    }
    set((s) => {
      // 新推演结果落地 = 新一轮方剂：纪元自增，作废在途的旧方案交流响应（§5.4）
      const decision = asDecision(pack.review?.decision ?? s.review?.decision) ?? s.decision;
      const phase: Phase =
        decision === 'hard_stop' ? 'hard_stop' : 'awaiting';
      const generationChanged = typeof pack.generation_id === 'string' &&
        s.generationId !== null && pack.generation_id !== s.generationId;
      const eventTime = pack.recommendation_generated_at ?? pack.generated_at;
      return {
        result: pack,
        lowAckChecked: false, riskAckChecked: false,
        analysisInvalidated: false,
        recommendationGeneratedAt: (generationChanged ? null : s.recommendationGeneratedAt) ??
          (typeof eventTime === 'number' && Number.isFinite(eventTime) ? eventTime : Math.floor(Date.now() / 1000)),
        isRestoredDraft: false,
        review: pack.review ?? s.review,
        decision,
        awaitingState: pack.awaiting_state ?? s.awaitingState,
        phase,
        agents: { intake: 'done', reasoning: 'done', review: 'done' },
        // 推演代次由后端在产出结果时分配（SPEC §5.4）：前端必须跟踪，
        // 否则「过期代次」在未保存草稿窗口内不可判定
        generationId: (pack.generation_id as string | undefined) ?? s.generationId,
        encounterEpoch: s.encounterEpoch + 1,
      };
    });
    // R3-1 §2.3.4：进入待终审（phase → awaiting）即落草稿索引
    if (get().phase === 'awaiting') get().upsertPendingDraft();
  },
  applyCpmAlternatives: (alts, genId, extra) => {
    set((s) => {
      if (genId && s.generationId && genId !== s.generationId) {
        return s;
      }
      const curResult = s.result || {};
      const curInf = curResult.inference || {};
      return {
        result: {
          ...curResult,
          cpm_alternatives: alts,
          cpm_status: extra?.cpm_status ?? (curResult as any)?.cpm_status,
          cpm_blocked_reason: extra?.cpm_blocked_reason ?? (curResult as any)?.cpm_blocked_reason,
          inference: {
            ...curInf,
            cpm_alternatives: alts,
            cpm_status: extra?.cpm_status ?? (curInf as any)?.cpm_status,
            cpm_blocked_reason: extra?.cpm_blocked_reason ?? (curInf as any)?.cpm_blocked_reason,
          },
        },
      };
    });
  },
  setHardStop: (data) =>
    set((s) => {
      const review = (data?.review as Review | undefined) ?? {
        decision: 'hard_stop',
        band: 'red',
        review_action: 'hard_stop',
        candidate_disposition: 'hard_stop',
        challenge_result: 'not_applicable',
        opinion: (data?.message as string) || '当前方案触发确定性安全硬门，禁止继续出方。',
        classical_note: '该组合触发应用已配置的禁忌或危急情形规则，不能以辨证加减覆盖。',
        modern_note: '依据本地确定性安全规则直接拦截；模型解释与操作者确认均不能覆盖。',
        objections: ((data?.violations as unknown[]) || []).map(String),
      };
      return {
        phase: 'hard_stop',
        agents: { ...s.agents, review: 'stop' },
        // 硬停不是“没有结果”：保留可审计 review，避免前端丢失意见必达产物。
        result: { ...(s.result || {}), review },
        review,
        decision: 'hard_stop',
        hardStop: {
          message: (data?.message as string) || review.opinion || s.hardStop?.message,
          violations: (data?.violations as unknown[]) || s.hardStop?.violations,
        },
      };
    }),
  setClarify: (data) => {
    // 语境澄清是合法终态之一（前门「语境不明必须先澄清」），因此收到实质澄清载荷时
    // 必须同步解除 running——与 setError 同一约定。否则发起方若无终止分支，
    // 按钮会永久停在「运行中」且 disabled（2026-09-29 实测事故）。
    // 空载荷用于发起新一轮推演前清场，不得触碰 phase。
    const hasPayload = Boolean(data && (data.decision === 'clarify' || data.context_type || data.message));
    set((s) => ({
      clarify: hasPayload
        ? { context_type: data.context_type as string, message: data.message as string, options: data.options }
        : null,
      phase: hasPayload && s.phase === 'running' ? 'idle' : s.phase,
    }));
  },
  setConfirmMeta: (state, version) => set({ confirmMeta: { state, version } }),
  setPhase: (phase) => set({ phase }),
  setError: (msg) => set((s) => ({ error: msg, phase: msg && s.phase === 'running' ? 'idle' : s.phase })),
  setLowAck: (v) => set({ lowAckChecked: v }),
  setRiskAckChecked: (v) => set({ riskAckChecked: v }),
  setChallengeRequested: (data) =>
    set((s) => {
      const currentReview = s.review || {};
      const updated = {
        ...currentReview,
        challenge: data.challenge,
        challenge_status: 'pending' as const,
        review_action: 'challenge' as const,
        challenge_result: 'unavailable' as const,
        band: data.band || currentReview.band || 'amber',
        review_version: data.review_version || currentReview.review_version,
      };
      return {
        review: updated,
        result: s.result ? { ...s.result, review: updated } : s.result,
      };
    }),
  setChallengeReplied: (data) =>
    set((s) => {
      const currentReview = s.review || {};
      const updated = {
        ...currentReview,
        challenge_reply: data.challenge_reply,
        challenge_status: data.challenge_status || (data.challenge_reply ? 'replied' : 'unavailable'),
        challenge_result: data.challenge_result || currentReview.challenge_result,
        challenge_result_reason: data.challenge_result_reason || currentReview.challenge_result_reason,
      };
      return {
        review: updated,
        result: s.result ? { ...s.result, review: updated } : s.result,
      };
    }),
  /**
   * 终审归档成功（phase → closed）：从草稿索引移除该条（R3-1 §2.3.4），
   * 并清空活跃快照——已归档内容由后端不可变账本承载，不再作为前端草稿留存。
   */
  finishArchive: (withRisk) => {
    const wid = get().workflowId;
    if (!revokeRecoverableEncounter(wid)) return false;
    get().dropPendingDraft(wid);
    safeRemoveItem(ACTIVE_ENCOUNTER_KEY);
    if (wid) safeRemoveItem(scopedEncounterKey(wid));
    // 归档已由账本证明（确认响应或 SSE closed）时，任何同分析的未决确认意图
    // 都已完成使命：不能继续显示「待核验 / 续办上次归档」与已归档并存（ENG-OP-026）。
    try {
      const intent = readConfirmIntent();
      if (intent.view && intent.view.scope.workflow_id === wid) clearConfirmIntent(intent.view);
    } catch {
      // 本地存储不可用时由归档结果本身承担权威；不阻断已证明的 closed。
    }
    // 归档成功必须清掉此前失败/重试期间留下的错误与草稿提示（ENG-OP-026），
    // 不允许界面同时显示「归档成功」和旧失败信息。
    get().markRoundSealed(wid);
    set({
      phase: 'closed',
      archivedWithRisk: withRisk,
      confirmUncertain: false,
      reviewRetryContext: null,
      error: null,
      clarify: null,
      draftNotice: null,
  intakeDraftStatus: null,
      draftOp: 'idle',
    });
    return true;
  },

})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
