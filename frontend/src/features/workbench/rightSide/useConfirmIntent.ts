import { suggestedDoseCount } from '../recommendationDisplay';
import { useEffect, useState } from 'react';
import { projectAnalysisRun } from '../../../store/analysisRun';
import { withIntentNavigationLock } from '../../../lib/intentNavigationLock';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import { confirmCommand, buildConfirmBody, runConfirmTarget } from '../../../api/commands';
import { genCommandId } from '../../../lib/id';
import {
  clearConfirmIntent,
  readConfirmIntent,
  writeConfirmIntent,
  CONFIRM_INTENT_KEY,
  type ConfirmIntent,
} from '../../../lib/confirmIntent';
import { canonicalJson, getPrincipal, sampleRequest } from '../../../api/feedback';
import type { FeedbackWriteCapability } from '../../../lib/feedbackLocal';
import type { Inference } from '../../../types/api';
import { inspectDraft } from '../../../api/drafts';

type State = ReturnType<typeof useWorkbenchStore.getState>;

type ConfirmIntentOptions = Pick<State, 'profileId' | 'episodeId' | 'workflowId' | 'ensureEncounterScope' | 'setError' | 'confirmMeta' | 'riskAckChecked' | 'lowAckChecked' | 'generationId' | 'finishArchive' | 'setDraftNotice'> & {
  activePhase: State['phase'];
  historical: boolean;
  result: State['result'];
  review: State['review'];
  inf: Inference | undefined;
  isFollowUp: boolean;
  isLow: boolean;
  needsRiskAck: boolean;
  stage2: boolean;
  runState: State['analysisRun'];
  projection: ReturnType<typeof projectAnalysisRun>;
  targetKey: string;
  setRiskTarget: (target: string | null) => void;
  isSubmitting: boolean;
  setIsSubmitting: (submitting: boolean) => void;
};

export function useConfirmIntent({
  profileId, episodeId, workflowId, ensureEncounterScope, setError, confirmMeta,
  riskAckChecked, lowAckChecked, generationId, finishArchive, setDraftNotice,
  activePhase, historical, result, review, inf, isFollowUp, isLow, needsRiskAck,
  stage2, runState, projection, targetKey, setRiskTarget, isSubmitting, setIsSubmitting,
}: ConfirmIntentOptions) {
  const isIntentMatchingScope = (
    intent: ConfirmIntent | null,
    pId: string | null,
    eId: string | null,
    wId: string | null
  ): boolean => {
    if (!intent || !pId || !eId) return false;
    return (
      intent.scope.profile_id === pId &&
      intent.scope.episode_id === eId &&
      (!wId || intent.scope.workflow_id === wId)
    );
  };

  const getEffectiveScope = () => {
    let effectiveProfileId = profileId;
    let effectiveEpisodeId = episodeId;
    if ((!effectiveProfileId || !effectiveEpisodeId) && workflowId) {
      try {
        const scope = ensureEncounterScope();
        effectiveProfileId = scope.profileId;
        effectiveEpisodeId = scope.episodeId;
      } catch {
        // ignore
      }
    }
    return { effectiveProfileId, effectiveEpisodeId };
  };

  const [pendingIntent, setPendingIntent] = useState<ConfirmIntent | null>(() => {
    const stored = readConfirmIntent();
    if (!stored.view) return null;
    let pId = profileId;
    let eId = episodeId;
    if ((!pId || !eId) && workflowId) {
      try {
        const scope = ensureEncounterScope();
        pId = scope.profileId;
        eId = scope.episodeId;
      } catch {}
    }
    return isIntentMatchingScope(stored.view, pId, eId, workflowId) ? stored.view : null;
  });

  // 已归档却仍残留同分析的「待核验/续办」意图时，以账本终态为准清除
  // （ENG-OP-026）：归档请求超时但 SSE/刷新已证明 closed 的场景，
  // 不允许界面同时显示“已归档”和“待核验续办”。
  useEffect(() => {
    if (historical || activePhase !== 'closed') return;
    let stale: ConfirmIntent | null = null;
    try {
      const stored = readConfirmIntent();
      stale = stored.view && stored.view.scope.workflow_id === workflowId ? stored.view : null;
      if (stale) clearConfirmIntent(stale);
    } catch {
      stale = null;
    }
    setPendingIntent(current => (current && current.scope.workflow_id === workflowId ? null : current));
  }, [activePhase, workflowId, historical]);

  useEffect(() => {
    const { effectiveProfileId, effectiveEpisodeId } = getEffectiveScope();
    const restored = readConfirmIntent();
    if (restored.view && isIntentMatchingScope(restored.view, effectiveProfileId, effectiveEpisodeId, workflowId)) {
      setPendingIntent(restored.view);
    } else {
      setPendingIntent(null);
    }
    if (restored.corrupt && effectiveProfileId && effectiveEpisodeId) {
      setError('上次归档记录无法读取，请先人工核验归档状态，不要重复归档。');
    }
  }, [profileId, episodeId, workflowId, setError]);

  const onConfirm = async (retry = false, acknowledgedTarget?: string) => {
    if (useWorkbenchStore.getState().viewStep !== null) return;
    if (!navigator.locks?.request) {
      setError('当前环境不支持安全的跨窗口归档协调，请在支持的安全环境中打开原分析现场并人工核验，未提交归档。');
      return;
    }
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await navigator.locks.request('tcm-next-confirm-intent', { ifAvailable: true }, async (lock) => {
        if (!lock) {
          const current = useWorkbenchStore.getState();
          if (current.profileId === profileId && current.episodeId === episodeId && current.workflowId === workflowId)
            setError('另一个窗口正在处理归档，请稍后返回原分析现场核验。');
          return;
        }
        await runConfirm(retry, acknowledgedTarget);
      });
    } catch (error) {
      const current = useWorkbenchStore.getState();
      // 面向操作者只给可读原因；详细堆栈留在控制台供排障，不进入临床界面。
      console.error('[workbench][confirm] 归档协调失败', error);
      if (current.profileId === profileId && current.episodeId === episodeId && current.workflowId === workflowId)
        setError('无法安全协调归档操作，请人工核验归档状态，勿重复提交。');
    } finally {
      setIsSubmitting(false);
      const { effectiveProfileId, effectiveEpisodeId } = getEffectiveScope();
      const latest = readConfirmIntent();
      if (latest.view && isIntentMatchingScope(latest.view, effectiveProfileId, effectiveEpisodeId, workflowId)) {
        setPendingIntent(latest.view);
      } else {
        setPendingIntent(null);
      }
    }
  };

  const runConfirm = async (retry: boolean, acknowledgedTarget?: string) => {
    if (useWorkbenchStore.getState().viewStep !== null) return;
    const currentScope = useWorkbenchStore.getState();
    if (currentScope.profileId !== profileId || currentScope.episodeId !== episodeId || currentScope.workflowId !== workflowId) {
      setError('归档作用域已变化，未提交归档，请重新载入当前分析。');
      return;
    }
    const stored = readConfirmIntent();
    const { effectiveProfileId, effectiveEpisodeId } = getEffectiveScope();

    if (retry) {
      const intent = stored.view;
      if (!intent || !effectiveProfileId || !effectiveEpisodeId ||
          !isIntentMatchingScope(intent, effectiveProfileId, effectiveEpisodeId, workflowId)) {
        try { localStorage.removeItem(CONFIRM_INTENT_KEY); } catch {}
        setPendingIntent(null);
        setError('未找到当前分析的待核验归档记录，已清理过期意图。');
        return;
      }
      try {
        if (useWorkbenchStore.getState().viewStep !== null) return;
        const body = intent.request_body;
        const resp = await confirmCommand({
          workflowId: intent.scope.workflow_id,
          profileId: effectiveProfileId,
          episodeId: effectiveEpisodeId,
          expected_state: String(body.expected_state),
          expected_version: Number(body.expected_version),
          action: 'confirm',
          commandId: intent.command_id,
          bodyOverride: body,
        });
        const current = useWorkbenchStore.getState();
        if (current.profileId !== effectiveProfileId || current.episodeId !== effectiveEpisodeId || current.workflowId !== workflowId) return;
        await applyConfirmOutcome(resp, body, intent.command_id, body.is_low_confidence_ack === true);
      } catch (e) {
        markConfirmUncertain(intent.command_id, intent.request_body, effectiveProfileId, effectiveEpisodeId, intent.created_at);
        const current = useWorkbenchStore.getState();
        if (current.profileId === effectiveProfileId && current.episodeId === effectiveEpisodeId && current.workflowId === workflowId)
          setError(`归档结果未确认 · 待核验：${String(e)}`);
      }
      return;
    }
    if (!confirmMeta || !effectiveProfileId || !effectiveEpisodeId) {
      setError('缺少当前分析归档回执，未提交归档，请重新载入当前分析。');
      return;
    }
    const stillCurrent = (state: typeof currentScope) => {
      if (!stage2) return !state.analysisRun.activeRun;
      const next = projectAnalysisRun(state.analysisRun);
      return state.analysisRun.epoch === runState.epoch && state.viewRoundIndex === null && state.viewStep === null && !state.profileDeletionPending && !state.pendingRun && next.canArchive && next.effective && JSON.stringify(runConfirmTarget(next.effective)) === targetKey;
    };
    if (!stillCurrent(currentScope)) return;
    if (needsRiskAck && (stage2 ? acknowledgedTarget !== targetKey : !riskAckChecked && !lowAckChecked)) {
      setError('黄标或红标建议归档前必须勾选知情确认');
      return;
    }

    // P4：本地意图是重试的唯一依据。损坏时清除避免死锁。
    const existing = readConfirmIntent();
    if (existing.corrupt) {
      try { localStorage.removeItem(CONFIRM_INTENT_KEY); } catch {}
    }

    const isMatch = isIntentMatchingScope(existing.view, effectiveProfileId, effectiveEpisodeId, workflowId);
    // 若存在与当前分析 scope 不匹配的旧未决意图，或者属于历史残留垃圾意图，
    // 绝不能阻断当前档案本人的正常归档！应当清理掉过期的不同 scope 意图，直接允许操作者以当前分析的方案正常发送归档！
    if (existing.view && !isMatch) {
      try {
        localStorage.removeItem(CONFIRM_INTENT_KEY);
      } catch {}
      setPendingIntent(null);
    }
    const reuse = isMatch ? existing.view : null;
    const commandId = reuse?.command_id ?? genCommandId();
    const args = {
      workflowId,
      profileId: effectiveProfileId,
      episodeId: effectiveEpisodeId,
      expected_state: confirmMeta.state,
      expected_version: confirmMeta.version,
      action: 'confirm' as const,
      confirmed_doses: suggestedDoseCount(inf),
      is_low_confidence_ack: isLow,
      risk_ack: needsRiskAck ? (stage2 ? acknowledgedTarget === targetKey : riskAckChecked || lowAckChecked) : false,
      risk_ack_text: needsRiskAck ? '已阅读并理解经方思维与现代约束意见' : undefined,
      target_review_version: review?.review_version,
      target_reasoning_version: inf?.round,
      input_snapshot_id: (result?.analysis_input as { input_snapshot_id?: string } | undefined)?.input_snapshot_id,
      input_digest: (result?.analysis_input as { input_digest?: string } | undefined)?.input_digest,
      ...(stage2 && projection.effective ? runConfirmTarget(projection.effective) : {}),
    };
    const requestBody =
      reuse?.request_body ?? buildConfirmBody(args);
    const now = Date.now();
    const normalizeCandidate = (value: Record<string, unknown>) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    const candidate = { generation_id: generationId ?? null, state_version: args.expected_version,
      inference: result?.inference ?? null, review: result?.review ?? null };
    const signature = canonicalJson(normalizeCandidate(candidate));
    let written: { ok: boolean };
    try {
      // Public read stays outside the navigation lock; the candidate is rechecked inside.
      const draftInspection = !reuse && isFollowUp ? await inspectDraft(effectiveProfileId, effectiveEpisodeId) : undefined;
      let capability: FeedbackWriteCapability | null = null;
      if (!reuse && isFollowUp) {
        const principal = await getPrincipal();
        const runtime = await sampleRequest<{ feedback_write_capability?: FeedbackWriteCapability }>('/system/feedback-write-capability', undefined, 'GET', true);
        const { requireFeedbackWriteCapability } = await import('../../../lib/feedbackLocal');
        capability = requireFeedbackWriteCapability(runtime.feedback_write_capability, principal.principal_id, runtime.feedback_write_capability?.server_instance_id || '');
      }
      const sameCandidate = (state: typeof currentScope) => canonicalJson(normalizeCandidate({ generation_id: state.generationId ?? null,
        state_version: state.confirmMeta?.version ?? null, inference: state.result?.inference ?? null, review: state.result?.review ?? null })) === signature;
      written = await withIntentNavigationLock(async () => {
        const active = useWorkbenchStore.getState();
        if (active.workflowId !== workflowId || active.profileId !== effectiveProfileId || active.episodeId !== effectiveEpisodeId) return { ok: false };
        const latest = readConfirmIntent();
        if (latest.view && !isIntentMatchingScope(latest.view, effectiveProfileId, effectiveEpisodeId, workflowId)) {
          try { localStorage.removeItem(CONFIRM_INTENT_KEY); } catch {}
        }
        const rechecked = readConfirmIntent();
        if (rechecked.corrupt || (rechecked.view && rechecked.view.command_id !== commandId)) return { ok: false };
        if (!rechecked.view) {
          const { inspectLocalOperationIntents } = await import('../../../lib/feedbackLocal');
          if (!sameCandidate(active) || active.confirmMeta?.state !== args.expected_state) {
            setError('当前复诊结果与归档回执不一致，未提交归档，请重新读取结果。');
            return { ok: false };
          }
          const gate = await inspectLocalOperationIntents({ profileIds: [effectiveProfileId], allowAppliedAnalysis: {
            ...candidate, profile_id: effectiveProfileId, episode_id: effectiveEpisodeId, workflow_id: workflowId, draftInspection, capability,
          } });
          const current = useWorkbenchStore.getState();
          if (gate.status !== 'clear' || current.profileId !== effectiveProfileId || current.episodeId !== effectiveEpisodeId || current.workflowId !== workflowId ||
              current.confirmMeta?.state !== args.expected_state || !sameCandidate(current)) {
            const gateReason = gate.status === 'pending' ? '存在未决保存任务' : '本机状态暂不可核验';
            setError(`本地归档核验未通过（${gateReason}），未提交归档；请重新读取当前复诊结果。`);
            return { ok: false };
          }
        }
        return writeConfirmIntent({
        schema_version: 'confirm_intent.v1',
        command_id: commandId,
        request_body: requestBody,
        scope: {
          profile_id: effectiveProfileId,
          episode_id: effectiveEpisodeId,
          workflow_id: workflowId,
        },
        phase: 'prepared',
        created_at: reuse?.created_at ?? now,
        updated_at: now,
        });
      }, { wait: true });
    } catch (preErr) {
      const current = useWorkbenchStore.getState();
      if (current.profileId === effectiveProfileId && current.episodeId === effectiveEpisodeId && current.workflowId === workflowId) {
        setError(`写前核验未通过，未提交归档：${preErr instanceof Error ? preErr.message : '本机或服务端写前核验未通过'}`);
      }
      return;
    }
    if (!written.ok) {
      // 本地都记不住就不发请求：否则服务端可能已写账而前端无任何重试依据
      setError('本地记录读取失败，未提交归档；请核验后重试。');
      return;
    }

    try {
      if (useWorkbenchStore.getState().viewStep !== null || !stillCurrent(useWorkbenchStore.getState())) return;
      const resp = await confirmCommand({ ...args, commandId, bodyOverride: requestBody });
      if (stage2 && [(resp.data?.error as { code?: string } | undefined)?.code, resp.conflict?.reason, resp.message, (resp as { code?: string }).code].includes('risk_summary_changed')) {
        clearConfirmIntent({ command_id: commandId, scope: { profile_id: effectiveProfileId, episode_id: effectiveEpisodeId, workflow_id: workflowId } });
        setRiskTarget(null);
        await useWorkbenchStore.getState().recoverRun();
        return;
      }
      const current = useWorkbenchStore.getState();
      if (current.profileId !== effectiveProfileId || current.episodeId !== effectiveEpisodeId || current.workflowId !== workflowId) return;
      await applyConfirmOutcome(resp, requestBody, commandId, requestBody.is_low_confidence_ack === true);
    } catch (e) {
      markConfirmUncertain(commandId, requestBody, effectiveProfileId, effectiveEpisodeId, now);
      const current = useWorkbenchStore.getState();
      if (current.profileId === effectiveProfileId && current.episodeId === effectiveEpisodeId && current.workflowId === workflowId)
        setError(`归档结果未确认 · 待核验：${String(e)}`);
    }
  };

  /** 把意图标记为 uncertain（已发出但结果未知），保留同一 command_id 供重试。 */
  const markConfirmUncertain = (
    commandId: string,
    requestBody: Record<string, unknown>,
    pid: string,
    eid: string,
    createdAt: number,
  ) => {
    const stored = readConfirmIntent();
    if (stored.corrupt || !stored.view || stored.view.command_id !== commandId ||
        stored.view.scope.profile_id !== pid || stored.view.scope.episode_id !== eid ||
        stored.view.scope.workflow_id !== workflowId) return;
    const now = Date.now();
    writeConfirmIntent({
      schema_version: 'confirm_intent.v1',
      command_id: commandId,
      request_body: requestBody,
      scope: { profile_id: pid, episode_id: eid, workflow_id: workflowId },
      phase: 'uncertain',
      created_at: createdAt,
      updated_at: now,
    });
  };

  /** P4 分流（合同 §6.3）：先判 recovered，再判 accepted，再判重放；错误按 code。 */
  const applyConfirmOutcome = async (
    resp: Awaited<ReturnType<typeof confirmCommand>>,
    requestBody: Record<string, unknown>,
    commandId: string,
    lowConfidence: boolean,
  ) => {
    const currentIntent = readConfirmIntent();
    const active = useWorkbenchStore.getState();
    // SSE 的 closed 回执可能先于确认 HTTP 响应抵达并清理同一分析意图。
    // 只要当前作用域一致且已由 closed 回执证明结案，就不能把「意图已被
    // 结案清理」误报为归档不确定，否则操作者会在成功归档后看到要求核验的红条。
    const closedScopeMatches = active.phase === 'closed' &&
      active.profileId === requestBody.profile_id &&
      active.episodeId === requestBody.episode_id &&
      active.workflowId === requestBody.workflow_id;
    if (currentIntent.corrupt || !currentIntent.view || currentIntent.view.command_id !== commandId ||
        currentIntent.view.scope.profile_id !== requestBody.profile_id ||
        currentIntent.view.scope.episode_id !== requestBody.episode_id ||
        currentIntent.view.scope.workflow_id !== requestBody.workflow_id) {
      if (closedScopeMatches) {
        const data = (resp.data ?? {}) as Record<string, unknown>;
        const recovered = data.recovered === true;
        setDraftNotice(recovered ? '归档已完成（已补齐此前未完成的步骤）' : '归档已完成');
        setError(null);
        return;
      }
      setError('本地归档记录已变更，请先核验归档状态。');
      return;
    }
    const data = (resp.data ?? {}) as Record<string, unknown>;
    const code = ((data.error as { code?: string } | undefined)?.code) ?? '';
    const recovered = data.recovered === true;
    const accepted = resp.result === 'accepted' || resp.result === 'idempotent_replay';

    // 状态和响应形状无法证明来源；无法确认未执行时保留原意图。
    const detailRaw = (resp as unknown as { detail?: unknown }).detail;
    const detailReason = Array.isArray(detailRaw)
      ? (detailRaw as Array<{ msg?: string }>)[0]?.msg ?? '参数校验失败'
      : (detailRaw as { error_type?: string; reason?: string; field?: string } | undefined)
          ?.error_type === 'validation_failed'
        ? (detailRaw as { reason?: string; field?: string }).reason
          ?? (detailRaw as { field?: string }).field
          ?? '参数校验失败'
        : null;
    if (!accepted && !resp.result && detailReason) {
      markConfirmUncertain(commandId, requestBody, String(requestBody.profile_id), String(requestBody.episode_id), Date.now());
      setError(`归档结果待核验，响应提示参数问题：${detailReason}。请联系业务管理员核验原分析现场的归档记录；在核验前勿创建新归档。`);
      return;
    }

    if (accepted) {
      const control = await withIntentNavigationLock(() => {
        const active = useWorkbenchStore.getState();
        if (active.workflowId !== requestBody.workflow_id || active.profileId !== requestBody.profile_id || active.episodeId !== requestBody.episode_id) return false;
        const latest = readConfirmIntent();
        if (latest.corrupt || latest.view?.command_id !== commandId) return false;
        if (!finishArchive(lowConfidence)) return false;
        const after = readConfirmIntent();
        if (!after.corrupt && !after.view) return true;
        return clearConfirmIntent(latest.view!);
      }, { wait: true });
      const notice = [
        resp.result === 'idempotent_replay' ? '归档已完成（此前已归档）' : recovered ? '归档已完成（已补齐此前未完成的步骤）' : '归档已完成',
        data.pending_cleanup === true ? '草稿待清理' : '',
        data.projection_rebuild_required === true ? '投影待重建' : '',
      ].filter(Boolean).join(' · ');
      setDraftNotice(notice);
      if (!control) setError('归档已完成，但本地记录未清除，请先核验归档状态。');
      return;
    }

    // 确定性拒绝必须**先于** `confirm_stage_*` 前缀分支判定：否则
    // `confirm_stage_scope_mismatch` 会被前缀吞掉并挂成待核验，
    // 与「跨分析未决意图阻断」叠加后操作者无法自行退出。
    const definitiveRejections: Record<string, string> = {
      scope_conflict: '当前分析已绑定其他档案，无法在此归档；请回到原分析现场操作。',
      confirm_stage_scope_mismatch: '本次提交与已执行内容不一致，请核验归档状态。',
      confirm_command_conflict: '本次提交与已执行内容不一致，请核验归档状态。',
      // 本分支会清除本地意图，因此不能提示「按原命令续办」（已无命令可复用），
      // 只能要求核验后再操作。
      confirm_transaction_occupied:
        '该分析已有终审事务在进行（可能已落账但未结案），请先核验归档状态，勿重复提交。',
      review_hard_stop: '系统已命中硬拦截，绝对拒绝归档。',
      review_blocked: '审核未通过（硬门），不可归档。',
      review_not_ready: '审核尚未完成，暂不可归档。',
      risk_ack_required: '请先勾选风险知情确认。',
      candidate_reference_unavailable: '当前建议缺少可核验的归档关联，请重新推演。',
      // validation_failed 不在此列：普通 JSON 的 error.code 不能证明响应来源，
      // 更无法证明终审未落账；此处清除意图会让操作者换号重提而重复归档。
      // 一律保留同一命令为待核验，由人工核验原分析现场后再处理。
    };
    const rejection = definitiveRejections[code];
    if (rejection) {
      clearConfirmIntent(currentIntent.view);
      setError(rejection);
      return;
    }
    if (code === 'confirm_state_unavailable') {
      // 该码有多个发射点：真正结案，以及「不在待确认态」的任意状态
      // （如重启后新建 DRAFT 会话再点确认）。只有 current_state 确为 CLOSED
      // 才能播报「已结案」，否则就是谎报终态、让操作者以为已完成。
      const state = String(data.current_state ?? '');
      clearConfirmIntent(currentIntent.view);
      setError(state === 'CLOSED'
        ? '当前分析已结案，无需再次归档。'
        : '待确认分析尚未恢复到可归档现场，可能因服务重启。请刷新页面后重试归档；不要重新推演，原分析与草稿仍然保留。');
      return;
    }
    if (code === 'confirm_recovery_incomplete' || code === 'legacy_replay_scope_unverifiable') {
      markConfirmUncertain(
        commandId, requestBody,
        String(requestBody.profile_id), String(requestBody.episode_id), Date.now(),
      );
      setError(code === 'legacy_replay_scope_unverifiable'
        ? '旧归档记录的分析范围无法核验，请人工核验归档状态，勿重复归档。'
        : '归档已部分完成，需按同一命令续办 · 请勿重复归档');
      return;
    }
    if (resp.result === 'persistence_failed' || code.startsWith('confirm_stage_')) {
      markConfirmUncertain(
        commandId, requestBody,
        String(requestBody.profile_id), String(requestBody.episode_id), Date.now(),
      );
      setError(`归档结果未确认 · 待核验（请查看当前保存结果后重试）`);
      return;
    }
    // 空响应、HTML、未知码都不能证明未落账：保留原命令，禁止换号重提。
    markConfirmUncertain(
      commandId, requestBody,
      String(requestBody.profile_id), String(requestBody.episode_id), Date.now(),
    );
    setError('归档结果未确认 · 待核验，请重试同一命令。');
  };

  return { pendingIntent, onConfirm };
}
