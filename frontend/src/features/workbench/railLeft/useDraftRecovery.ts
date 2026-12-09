import { useEffect, useState } from 'react';
import { discardCommand, inspectDraft, restoreDraftExplicit, type DraftReceipt, type RestoreDraftResponse } from '../../../api/drafts';
import { genCommandId } from '../../../lib/id';
import { applyAsyncResult, captureAsyncScope, closeEncounterSafely, isCurrentNavScope, useWorkbenchStore, type WorkbenchState } from '../../../store/useWorkbenchStore';
import type { Episode } from '../../../types/api';
import { decideInspectOutcome, decideRestoreOutcome } from '../draftRestore';
import type { PendingDraftSummary } from '../types';
import type { RestorableDraftEntry } from './entryTab';

export function useDraftRecovery({ viewedProfileId, episodeList, drawerScanRevision, recoveryNavigationEpoch, requestEncounter, setDraftVerification, setExpandedDraftProfileId, setPreservedNotice }: {
  viewedProfileId: string | null;
  episodeList: Episode[];
  drawerScanRevision: number;
  recoveryNavigationEpoch: number;
  requestEncounter: WorkbenchState['requestEncounter'];
  setDraftVerification: WorkbenchState['setDraftVerification'];
  setExpandedDraftProfileId: (id: string | null) => void;
  setPreservedNotice: (notice: string) => void;
}) {
  // P3：纯读扫描得到的「可恢复草稿」条目（显式恢复入口的数据源）
  const [restorableDrafts, setRestorableDrafts] = useState<RestorableDraftEntry[]>([]);
  const [draftsScanning, setDraftsScanning] = useState(false);

  // 波次二（重构计划 §3.2 / §8.3）：当前档案的纯读扫描——只读 inspect 填充
  // 「待确认建议」显式入口，绝不自动恢复；切换档案或迟到结果一律丢弃。
  const episodeScanKey = episodeList.map((ep) => ep.episode_id || ep.id || '').join('|');
  useEffect(() => {
    const pid = viewedProfileId;
    if (!pid || !episodeScanKey) { setRestorableDrafts([]); setDraftsScanning(false); return; }
    let cancelled = false;
    setDraftsScanning(true);
    const scope = captureAsyncScope();
    const ids = episodeScanKey.split('|').filter(Boolean);
    void (async () => {
      try {
        const found: RestorableDraftEntry[] = [];
        for (const eid of ids) {
          const resp = await inspectDraft(pid, eid);
          if (cancelled || !isCurrentNavScope(scope)) return;
          const decision = decideInspectOutcome(resp, Date.now());
          if (decision.proceed && decision.receipt) {
            const draftObj = resp.draft;
            const infObj = draftObj?.inference as { prescription_name?: string; suggested_doses?: number } | undefined;
            found.push({
              profileId: pid,
              episodeId: eid,
              receipt: decision.receipt as DraftReceipt,
              chiefComplaint: typeof draftObj?.chief_complaint === 'string' ? draftObj.chief_complaint : undefined,
              prescriptionName: typeof infObj?.prescription_name === 'string' ? infObj.prescription_name : undefined,
              suggestedDoses: typeof infObj?.suggested_doses === 'number' ? infObj.suggested_doses : null,
            });
          }
        }
        if (!cancelled && isCurrentNavScope(scope)) setRestorableDrafts(found);
      } finally {
        if (!cancelled) setDraftsScanning(false);
      }
    })();
    return () => { cancelled = true; };
  }, [viewedProfileId, episodeScanKey, drawerScanRevision, recoveryNavigationEpoch]);

  /**
   * P3 §3.4 A10 分支（链 A 与链 B 共用）：按结果形态落到可见状态，绝不伪造恢复工作面。
   */
  const applyRestoreOutcome = (
    out: RestoreDraftResponse,
    receipt: DraftReceipt,
    eid: string,
    scope: ReturnType<typeof captureAsyncScope>,
  ): void => {
    // A10 判定统一由 draftRestore 提供（与链 B 同源，避免两处分支表漂移）
    const decision = decideRestoreOutcome(out, receipt, Date.now());
    // 无论成功或失败，状态写入一律在作用域守卫内：A→B 后 A 的迟到响应
    // 不得把 A 的 code/draftId 写进 B 的提示条，也不得清掉 B 的提示条（§5.4）。
    if (decision.applied) {
      applyAsyncResult(scope, () => {
        setDraftVerification(null);
        const st = useWorkbenchStore.getState();
        if (st.recordSelection) st.closeProfileRecord();
        st.setEpisode(eid);
        st.applyBackendDraft({
          ...out.draft!,
          recommendation_generated_at:
            out.draft?.recommendation_generated_at ??
            out.receipt?.recommendation_generated_at ??
            receipt.recommendation_generated_at ??
            null,
        });
      });
      setExpandedDraftProfileId(null);
      return;
    }
    applyAsyncResult(scope, () => setDraftVerification(decision.verification));
  };

  /**
   * P3 §3.4 链 A：显式恢复单个可恢复条目。
   * 顺序固定：A4 生成 commandId → A5 导航 → A6 判定 → A7 取 workflowId
   * → A8 导航提交后、POST 前捕获 scope → A9 显式恢复 → A10 分支。
   */
  const resumeDraftEntry = async (
    pid: string,
    eid: string,
    receipt: DraftReceipt,
  ): Promise<void> => {
    const draftWorkflowId = receipt.scope?.workflow_id;
    if (typeof draftWorkflowId !== 'string' || !draftWorkflowId.trim()) {
      setDraftVerification({
        code: 'draft_ownership_conflict',
        draftId: receipt.draft_id ?? null,
        at: Date.now(),
      });
      return;
    }
    // A4：每次用户动作生成一次 commandId；本链不自动重发，重试导航也不换新 ID
    const commandId = genCommandId();
    // A5：resume_draft 恒走严格保存与单次提交（P3 §3.5）
    const nav = await requestEncounter({
      kind: 'resume_draft',
      workflowId: draftWorkflowId,
      profileId: pid,
      episodeId: eid,
      draftId: receipt.draft_id,
      stateVersion: receipt.state_version,
      generationId: receipt.generation_id,
    });
    // A6
    if (nav.status !== 'opened') {
      if (nav.status === 'blocked') return; // 由 store 的 encounterNavError 提示条呈现
      setDraftVerification({
        code: 'unverifiable_response',
        draftId: receipt.draft_id,
        at: Date.now(),
      });
      return;
    }
    // A7
    const wf = nav.workflowId ?? draftWorkflowId;
    if (!wf) {
      setDraftVerification({
        code: 'draft_ownership_conflict',
        draftId: receipt.draft_id ?? null,
        at: Date.now(),
      });
      return;
    }
    // A8：必须在导航提交之后捕获——导航前捕获会把每次正常成功都误杀（C3.2 B1）
    const scope = captureAsyncScope();
    // A9
    const out = await restoreDraftExplicit({
      commandId,
      workflowId: wf,
      profileId: pid,
      episodeId: eid,
      expectedDraftId: receipt.draft_id,
      expectedStateVersion: receipt.state_version,
      expectedGenerationId: receipt.generation_id,
    });
    // A10
    applyRestoreOutcome(out, receipt, eid, scope);
  };

  /**
   * 统一本地待确认草稿恢复：若服务端存在同源草稿则走显式恢复链路；
   * 仅存于本机或服务端无草稿时，通过 recallPendingDraft 回到可编辑待确认工作面。
   */
  const handleRecallPendingDraft = async (d: PendingDraftSummary): Promise<void> => {
    if (d.profileId && d.episodeId) {
      const cached = restorableDrafts.find(
        (item) =>
          item.profileId === d.profileId &&
          item.episodeId === d.episodeId &&
          item.receipt.scope?.workflow_id === d.workflowId,
      );
      if (cached) {
        await resumeDraftEntry(d.profileId, d.episodeId, cached.receipt);
        return;
      }
      const resp = await inspectDraft(d.profileId, d.episodeId);
      const decision = decideInspectOutcome(resp, Date.now());
      if (decision.proceed && decision.receipt && decision.receipt.scope?.workflow_id === d.workflowId) {
        await resumeDraftEntry(d.profileId, d.episodeId, decision.receipt);
        return;
      }
      if (decision.verification) {
        setDraftVerification(decision.verification);
        return;
      }
    }
    const recalled = await useWorkbenchStore.getState().recallPendingDraft(d.workflowId);
    if (recalled) {
      setExpandedDraftProfileId(null);
      setPreservedNotice('');
    } else {
      setPreservedNotice('当前待确认建议暂无法恢复，原分析现场已保留。');
    }
  };

  /** 删除服务端待确认草稿，并同步清理同源本机草稿条目。 */
  const handleDiscardRestorableDraft = async (item: RestorableDraftEntry): Promise<void> => {
    const wf = item.receipt.scope?.workflow_id;
    if (!wf) {
      setDraftVerification({ code: 'draft_ownership_conflict', draftId: item.receipt.draft_id ?? null, at: Date.now() });
      return;
    }
    try {
      const resp = await discardCommand({
        workflowId: wf,
        profileId: item.profileId,
        episodeId: item.episodeId,
        expectedState: item.receipt.awaiting_state || 'AWAITING_OPERATOR_CONFIRMATION',
        expectedVersion: item.receipt.state_version,
        expectedDraftId: item.receipt.draft_id,
        generationId: item.receipt.generation_id,
      });
      if (resp.result === 'discarded' || resp.result === 'idempotent_replay') {
        await closeEncounterSafely('drop', wf);
        setRestorableDrafts((prev) =>
          prev.filter((entry) => !(entry.profileId === item.profileId && entry.episodeId === item.episodeId)),
        );
        const st = useWorkbenchStore.getState();
        if (st.profileId === item.profileId && st.episodeId === item.episodeId && st.workflowId === wf) {
          st.applyDiscardSuccess();
        }
        setPreservedNotice('已删除该待确认建议。');
      } else {
        setPreservedNotice(`删除待确认建议未完成：${resp.message || resp.result}，条目已保留。`);
      }
    } catch {
      setPreservedNotice('删除待确认建议请求失败，条目已保留。');
    }
  };

  /**
   * 「重新查看」：只重跑纯读刷新回执，绝不自动重发 restore（P3 §3.4 通用规则）。
   */
  const reinspectCurrentDraft = async (): Promise<void> => {
    const st = useWorkbenchStore.getState();
    if (!st.profileId || !st.episodeId) return;
    const resp = await inspectDraft(st.profileId, st.episodeId);
    const decision = decideInspectOutcome(resp, Date.now());
    if (decision.proceed && decision.receipt) {
      const draftObj = resp.draft;
      const infObj = draftObj?.inference as { prescription_name?: string; suggested_doses?: number } | undefined;
      setDraftVerification(null);
      setRestorableDrafts((prev) => {
        const rest = prev.filter(
          (item) => !(item.profileId === st.profileId && item.episodeId === st.episodeId),
        );
        return [
          {
            profileId: st.profileId as string,
            episodeId: st.episodeId as string,
            receipt: decision.receipt as DraftReceipt,
            chiefComplaint: typeof draftObj?.chief_complaint === 'string' ? draftObj.chief_complaint : undefined,
            prescriptionName: typeof infObj?.prescription_name === 'string' ? infObj.prescription_name : undefined,
            suggestedDoses: typeof infObj?.suggested_doses === 'number' ? infObj.suggested_doses : null,
          },
          ...rest,
        ];
      });
      return;
    }
    if (decision.verification === null) {
      // 纯读确认该病程已无草稿：撤掉提示条与条目，不伪造「可恢复」
      setDraftVerification(null);
      setRestorableDrafts((prev) =>
        prev.filter(
          (item) => !(item.profileId === st.profileId && item.episodeId === st.episodeId),
        ),
      );
      return;
    }
    setDraftVerification(decision.verification);
  };

  return { episodeScanKey, restorableDrafts, setRestorableDrafts, draftsScanning, applyRestoreOutcome, resumeDraftEntry, handleRecallPendingDraft, handleDiscardRestorableDraft, reinspectCurrentDraft };
}
