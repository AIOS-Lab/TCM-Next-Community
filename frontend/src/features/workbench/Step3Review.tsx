import React from 'react';
import {
  ArrowLeft,
  Edit2,
  Sparkles,
  AlertCircle,
  FileText,
  HeartPulse,
} from 'lucide-react';
import { isSystemFactKey, isInternalFactValue, useWorkbenchStore } from '../../store/useWorkbenchStore';
import { submitCommand, type SubmitArgs } from '../../api/commands';
import { buildInputSnapshotV2 } from './inputSnapshot';
import { fieldFor, formatFixedFactOption, FOUR_DIAGNOSIS_GROUPS, parseDynamicSupplementDisplay } from './factCatalog';
import { FactStatus, recordedFactStatus } from './HistoryFourDiagnosisReadonly';
import PageFrame from './PageFrame';
import { genCommandId } from '../../lib/id';
import type { CommandResponse, FinalPack } from '../../types/api';
import { postPreflight, type SafetyScreen, type SafetyScreenItem } from '../../api/intake';
import { buildPreflightPayload } from '../../store/slices/intake';

const safetyReviewFields = {
  chronic_diseases: '慢性病史',
  allergies: '过敏体质',
  surgery_history: '手术史',
} satisfies Record<keyof SafetyScreen, string>;

function describeSafetyItem(item?: SafetyScreenItem): string {
  switch (item?.state) {
    case 'present':
    case 'observed': {
      const selected = item.values.join('、');
      const original = item.original_text;
      if (!original || original === selected) return selected || '有';
      if (!selected || original.startsWith(selected + '、')) return original;
      return `${selected}；${original}`;
    }
    case 'none':
    case 'denied':
      return '无';
    case 'unknown':
      return '不清楚';
    default:
      return '待确认';
  }
}

export default function Step3Review() {
  const s = useWorkbenchStore();
  const {
    profileInput,
    anchor,
    chiefComplaint,
    confirmedFacts,
    captureCurrent,
    captureHistory,
    phase,
    error,
    workflowId,
    setStep,
    startRun,
    setPhase,
    applyFinal,
    setHardStop,
    setClarify,
    setError,
    setConfirmMeta,
    ensureEncounterScope,
    freezeInput,
    encounterContext,
  } = s;

  const isFollowUpSource = encounterContext.kind === 'follow_up';

  /** 复诊投影会把 `历史就诊基准` 一并写入事实层；它是前次引用快照，
   *  不是本次四诊事实，第三步不得把它连同 viking:// 记录 URI 与
   *  generation_id 一起显示为「确凿事实」（ENG-OP-024）。 */
  const isInternalFactKey = isSystemFactKey;
  const capturedByKey = new Map(captureCurrent?.map(fact => [fact.key, fact]));
  const displayFacts = { ...confirmedFacts };
  for (const fact of capturedByKey.values()) {
    displayFacts[fact.key] = { factKey: fact.key, status: fact.state, source: 'operator_input', declared: true,
      factVal: Array.isArray(fact.value) ? fact.value.join('、') : fact.value ?? '' };
  }
  const visibleFactEntries = Object.entries(displayFacts)
    .filter(([key, fact]) => !isInternalFactKey(key) && !isInternalFactValue(String(fact.factVal), !!fieldFor(key)))
    // ADR-SUP-2026-11-20 §1.2：同一主题的 aspect 事实相邻展示，
    // 不因写入顺序把「痰质」和「时段」打散。
    .sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'));

  const validFacts = visibleFactEntries.filter(
    ([_, v]) => (v.status === 'observed' || v.status === 'denied') && v.factVal !== '未查'
  );

  const groupForFact = (key: string) => FOUR_DIAGNOSIS_GROUPS.find(group => group.fields.some(field => field.key === key))
    ?? FOUR_DIAGNOSIS_GROUPS.find(group => key.startsWith(`${group.key}.`));
  const reviewGroups = [...FOUR_DIAGNOSIS_GROUPS, { key: undefined, label: '补充所见' }].map(group => ({
    ...group, entries: validFacts.filter(([key]) => groupForFact(key)?.key === group.key),
  }));

  const uncheckedFacts = visibleFactEntries.filter(
    ([_, v]) => v.factVal === '未查' || v.status === 'unobserved'
  );

  /** 明确「不确定」不是事实，也不按正常或阴性处理；只随快照状态上报。 */
  const unknownFacts = visibleFactEntries.filter(
    ([_, v]) => v.status === 'unknown'
  );

  const retry = s.reviewRetryContext?.workflowId === workflowId ? s.reviewRetryContext : null;
  const handleTriggerInference = async () => {
    const current = useWorkbenchStore.getState();
    if (current.viewStep !== null || current.viewRoundIndex !== null || current.phase === 'running' || current.phase === 'closed' || current.episodeRounds.some((round) => round.workflow_id === current.workflowId && round.archived_state === 'ARCHIVED_READONLY')) return;
    const activeRetry = current.reviewRetryContext?.workflowId === workflowId ? current.reviewRetryContext : null;
    const sameFrozenInput = !!activeRetry && current.frozenRevision === current.inputRevision;
    if (!sameFrozenInput && !current.canPassGate2().pass) { setError('请先记录至少一项本次所见或明确否认的情况，再发起分析。'); return; }
    // 冻结输入：revision 与快照就此定格（同输入续审沿用原 frozenRevision）。
    if (!sameFrozenInput) freezeInput();
    const frozenRevision = sameFrozenInput
      ? (activeRetry.frozenRevision ?? current.frozenRevision ?? current.inputRevision)
      : (useWorkbenchStore.getState().frozenRevision ?? useWorkbenchStore.getState().inputRevision);
    startRun();
    setClarify({});
    try {
      // 构造结构化事实包
      const structuredFacts: Record<string, string> = {};
      for (const [k, v] of Object.entries(confirmedFacts)) {
        if (v.status === 'observed' || v.status === 'denied') {
          structuredFacts[k] = v.factVal;
        }
      }

      // 未绑定既有档案时，为本次 workflow 生成稳定且唯一的分析作用域，并立即回灌 store。
      // 禁止复用固定 prof-tmp/epi-tmp：不同档案本人会串到同一草稿与事实账本，且后续候选确认
      // 因前端 profileId/episodeId 仍为空而“看得到、点不动”。
      const scope = ensureEncounterScope();

      const diseaseName = anchor?.diseaseName ?? anchor?.tcmLabel ?? null;
      const freshArgs: SubmitArgs = {
        workflowId,
        commandId: sameFrozenInput ? activeRetry.commandId : genCommandId(),
        profileId: scope.profileId,
        episodeId: scope.episodeId,
        chief: captureCurrent ? chiefComplaint : chiefComplaint || (anchor ? anchor.plainLabel : '首次分析'),
        extra: !captureCurrent && anchor ? `病症入口：${anchor.plainLabel}${diseaseName ? ` / ${diseaseName}` : ''}` : '',
        facts: captureCurrent ? {} : structuredFacts,
        encounterType: 'first_visit',
        input: { ...buildInputSnapshotV2(
          { profileInput, anchor, chiefComplaint, confirmedFacts, captureCurrent, captureHistory, safetyScreen: s.safetyScreen, timeProcess: s.timeProcess, quickSensations: s.quickSensations, temporalOverride: s.temporalOverride },
          {
            revision: frozenRevision,
            encounterType: 'first_visit',
          },
        ), ...(s.intakeRef ? { intake_ref: s.intakeRef } : {}) },
        // 工作台不存在「现实 / 学术」二选一（Master 2026-09-28 产品边界定案）：
        // 显式声明现实语境。前门据此直接进入红旗硬停判定，不再要求语境澄清；
        // 注意此处是**加强**而非绕过前门——命中急症红旗时 reality 语境走 hard_stop，
        // 而语境不明只会被降级为「先澄清」，放行风险更高。
        contextHint: 'reality',
      };
      const args: SubmitArgs = sameFrozenInput && activeRetry.frozenArgs
        ? (activeRetry.frozenArgs as unknown as SubmitArgs)
        : freshArgs;
      const expected = activeRetry ? { state: activeRetry.expectedState, version: activeRetry.expectedVersion } : (s.confirmMeta?.state === 'DRAFT' ? s.confirmMeta : null);
      const live = useWorkbenchStore.getState();
      let activeArgs: SubmitArgs = args;
      live.watchAnalysisRun({ profile_id: activeArgs.profileId, episode_id: activeArgs.episodeId, workflow_id: activeArgs.workflowId }, activeArgs.commandId!);
      let resp: CommandResponse;
      try {
        resp = await submitCommand(expected ? { ...activeArgs, expected } : activeArgs);
      } catch (error) {
        if (useWorkbenchStore.getState().finishRunRequest(activeArgs.commandId!, undefined, true)) return;
        throw error;
      }
      if (useWorkbenchStore.getState().workflowId !== workflowId || useWorkbenchStore.getState().navigationEpoch !== live.navigationEpoch) return;

      // 草稿恢复、服务重启或首步资料微调后，前门回执（intake_ref）或 DRAFT 版本可能失效；
      // 此处静默重走前门校验并自动续签重试一次，用户无需理解回执概念，同时严格保留急症红旗拦截。
      const isStaleIntakeResp = (r: CommandResponse) => {
        if (r.result !== 'rejected') return false;
        const code = (r as { code?: string; error?: { code?: string } }).code
          ?? (r as { error?: { code?: string } }).error?.code;
        return code === 'stale_context'
          || Boolean(r.message && (r.message.includes('前门回执已失效') || r.message.includes('首步资料已变化')));
      };
      const isDraftVersionDrift = (r: CommandResponse) =>
        r.result === 'rejected'
        && r.current_state === 'DRAFT'
        && typeof r.current_version === 'number'
        && r.current_version !== (expected?.version ?? 1);

      if (isStaleIntakeResp(resp) || isDraftVersionDrift(resp)) {
        let nextInput = activeArgs.input;
        if (isStaleIntakeResp(resp)) {
          const preflightRes = await postPreflight(buildPreflightPayload(useWorkbenchStore.getState(), activeArgs.profileId));
          if (useWorkbenchStore.getState().workflowId !== workflowId || useWorkbenchStore.getState().navigationEpoch !== live.navigationEpoch) return;
          if (preflightRes.status >= 400 || preflightRes.body.status !== 'allow' || !preflightRes.body.intake_ref) {
            useWorkbenchStore.getState().finishRunRequest(activeArgs.commandId!, undefined);
            const reason = preflightRes.body.reason ?? preflightRes.body.message ?? '当前输入未通过前门核验，请核对后重试。';
            if (preflightRes.body.result === 'emergency_stop') {
              setHardStop({ message: reason });
            } else {
              setError(reason);
            }
            setPhase('idle');
            return;
          }
          useWorkbenchStore.setState({ intakeRef: preflightRes.body.intake_ref });
          if (nextInput) {
            nextInput = { ...nextInput, intake_ref: preflightRes.body.intake_ref };
          }
        }
        const retryExpected = resp.current_state === 'DRAFT' && typeof resp.current_version === 'number'
          ? { state: resp.current_state, version: resp.current_version }
          : expected;
        if (retryExpected?.state === 'DRAFT') {
          setConfirmMeta(retryExpected.state, retryExpected.version);
        }
        activeArgs = {
          ...activeArgs,
          commandId: genCommandId(),
          input: nextInput,
        };
        useWorkbenchStore.getState().watchAnalysisRun(
          { profile_id: activeArgs.profileId, episode_id: activeArgs.episodeId, workflow_id: activeArgs.workflowId },
          activeArgs.commandId!,
        );
        try {
          resp = await submitCommand(retryExpected ? { ...activeArgs, expected: retryExpected } : activeArgs);
        } catch (error) {
          if (useWorkbenchStore.getState().finishRunRequest(activeArgs.commandId!, undefined, true)) return;
          throw error;
        }
        if (useWorkbenchStore.getState().workflowId !== workflowId || useWorkbenchStore.getState().navigationEpoch !== live.navigationEpoch) return;
      }

      if (useWorkbenchStore.getState().finishRunRequest(activeArgs.commandId!, resp.data?.analysis_run)) {
        if (resp.invocation_id) useWorkbenchStore.setState({ invocationId: resp.invocation_id });
        return;
      }

      // 防御分支：工作台不应再出现语境澄清。若后端仍返回（契约漂移或字段缺失），
      // 必须如实说明并解除运行态，绝不静默悬挂（失败不假成功）。
      const data = (resp.data ?? {}) as {
        requires_clarification?: boolean;
        context_type?: string;
        clarification?: { message?: string };
        message?: string;
        retry_review?: boolean;
      };
      if (resp.result === 'model_failed') {
        if (data.retry_review && (resp.current_state === 'REVIEW_1' || resp.current_state === 'REVIEW_2') && typeof resp.current_version === 'number') {
          s.setReviewRetryContext({
            commandId: activeArgs.commandId!, expectedState: resp.current_state, expectedVersion: resp.current_version,
            workflowId, frozenRevision, frozenArgs: activeArgs as unknown as Record<string, unknown>,
          });
          setConfirmMeta(resp.current_state, resp.current_version);
          setError('审核未完成，已保留本次四诊和推演，仍不能采纳。可重试审核。');
        } else {
          setError(resp.message || '模型调用失败，请重试。');
        }
        return;
      }
      if (data.requires_clarification) {
        setClarify({
          decision: 'clarify',
          context_type: data.context_type,
          message: data.clarification?.message || data.message,
          options: (data as { clarification?: unknown }).clarification,
        });
        setError('前门要求先澄清语境（现实求助或学术讨论），工作台按现实语境处理，请重新发起推演。');
        return;
      }

      if (resp.result === 'accepted') {
        s.setReviewRetryContext(null);
        setConfirmMeta(resp.current_state, resp.current_version);
        if (resp.invocation_id) useWorkbenchStore.setState({ invocationId: resp.invocation_id });
        // 重试可能在无 SSE 的情况下完成，完整结果也可由命令回执接收。
        if (sameFrozenInput && (resp.data as Partial<FinalPack> | undefined)?.awaiting_state) applyFinal(resp.data!);
      } else if (resp.result === 'idempotent_replay' && resp.data) {
        s.setReviewRetryContext(null);
        setConfirmMeta(resp.current_state, resp.current_version);
        if (resp.invocation_id) useWorkbenchStore.setState({ invocationId: resp.invocation_id });
        applyFinal(resp.data);
      } else {
        if (resp.result === 'rejected' && resp.current_state === 'DRAFT') {
          setConfirmMeta(resp.current_state, resp.current_version);
        }
        setError(resp.message || '发起推演失败，请重试。');
      }
    } catch (err: unknown) {
      if (useWorkbenchStore.getState().workflowId !== workflowId) return;
      const e = err as { status?: number; data?: { code?: number; message?: string } };
      if (e.status === 409) {
        setError('分析状态机冲突，请刷新后重试');
      } else if (e.status === 400 && e.data?.message?.includes('emergency')) {
        setHardStop({ message: e.data.message });
      } else {
        setError(e.data?.message || (err instanceof Error ? err.message : '发起推演失败'));
      }
      setPhase('idle');
    }
  };

  const isRunning = phase === 'running';
  const isClosed = phase === 'closed' || s.episodeRounds.some((round) => round.workflow_id === workflowId && round.archived_state === 'ARCHIVED_READONLY');
  const isAwaiting = phase === 'awaiting';

  const editable = s.viewStep === null && s.viewRoundIndex === null && !isRunning && !isClosed;
  const footerActions = s.viewStep === null && s.viewRoundIndex === null && (
    <div className="page-actions-row">
      {editable && <button type="button" className="btn" onClick={() => setStep(2)}>
        <ArrowLeft size={16} />
        <span>返回四诊深化</span>
      </button>}
      {isClosed ? (
        !isFollowUpSource && s.profileId && s.episodeId ? <button type="button" className="btn btn-primary btn-page-primary" data-testid="step3-enter-followup-btn" onClick={() => s.requestEncounter({ kind: 'start_follow_up', profileId: s.profileId!, sourceEpisodeId: s.episodeId!, sourceWorkflowId: workflowId, profileInput })}>立即基于本次确认进入复诊</button> : <span className="page-actions-hint">本次分析已归档。</span>
      ) : isAwaiting ? (
        <span className="page-actions-hint">当前建议已生成，请在右栏审阅或确认归档。</span>
      ) : isRunning ? (
        <button
          type="button"
          data-testid="trigger-inference"
          className="btn btn-primary btn-page-primary"
          disabled
        >
          <Sparkles size={18} />
          <span>推理席辨证与审核反向证伪中…</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="trigger-inference"
          onClick={handleTriggerInference}
          disabled={isRunning || isClosed || isAwaiting}
          className="btn btn-primary btn-page-primary"
        >
          <Sparkles size={18} />
          <span>{retry && s.frozenRevision === s.inputRevision ? '重试审核' : '确认事实，发起经方辨证推演'}</span>
        </button>
      )}
    </div>
  );

  return (
    <PageFrame
      testId="step3-review-page"
      eyebrow="初次分析"
      title="要素核对与推演"
      description={isFollowUpSource
        ? '核对本次复诊来源现场；前次承诺与实际执行以前次归档为准。'
        : '核对档案画像、诉求与四诊事实，确认后发起分析；系统不代替操作者作最终判断。'}
      status={isAwaiting ? undefined : <span className={`badge ${isAwaiting ? 'badge-accent' : isRunning ? 'badge-accent' : isClosed ? 'badge-muted' : 'badge-muted'}`}>
        {isRunning ? '正在分析' : isAwaiting ? '待确认建议' : isClosed ? '历史分析 · 只读参考' : '等待核对'}
      </span>}
      busy={isRunning}
      actions={footerActions}
    >
      <section className="section-card review-hero">
        <div>
          <h2>核对本次信息</h2>
          <p className="section-muted">核对后即可开始辨证推演</p>
        </div>
        {editable && <button type="button" onClick={() => setStep(1)} className="btn btn-sm">
          <Edit2 size={13} aria-hidden="true" />
          <span>修改建档与诉求</span>
        </button>}
      </section>

      {error && !error.includes('undefined') && (
        <div className="review-alert" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <section className="section-card ui-section-card">
        <header className="review-section-head">
          <h2><FileText size={15} aria-hidden="true" />健康档案与本次诉求</h2>
          <button disabled={!editable} type="button" onClick={() => setStep(1)}
            className="btn btn-icon btn-sm review-icon-btn" title="回到第一步修正" aria-label="回到第一步修正">
            <Edit2 size={13} aria-hidden="true" />
          </button>
        </header>

        <div className="review-fact-grid">
          <div className="review-fact-item">
            <span className="review-fact-label">档案本人：</span>
            <span className="review-fact-val">{profileInput.name} <span className="review-profile-meta">
              ({profileInput.gender === 'unknown' ? '性别未采' : profileInput.gender === 'female' ? '女' : '男'} · {profileInput.age === '' ? '年龄未采' : `${profileInput.age}岁`})
            </span></span>
          </div>
          <div className="review-fact-item">
            <span className="review-fact-label">联系电话：</span>
            <span className="review-fact-val">{profileInput.phone || '未填写'}</span>
          </div>
          {(Object.keys(safetyReviewFields) as (keyof SafetyScreen)[]).map(key => {
            const item = s.safetyScreen[key];
            const highlighted = item?.state === 'present' || item?.state === 'observed';
            const tone = highlighted ? (key === 'allergies' || key === 'surgery_history' ? 'risk' : 'process')
              : item?.state === 'none' || item?.state === 'denied' ? 'neutral' : 'muted';
            return <div key={key} className="review-fact-item">
              <span className="review-fact-label">{safetyReviewFields[key]}：</span>
              <span className={`review-fact-val fact-status fact-status--${tone}`}>{describeSafetyItem(item)}</span>
            </div>;
          })}
        </div>

        <div className="review-complaint-band">
          <span className="review-fact-label">{isFollowUpSource ? '复诊核对摘要：' : '本次诉求：'}</span>
          {anchor && <span className="review-anchor-badge">
            {anchor.plainLabel} {anchor.tcmLabel ? `· ${anchor.tcmLabel}` : ''}
          </span>}
          <span>{chiefComplaint || '无补充自述'}</span>
          {!isFollowUpSource && s.quickSensations && Object.values(s.quickSensations).flat().length > 0 && <div><span className="review-fact-label">快捷体感与诱因：</span>{Object.values(s.quickSensations).flat().join('、')}</div>}
        </div>
      </section>

      <section className="section-card ui-section-card">
        <header className="review-section-head">
          <h2><HeartPulse size={15} aria-hidden="true" />已确认四诊信息 ({validFacts.length})</h2>
          <button disabled={!editable} type="button" onClick={() => setStep(2)}
            className="btn btn-icon btn-sm review-icon-btn" title="回到四诊深化修正" aria-label="回到四诊深化修正">
            <Edit2 size={13} aria-hidden="true" />
          </button>
        </header>

        {validFacts.length === 0 ? (
          <div className="review-empty">尚未记录本次所见或明确否认的情况。可以返回补充后再发起分析。</div>
        ) : (
          <div className="review-four-groups">
            {reviewGroups.filter(group => group.entries.length > 0).map(group => (
              <section key={group.label} className="review-four-group">
                <h3>{group.label}</h3>
                <div className="review-fact-grid">
                  {group.entries.map(([k, v]) => {
                    const supplement = parseDynamicSupplementDisplay(k, v.factVal);
                    const value = supplement?.answer ?? displayFixedValue(capturedByKey.get(k)?.value ?? v.factVal, k);
                    return <div key={k} className="review-fact-item">
                      <span className="review-fact-label">{supplement?.topic ?? factDisplayLabel(k)}</span>
                      <div className="review-fact-detail">
                        <FactStatus status={recordedFactStatus(v.status === 'denied' ? 'denied' : 'observed', value, fieldFor(k))} />
                        <span className="review-fact-val">{value}</span>
                      </div>
                    </div>;
                  })}
                </div>
              </section>
            ))}
          </div>
        )}

        {uncheckedFacts.length > 0 && (
          <div className="review-footnote">
            <span>显式未查项目：</span>
            <span>{uncheckedFacts.map(([key]) => factDisplayLabel(key)).join('、')}</span>
          </div>
        )}
        {unknownFacts.length > 0 && (
          <div className="review-footnote review-risk-caution">
            <span>已标记为不确定（不按正常或阴性计算）：</span>
            <span>{unknownFacts.map(([key]) => factDisplayLabel(key)).join('、')}</span>
          </div>
        )}
      </section>

      {/* 已归档时不再在本页嵌第二套复诊任务页；顶栏“复诊”是唯一入口，
          避免重复主动作与滚动嵌套。 */}
    </PageFrame>
  );
}

const aspectLabels: Record<string, string> = { 痰质: '痰质', 时段: '时段', 频次: '频次', 诱因: '诱因' };

function factDisplayLabel(key: string): string {
  const aspect = key.startsWith('四诊.问诊.咳嗽.') ? aspectLabels[key.split('.').pop() ?? ''] : undefined;
  return fieldFor(key)?.label ?? (aspect ? `咳嗽 · ${aspect}` : '补充所见');
}

function displayFixedValue(value: string | string[], key: string): string {
  if (fieldFor(key)?.kind === 'text') return String(value);
  return (Array.isArray(value) ? value : [value]).map(formatFixedFactOption).join('、');
}
