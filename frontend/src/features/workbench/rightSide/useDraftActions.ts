import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import {
  discardCommand,
  inspectDraft,
  saveDraft,
} from '../../../api/drafts';
import { isReceiptVerifiable } from '../draftRestore';

type State = ReturnType<typeof useWorkbenchStore.getState>;

type DraftActionOptions = Pick<State, 'profileId' | 'episodeId' | 'workflowId' | 'ensureEncounterScope' | 'draftOp' | 'confirmMeta' | 'backendDraft' | 'generationId' | 'setDraftOp' | 'setDraftNotice' | 'markRoundSealed' | 'setError' | 'setDraftVerification' | 'setBackendDraft' | 'setConfirmMeta' | 'applyDiscardSuccess'> & {
  result: State['result'];
  setSealedWorkflow: (workflowId: string) => void;
  isSubmitting: boolean;
  setIsSubmitting: (submitting: boolean) => void;
};

export function useDraftActions({
  profileId, episodeId, workflowId, ensureEncounterScope, draftOp, confirmMeta,
  backendDraft, generationId, setDraftOp, setDraftNotice, markRoundSealed, setError,
  setDraftVerification, setBackendDraft, setConfirmMeta, applyDiscardSuccess,
  result, setSealedWorkflow, isSubmitting, setIsSubmitting,
}: DraftActionOptions) {
  /** 保存为草稿（SPEC §7.2）：保存中防重复点击；失败如实显示并保留当前结果 */
  const onSaveDraft = async () => {
    let effectiveProfileId = profileId;
    let effectiveEpisodeId = episodeId;
    if ((!effectiveProfileId || !effectiveEpisodeId) && workflowId) {
      const scope = ensureEncounterScope();
      effectiveProfileId = scope.profileId;
      effectiveEpisodeId = scope.episodeId;
    }
    if (draftOp === 'saving' || !confirmMeta || !effectiveProfileId || !effectiveEpisodeId) return;
    // 提交前捕获导航/相遇代次与作用域，供回执落地前复检（SPEC §11.2：保存回执不匹配当前
    // profileId/episodeId/workflowId/selectionId 时按迟到结果丢弃并维持本地现场）。
    const { navigationEpoch, encounterEpoch } = useWorkbenchStore.getState();
    const savedProfileId = effectiveProfileId;
    const savedEpisodeId = effectiveEpisodeId;
    setDraftOp('saving');
    setDraftNotice(null);
    try {
      const resp = await saveDraft({
        workflowId,
        profileId: effectiveProfileId,
        episodeId: effectiveEpisodeId,
        expectedState: confirmMeta.state,
        expectedVersion: backendDraft?.stateVersion ?? confirmMeta.version,
        generationId,
        draftId: backendDraft?.draftId ?? null,
        // SPEC §4.2：草稿须携带 profile_snapshot 与 anchor，恢复后第四阶段才能完整呈现档案本人与病症锚点
        profileSnapshot: { ...useWorkbenchStore.getState().profileInput, phone: undefined },
        chiefComplaint: useWorkbenchStore.getState().chiefComplaint,
        anchor: (useWorkbenchStore.getState().anchor ?? null) as unknown as Record<string, unknown> | null,
        currentResult: (result as unknown as Record<string, unknown>) ?? null,
      });
      // §11.2 / 与 discard、confirm 同构：回执落地前复检当前三元组与双纪元；在途切档后的
      // 迟到回执丢弃，不把 A 的草稿元数据与提示写进 B 的本地现场。
      const afterScope = useWorkbenchStore.getState();
      if (afterScope.profileId !== savedProfileId || afterScope.episodeId !== savedEpisodeId || afterScope.workflowId !== workflowId ||
          afterScope.navigationEpoch !== navigationEpoch || afterScope.encounterEpoch !== encounterEpoch) {
        setDraftOp('idle');
        return;
      }
      if ((resp.error?.code === 'ENCOUNTER_ALREADY_SEALED' || (resp as unknown as {code?: string}).code === 'ENCOUNTER_ALREADY_SEALED')) { markRoundSealed(workflowId); setSealedWorkflow(workflowId); setDraftOp('failed'); setDraftNotice(null); setError('该分析已归档，无法修改'); return; }
      if (resp.result === 'accepted' || resp.result === 'idempotent_replay') {
        // P3 §4：只有回执可校验才算「后端已保存」。缺回执的成功（旧服务端/代理）
        // 一律按 unverifiable_response 静默降级，绝不显示「已保存」，
        // 也不宣称草稿未落盘（写盘可能已成功），保持 backendDraft 原值。
        const receipt = resp.receipt;
        if (!isReceiptVerifiable(receipt)) {
          setDraftOp('failed');
          setDraftNotice(null);
          setDraftVerification({ code: 'unverifiable_response', draftId: null, at: Date.now() });
          return;
        }
        const savedAt = receipt.saved_at || resp.saved_at || Math.floor(Date.now() / 1000);
        const timeText = new Date(savedAt * 1000).toLocaleTimeString('zh-CN', { hour12: false });
        setDraftNotice(`已保存为草稿 · ${timeText}`);
        setBackendDraft({
          draftId: receipt.draft_id,
          stateVersion: receipt.state_version,
          savedAt,
          generationId: receipt.generation_id ?? resp.generation_id ?? generationId,
        });
        // 保存后端已把状态机版本推进到草稿版本，同步本地终审口径，防后续 409
        if (resp.state) setConfirmMeta(resp.state, receipt.state_version);
        setDraftVerification(null);
        setDraftOp('idle');
      } else {
        // 后台静默容错（Master 2026-11-01 定案）：
        // 草稿自动同步失败时后台静默降级，清空 draftNotice 防止误报“已保存”，不向中栏抛出工程化红框报错
        setDraftOp('failed');
        setDraftNotice(null);
      }
    } catch {
      // 网络抖动或服务离线：后台静默容错，不干扰临床界面；迟到异常同样不得改写当前现场。
      const current = useWorkbenchStore.getState();
      const scopeMatched = current.profileId === savedProfileId && current.episodeId === savedEpisodeId &&
        current.workflowId === workflowId && current.navigationEpoch === navigationEpoch && current.encounterEpoch === encounterEpoch;
      if (scopeMatched) {
        setDraftOp('failed');
        setDraftNotice(null);
      } else {
        setDraftOp('idle');
      }
    }
  };


  /**
   * 弃用本方（2026-09-21 SPEC §3.3 / §7.1）：
   * 删除当前推理产物与后端草稿，保留健康档案与四诊事实，返回第一阶段；
   * 可从第三阶段重新确认事实并再次推演。失败时前端现场完整保留（§7.4）。
   */
  const onDiscard = async () => {
    if (isSubmitting || !confirmMeta || !profileId || !episodeId) return;
    const ok = window.confirm(
      '确认弃用本方？\n\n' +
        '· 将删除当前推演结果与待确认草稿（含研析交流内容）；\n' +
        '· 健康档案与已采集、已确认的四诊事实全部保留；\n' +
        '· 返回第一阶段，可修改后重新推演。'
    );
    if (!ok) return;
    const { navigationEpoch, encounterEpoch } = useWorkbenchStore.getState();
    setIsSubmitting(true);
    try {
      if (!backendDraft?.draftId) {
        setError('缺少可核验的草稿回执，请先重新查看草稿，未执行弃用。');
        return;
      }
      const inspected = await inspectDraft(profileId, episodeId);
      const current = useWorkbenchStore.getState();
      if (current.profileId !== profileId || current.episodeId !== episodeId || current.workflowId !== workflowId ||
          current.navigationEpoch !== navigationEpoch || current.encounterEpoch !== encounterEpoch ||
          current.backendDraft?.draftId !== backendDraft.draftId || current.backendDraft?.stateVersion !== backendDraft.stateVersion ||
          current.backendDraft?.generationId !== backendDraft.generationId) return;
      const receipt = inspected.receipt;
      if (inspected.result !== 'inspected' || inspected.status !== 'present' || !isReceiptVerifiable(receipt) ||
          !receipt.scope || receipt.scope.profile_id !== profileId || receipt.scope.episode_id !== episodeId ||
          receipt.scope.workflow_id !== workflowId || receipt.draft_id !== backendDraft.draftId ||
          receipt.state_version !== backendDraft.stateVersion ||
          !(receipt.generation_id === null || (typeof receipt.generation_id === 'string' && receipt.generation_id.trim())) ||
          receipt.generation_id !== backendDraft.generationId) {
        setError('草稿回执或归属无法核验，请重新查看草稿，未执行弃用。');
        return;
      }
      const resp = await discardCommand({
        workflowId,
        profileId,
        episodeId,
        expectedState: confirmMeta.state,
        expectedVersion: receipt.state_version,
        expectedDraftId: receipt.draft_id,
        generationId: receipt.generation_id,
      });
      const after = useWorkbenchStore.getState();
      if (after.profileId !== profileId || after.episodeId !== episodeId || after.workflowId !== workflowId ||
          after.navigationEpoch !== navigationEpoch || after.encounterEpoch !== encounterEpoch ||
          after.backendDraft?.draftId !== receipt.draft_id || after.backendDraft?.stateVersion !== receipt.state_version ||
          after.backendDraft?.generationId !== receipt.generation_id) return;
      if ((resp.error?.code === 'ENCOUNTER_ALREADY_SEALED' || (resp as unknown as {code?: string}).code === 'ENCOUNTER_ALREADY_SEALED')) { markRoundSealed(workflowId); setSealedWorkflow(workflowId); setError('该分析已归档，无法修改'); return; }
      if (resp.result === 'discarded' || resp.result === 'idempotent_replay') {
        applyDiscardSuccess();
      } else {
        setError(`弃用未完成：${resp.message || resp.result}。当前结果与草稿保留，可重试。`);
      }
    } catch (e) {
      const current = useWorkbenchStore.getState();
      if (current.profileId === profileId && current.episodeId === episodeId && current.workflowId === workflowId &&
          current.navigationEpoch === navigationEpoch && current.encounterEpoch === encounterEpoch)
        setError(`弃用结果暂不可核验：${String(e)}。请重新查看草稿后再操作。`);
    } finally {
      setIsSubmitting(false);
    }
  };

  return { onSaveDraft, onDiscard };
}
