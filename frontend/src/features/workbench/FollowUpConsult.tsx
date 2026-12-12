import { operatorMessage } from '../../lib/operatorMessage';
import { hasCurrentFormula, noCurrentFormulaMessage, suggestedDoseLabel } from './recommendationDisplay';
import FixedFourDiagnosis from './FixedFourDiagnosis';
import FollowUpTimeEvents from './FollowUpTimeEvents';
import { UiTextarea, UiCapsule } from '../../components/ui';
import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Loader2, RefreshCw } from 'lucide-react';
import {
  feedbackAction, sampleRequest, SampleApiError, FeedbackSession, FollowUpQuestion, FollowUpReference,
  FollowUpOption, isMultiSelect, isExclusiveOption,
} from '../../api/feedback';
import { captureAsyncScope, isCurrentNavScope, useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { FinalPack } from '../../types/api';
import PageFrame from './PageFrame';
import { FOUR_DIAGNOSIS_GROUPS } from './factCatalog';

type Props = {
  profileId: string;
  sourceEpisodeId: string;
  sourceWorkflowId: string;
  feedbackSessionId: string;
};

type SurfacePayload = {
  session: FeedbackSession;
  surface: { questions: FollowUpQuestion[]; generation_id: string; text: string };
};

type FinalReviewPayload = {
  final_review: { blockers: { message: string }[]; ready_for_freeze: boolean };
};

const ROLE_LABEL: Record<string, string> = {
  execution: '执行核对',
  current_goal: '本次目标',
  followup_outcome: '本次变化',
  differentiation: '具体变化',
  safety: '安全核对',
};

const ROLE_ORDER = ['followup_outcome', 'current_goal', 'differentiation', 'safety', 'execution'];

function filterQuestions(questions: FollowUpQuestion[]) {
  const seen = new Set<string>();
  return questions.filter(q => {
    const key = q.text.trim();
    if (q.role === 'execution' || /是否按建议服用|是否按.*服药|服药依从/.test(key) || seen.has(key) || seen.has(q.question_id)) return false;
    seen.add(key); seen.add(q.question_id); return true;
  });
}

function firstComplaint(session: FeedbackSession | null) {
  const timeSources = new Set(session?.time_events?.map(event => event.source_message_id));
  return session?.messages.find((message) => message.role === 'operator' && !timeSources.has(message.message_id))?.text || '';
}

function optionLabel(question: FollowUpQuestion, optionId: string) {
  return question.options.find((option) => option.option_id === optionId)?.label || '';
}

/** 多选答案按题目选项顺序稳定排序，摘要与提交不因点击顺序漂移。 */
function orderSelected(question: FollowUpQuestion, ids: string[]): string[] {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const order = new Map(question.options.map((option, index) => [option.option_id, index]));
  return unique.sort((a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
}

/** 选择/取消一个选项，并保证第三态与具体选项互斥（ADR-SUP-2026-11-20）。 */
function toggleOption(
  question: FollowUpQuestion,
  current: string[],
  option: FollowUpOption,
): string[] {
  if (!isMultiSelect(question)) return [option.option_id];
  const selected = new Set(current);
  const exclusiveIds = new Set(question.options.filter(isExclusiveOption).map((item) => item.option_id));
  if (isExclusiveOption(option)) {
    // 选排他项（不确定 / 以上都没有）：清空同题全部具体选项，只保留它自己。
    return selected.has(option.option_id) ? [] : [option.option_id];
  }
  // 选具体项：先清空排他项，再切换该项。
  exclusiveIds.forEach((id) => selected.delete(id));
  if (selected.has(option.option_id)) selected.delete(option.option_id);
  else selected.add(option.option_id);
  return orderSelected(question, Array.from(selected));
}

/** 选项标签能否在摘要里表达该题的多选结果。 */
function optionLabels(question: FollowUpQuestion, ids: string[]): string {
  return orderSelected(question, ids)
    .map((id) => optionLabel(question, id))
    .filter(Boolean)
    .join('、');
}

/**
 * 安全题即时提示（ENG-OP-009）：只做可见性提示，不替代后端前门硬拦截。
 * 明确的短范围否定（无/没有/未见/否认/均无/不伴）不提示；其余选中项提示将进行安全核对。
 */
function isNegatedSafetyLabel(label: string) {
  return /(?:无|没有|未见|未有|否认|均无|不伴)/.test(label);
}

function buildVisitSummary(questions: FollowUpQuestion[], choices: Record<string, string[]>, notes: string) {
  const lines = questions
    .map((question) => {
      const label = optionLabels(question, choices[question.question_id] || []);
      const group = ROLE_LABEL[question.role] || question.role;
      return label ? `${group}：${label}` : '';
    })
    .filter(Boolean);
  const supplement = notes.trim();
  if (!lines.length && !supplement) return '';
  return `本次复诊核对：${lines.join('；')}${supplement ? `；补充说明：${supplement}` : ''}`;
}

export default function FollowUpConsult({ profileId, sourceEpisodeId, sourceWorkflowId, feedbackSessionId }: Props) {
  const [session, setSession] = useState<FeedbackSession | null>(null);
  const [questions, setQuestions] = useState<FollowUpQuestion[]>([]);
  const [generationId, setGenerationId] = useState('');
  const [surfaceText, setSurfaceText] = useState('');
  const draftKey = `tcm-followup-collection.${feedbackSessionId}`;
  const readDraft = () => { try { return JSON.parse(sessionStorage.getItem(draftKey) || '{}') as { choices?: Record<string, string[]>; notes?: string }; } catch { return {}; } };
  const [choices, setChoices] = useState<Record<string, string[]>>(() => readDraft().choices || {});
  const [notes, setNotes] = useState(() => readDraft().notes || '');
  const capture = useWorkbenchStore(s => s.captureCurrent);
  useEffect(() => { sessionStorage.setItem(draftKey, JSON.stringify({ choices, notes })); }, [draftKey, choices, notes]);
  const [busy, setBusy] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [error, setError] = useState('');
  const retryAction = useRef<() => Promise<unknown>>(async () => {});
  const [notice, setNotice] = useState('');
  const [timeDirty, setTimeDirty] = useState(false);
  const autoStarted = useRef(false);
  // 双击/双标签在途锁：React 状态更新是异步的，仅靠 busy 无法阻止同一 tick 的第二次点击。
  const inFlight = useRef(false);
  const storePhase = useWorkbenchStore((s) => s.phase);
  const storeResult = useWorkbenchStore((s) => s.result);
  const storeStage = useWorkbenchStore((s) =>
    s.encounterContext.kind === 'follow_up' ? s.encounterContext.stage : null);
  const analysisStarted = storeStage === 'analyze' || (storeStage === 'collect' && storePhase === 'running');
  const inference = storeResult?.inference;
  useEffect(() => { if (storePhase !== 'running') setNotice(current => current === '分析已受理，正在进入本次复诊推演。' ? '' : current); }, [storePhase]);

  const syncRoundIndex = (loaded: FeedbackSession) => {
    if (typeof loaded.round_index !== 'number') return;
    const st = useWorkbenchStore.getState();
    if (st.encounterContext.kind === 'follow_up' && st.encounterContext.feedbackSessionId === loaded.feedback_session_id && st.roundIndex !== loaded.round_index) {
      useWorkbenchStore.setState({ roundIndex: loaded.round_index });
    }
  };

  const applySurface = (payload: SurfacePayload) => {
    setSession(payload.session);
    syncRoundIndex(payload.session);
    setQuestions(filterQuestions(payload.surface.questions || []));
    setGenerationId(payload.surface.generation_id || '');
    setSurfaceText(payload.surface.text || '');
    setChoices(readDraft().choices || {});
  };

  const reload = async (sid = feedbackSessionId) => {
    const res = await feedbackAction<{ session: FeedbackSession }>(sid, 'hydrate', {
      command_id: crypto.randomUUID(), expected_version: 0,
    });
    const reloadedQuestions = filterQuestions(res.session.last_surface?.questions || []);
    setSession(res.session);
    syncRoundIndex(res.session);
    setQuestions(reloadedQuestions);
    setGenerationId(res.session.last_surface?.generation_id || '');
    setSurfaceText(res.session.last_surface?.text || '');
    // 恢复已答选项：同一问题可能有多条答案（多选每项一条），按题目选项顺序稳定合并。
    const savedChoices = Object.fromEntries(reloadedQuestions
      .map((question) => [
        question.question_id,
        orderSelected(question, (res.session.collection_answers || [])
          .filter((answer) => answer.question_id === question.question_id)
          .flatMap((answer) => answer.option_ids || [])),
      ] as const)
      .filter(([, ids]) => ids.length > 0));
    setChoices({ ...savedChoices, ...readDraft().choices });
    return res.session;
  };

  useEffect(() => {
    retryAction.current = async () => { setError(''); await reload().catch(err => setError(operatorMessage(err, '复诊会话读取失败'))); };
    void reload().catch((err) => setError(operatorMessage(err, '复诊会话读取失败')));
  }, [feedbackSessionId]);

  useEffect(() => {
    if (!session || autoStarted.current || busy) return;
    if (session.follow_up_stage !== 'collecting' || session.last_surface?.questions?.length) return;
    autoStarted.current = true;
    void generateInitialSurface(session);
  }, [session, busy]);

  const generateInitialSurface = async (current: FeedbackSession) => {
    retryAction.current = () => generateInitialSurface(current);
    setInitializing(true);
    setError('');
    setNotice('');
    try {
      const assembled = await feedbackAction<SurfacePayload>(current.feedback_session_id, 'assemble', {
        command_id: crypto.randomUUID(), expected_version: current.version, surface_mode: 'collecting',
      });
      applySurface(assembled);
      if (!assembled.surface.questions?.length) {
        setNotice('本次没有生成需要核对的问题，可直接补充说明并发起分析。');
      }
    } catch (err) {
      autoStarted.current = false;
      setError(operatorMessage(err, '本次核对问题生成失败'));
    } finally {
      setInitializing(false);
    }
  };

  const regenerateSurface = async () => {
    retryAction.current = regenerateSurface;
    if (!session) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const assembled = await feedbackAction<SurfacePayload>(session.feedback_session_id, 'assemble', {
        command_id: crypto.randomUUID(), expected_version: session.version, surface_mode: 'collecting',
      });
      applySurface(assembled);
      setNotice(assembled.surface.questions?.length ? '已重新生成本次核对问题。' : '本次没有生成需要核对的问题。');
    } catch (err) {
      setError(operatorMessage(err, '本次核对问题生成失败'));
    } finally {
      setBusy(false);
    }
  };

  const baseline = session?.baseline_reference as FollowUpReference | null | undefined;
  const execution = session?.execution_report as Record<string, unknown> | null | undefined;
  const cpm = baseline?.cpm_recommendations || [];
  const grouping = ROLE_ORDER
    .map((role) => ({ role, items: questions.filter((question) => question.role === role) }))
    .filter((group) => group.items.length > 0);
  const ungrouped = questions.filter((question) => !ROLE_ORDER.includes(question.role));

  const executionText = (() => {
    if (!execution) return '尚未确认';
    const kind = String(execution.medication_kind || '');
    const map: Record<string, string> = {
      main_formula: '主方汤剂', cpm: '中成药', both: '主方与中成药', other: '其他药物', none: '未使用', unknown: '不确定',
    };
    const adherence: Record<string, string> = {
      as_prescribed: '按建议执行', partial: '部分按建议', not_as_prescribed: '没有按建议', unable_to_confirm: '无法确认',
    };
    return [map[kind] || '已确认', adherence[String(execution.adherence || '')] || ''].filter(Boolean).join(' · ');
  })();

  const buildFixedFactsPayload = () =>
    useWorkbenchStore.getState().captureCurrent
      .map((fact) => ({
        fact_key: fact.key,
        status: fact.state,
        value: fact.state === 'observed' || fact.state === 'denied'
          ? (Array.isArray(fact.value) ? fact.value.join('、') : fact.value)
          : null,
      }))
      .filter((item) => item.status === 'unknown' || item.status === 'unobserved'
        || (item.value !== null && String(item.value).trim() !== ''));

  const persistAnswers = async (current: FeedbackSession) => {
    // 多选问题提交去重后的完整 option_ids；单选问题保持单元素数组。
    const answers = questions.map((q) => ({
      question_id: q.question_id,
      option_ids: orderSelected(q, choices[q.question_id] || []),
    })).filter((a) => a.option_ids.length > 0);
    if (questions.length > 0 && answers.length !== questions.length) {
      throw new Error('每个问题都需要选择明确选项；无法判断请选择“不确定”。');
    }
    const fixedFacts = buildFixedFactsPayload();
    if (questions.length === 0 && fixedFacts.length === 0) return current;
    let targetSession = current;
    let effectiveGenerationId = generationId || current.last_surface?.generation_id || '';
    if (!effectiveGenerationId && fixedFacts.length > 0 && current.follow_up_stage === 'collecting') {
      const assembled = await feedbackAction<SurfacePayload>(current.feedback_session_id, 'assemble', {
        command_id: crypto.randomUUID(), expected_version: current.version, surface_mode: 'collecting',
      });
      applySurface(assembled);
      targetSession = assembled.session;
      effectiveGenerationId = assembled.surface.generation_id || targetSession.last_surface?.generation_id || '';
    }
    if (!effectiveGenerationId) {
      throw new Error('本次核对问题尚未准备就绪，请重新生成后再试。');
    }
    const saved = await feedbackAction<{ session: FeedbackSession }>(targetSession.feedback_session_id, 'answers', {
      command_id: crypto.randomUUID(), expected_version: targetSession.version,
      generation_id: effectiveGenerationId, answers,
      ...(fixedFacts.length > 0 ? { fixed_facts: fixedFacts } : {}),
    });
    setSession(saved.session);
    return saved.session;
  };

  const saveAnswers = async () => {
    if (!session) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await persistAnswers(session);
      await reload();
      setNotice('已记录本次核对答案。');
    } catch (err) {
      setError(operatorMessage(err, '本次核对答案保存失败'));
    } finally {
      setBusy(false);
    }
  };

  const ensureComplaintMessage = async (current: FeedbackSession) => {
    const concreteCapture = useWorkbenchStore.getState().captureCurrent.filter(
      (fact) => fact.state === 'observed' || fact.state === 'denied',
    );
    const fixedByKey = Object.fromEntries(concreteCapture.map((f) => [
      f.key,
      Array.isArray(f.value) ? f.value : f.value ? [String(f.value)] : [],
    ]));
    const fixedSummary = FOUR_DIAGNOSIS_GROUPS
      .flatMap((g) => g.fields.map((f) => fixedByKey[f.key]?.length ? `${f.label}：${fixedByKey[f.key].join('、')}` : ''))
      .filter(Boolean)
      .join('；');
    const summary = buildVisitSummary(questions, choices, [notes.trim(), fixedSummary].filter(Boolean).join('；'));
    const previous = firstComplaint(current);
    const hasOnlyTriStateFixed = !summary && !previous && useWorkbenchStore.getState().captureCurrent.length > 0;
    const text = [previous, summary || (hasOnlyTriStateFixed ? '已核对本次四诊情况' : '')].filter(Boolean).join('；').slice(0, 12000);
    if (previous && !summary) return current;
    if (!text) throw new Error('本次复诊摘要为空，无法发起分析。');
    const saved = await feedbackAction<{ session: FeedbackSession }>(current.feedback_session_id, 'messages', {
      command_id: crypto.randomUUID(), expected_version: current.version,
      message_id: crypto.randomUUID(), text, generate_surface: false,
    });
    setSession(saved.session);
    return saved.session;
  };

  const startAnalysis = async () => {
    if (!session || inFlight.current) return;
    retryAction.current = startAnalysis;
    inFlight.current = true;
    setBusy(true); setError(''); setNotice('');
    useWorkbenchStore.getState().setError(null);
    const navScope = captureAsyncScope();
    // SPEC §3.1 / E12：点击发起即进入三席运行态，不等 freeze/messages/command 返回。
    // 后续任一步失败都必须回退 idle 并给可读错误，不能永久假装运行。
    useWorkbenchStore.getState().startRun();
    const sid = session.feedback_session_id;
    const freezePendingKey = `tcm-followup-freeze-pending.${sid}`;
    const frozenReceiptKey = `tcm-followup-frozen.${sid}`;
    const promotePendingKey = `tcm-followup-promote-pending.${sid}`;
    const readJson = <T,>(key: string): T | null => {
      try { const raw = sessionStorage.getItem(key); return raw ? JSON.parse(raw) as T : null; } catch { return null; }
    };
    type FrozenReceiptCache = {
      frozenRef: { input_snapshot_id: string; confirmation_receipt_id: string; fact_envelope_hash: string };
      workflowId: string;
      episodeId: string;
      version: number;
      complaintText: string;
    };
    try {
      if (timeDirty) throw new Error('请先确认并保存填写的时间经过，再发起分析。');
      let current = session;
      let promoteBody = readJson<Record<string, unknown>>(promotePendingKey);
      let frozenReceipt = readJson<FrozenReceiptCache>(frozenReceiptKey);

      if (!promoteBody) {
        if (!frozenReceipt) {
          let pendingFreeze = readJson<Record<string, unknown>>(freezePendingKey);
          if (!pendingFreeze) {
            if (current.follow_up_stage === 'collecting') {
              if (questions.length > 0 || buildFixedFactsPayload().length > 0) {
                current = await persistAnswers(current);
                current = (await reload()) as FeedbackSession;
              }
              current = await ensureComplaintMessage(current);
              current = (await reload()) as FeedbackSession;
              const assembled = await feedbackAction<FinalReviewPayload>(
                current.feedback_session_id, 'assemble', {
                  command_id: crypto.randomUUID(), expected_version: current.version, surface_mode: 'final_review',
                });
              if (!assembled.final_review.ready_for_freeze) {
                throw new Error(assembled.final_review.blockers.map((b) => b.message).join('；') || '本次核对仍有未完成项。');
              }
              current = (await reload()) as FeedbackSession;
            }
            const finalReviewBinding = (current.final_review as { chief_complaint_binding?: { message_id?: string; source_snippet?: string; confirmed?: boolean } } | null | undefined)?.chief_complaint_binding;
            const timeSources = new Set(current.time_events?.map(event => event.source_message_id));
            const firstOperator = current.messages.find((m) => m.role === 'operator' && !timeSources.has(m.message_id));
            const complaintBinding = finalReviewBinding?.message_id && finalReviewBinding?.source_snippet
              ? { message_id: finalReviewBinding.message_id, source_snippet: finalReviewBinding.source_snippet, confirmed: true }
              : firstOperator
                ? { message_id: firstOperator.message_id, source_snippet: firstOperator.text, confirmed: true }
                : null;
            const latestOperator = [...current.messages].reverse().find((m) => m.role === 'operator');
            const complaintText = complaintBinding?.source_snippet || latestOperator?.text || firstComplaint(current) || '';
            if (!complaintText) throw new Error('本次复诊缺少本次核对摘要，无法发起分析。');
            pendingFreeze = {
              command_id: crypto.randomUUID(), expected_version: current.version,
              summary_version: current.summary_version, selected_candidates: [],
              reference_hash: (current.baseline_confirmation as Record<string, unknown> | null)?.reference_hash,
              source_revision: current.source_revision ?? null, collection_version: current.collection_version, final_review_version: current.final_review_version,
              scope_choice: 'continue',
              ...(useWorkbenchStore.getState().temporalOverride ? { temporal_override: useWorkbenchStore.getState().temporalOverride } : {}),
              chief_complaint_binding: complaintBinding,
              execution_report_confirmed: true, execution_report_version: current.execution_report_version,
            };
            sessionStorage.setItem(freezePendingKey, JSON.stringify(pendingFreeze));
          }
          let frozen: { version: number; frozen_input?: { input_snapshot_id: string; workflow_id: string; episode_id: string; receipt: { receipt_id: string }; fact_envelope_hash: string; input?: { chief_complaint?: string } } };
          try {
            frozen = await feedbackAction<typeof frozen>(current.feedback_session_id, 'freeze', pendingFreeze);
          } catch (err) {
            if (err instanceof SampleApiError && (err.status === 400 || err.status === 422 || (err.status === 409 && err.code === 'version_conflict'))) {
              sessionStorage.removeItem(freezePendingKey);
            }
            throw err;
          }
          const frozenInput = frozen.frozen_input;
          if (!frozenInput) throw new Error('本次复诊要素尚未形成可核验冻结回执。');
          const frozenRef = {
            input_snapshot_id: frozenInput.input_snapshot_id,
            confirmation_receipt_id: frozenInput.receipt?.receipt_id,
            fact_envelope_hash: frozenInput.fact_envelope_hash,
          };
          // 残缺冻结引用不允许发起：缺任一字段时服务端只能拒绝，提前给出可读错误。
          const incompleteRef = Object.entries(frozenRef)
            .filter(([, value]) => typeof value !== 'string' || !value.trim())
            .map(([key]) => key);
          if (incompleteRef.length) {
            sessionStorage.removeItem(freezePendingKey);
            throw new Error('本次复诊冻结回执不完整，未发起分析；请重新生成核对问题后再试。');
          }
          const operatorMessage = [...current.messages].reverse().find((m) => m.role === 'operator');
          const complaintText = frozenInput.input?.chief_complaint || operatorMessage?.text || firstComplaint(current) || '';
          frozenReceipt = {
            frozenRef,
            workflowId: frozenInput.workflow_id,
            episodeId: frozenInput.episode_id,
            version: frozen.version,
            complaintText,
          };
          sessionStorage.setItem(frozenReceiptKey, JSON.stringify(frozenReceipt));
          sessionStorage.removeItem(freezePendingKey);
        }
        promoteBody = {
          command_id: crypto.randomUUID(), workflow_id: frozenReceipt.workflowId, profile_id: profileId,
          episode_id: frozenReceipt.episodeId, channel: 'workbench',
          encounter_type: 'follow_up', expected_state: 'DRAFT', expected_version: frozenReceipt.version,
          chief_complaint: frozenReceipt.complaintText, facts: {}, context_hint: 'reality', frozen_input_ref: frozenReceipt.frozenRef,
        };
        sessionStorage.setItem(promotePendingKey, JSON.stringify(promoteBody));
      }
      let res: {
        result: string; workflow_id?: string; invocation_id?: string; message?: string;
        current_state?: string; current_version?: number;
        data?: (FinalPack & { workflow_id?: string }) | null;
      };
      const commandId = String(promoteBody.command_id);
      const targetWorkflow = String(promoteBody.workflow_id);
      const targetEpisode = String(promoteBody.episode_id);
      useWorkbenchStore.getState().watchAnalysisRun({ profile_id: profileId, episode_id: targetEpisode, workflow_id: targetWorkflow }, commandId, {
        encounterContext: { kind: 'follow_up', profileId, sourceEpisodeId: targetEpisode, sourceWorkflowId,
          feedbackSessionId: current.feedback_session_id, stage: 'analyze', workflowId: targetWorkflow },
        workflowId: targetWorkflow, profileId, episodeId: targetEpisode, chiefComplaint: String(promoteBody.chief_complaint || ''),
        step: 4, recordSelection: null, backendDraft: null, generationId: null,
      });
      try {
        res = await sampleRequest<typeof res>('/workbench/command', promoteBody, 'POST', true);
      } catch (err) {
        if (useWorkbenchStore.getState().finishRunRequest(commandId, undefined, true)) {
          if (!isCurrentNavScope(navScope)) return;
          useWorkbenchStore.getState().setPhase('idle');
          useWorkbenchStore.getState().setError(operatorMessage(err, '复诊分析暂时未能开始，请重新尝试。'));
        setError(operatorMessage(err, '复诊分析未受理'));
          return;
        }
        throw err;
      }
      if (useWorkbenchStore.getState().finishRunRequest(commandId, res.data?.analysis_run)) {
        sessionStorage.removeItem(promotePendingKey);
        sessionStorage.removeItem(frozenReceiptKey);
        return;
      }
      if (!['accepted', 'idempotent_replay'].includes(res.result)) {
        if (isCurrentNavScope(navScope)) useWorkbenchStore.getState().setPhase('idle');
        throw new Error(res.message || '分析未受理，本次要素已保留。');
      }
      sessionStorage.removeItem(promotePendingKey);
      sessionStorage.removeItem(frozenReceiptKey);
      if (!isCurrentNavScope(navScope)) return;
      const newWorkflowId = res.workflow_id || res.data?.workflow_id || String(promoteBody.workflow_id || '');
      const targetEpisodeId = String(promoteBody.episode_id || sourceEpisodeId);
      const complaintText = String(promoteBody.chief_complaint || '');
      useWorkbenchStore.setState({
        encounterContext: { kind: 'follow_up', profileId,
          sourceEpisodeId: targetEpisodeId, sourceWorkflowId,
          feedbackSessionId: current.feedback_session_id, stage: 'analyze', workflowId: newWorkflowId },
        workflowId: newWorkflowId, profileId, episodeId: targetEpisodeId,
        chiefComplaint: complaintText, step: 4, recordSelection: null,
        backendDraft: null, generationId: null,
        ...(res.invocation_id ? { invocationId: res.invocation_id } : {}),
      });
      if (typeof res.current_state === 'string' && typeof res.current_version === 'number') {
        useWorkbenchStore.getState().setConfirmMeta(res.current_state, res.current_version);
      }
      if (res.data && (res.result === 'idempotent_replay' || (res.data as Partial<FinalPack>).awaiting_state)) {
        useWorkbenchStore.getState().applyFinal(res.data);
      }
      setNotice('分析已受理，正在进入本次复诊推演。');
    } catch (err) {
      // 任何本地门禁或网络失败都解除运行态；保留答案与输入，允许重试。
      if (isCurrentNavScope(navScope)) {
        useWorkbenchStore.getState().setPhase('idle');
        useWorkbenchStore.getState().setError(operatorMessage(err, '复诊分析暂时未能开始，请重新尝试。'));
        setError(operatorMessage(err, '复诊分析未受理'));
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const renderQuestion = (q: FollowUpQuestion) => {
    const selectedIds = choices[q.question_id] || [];
    const multi = isMultiSelect(q);
    const selectedSafety = q.role === 'safety'
      ? selectedIds.map((id) => optionLabel(q, id)).filter((label) => label && !isNegatedSafetyLabel(label))
      : [];
    return (
    <div key={q.question_id}  className="followup-surface-scope">
      <div  className="followup-row-capture">
        {!ROLE_ORDER.includes(q.role) && (
          <span  className="followup-note-outline">
            {ROLE_LABEL[q.role] || '核对'}
          </span>
        )}
        <span  className="followup-note-intro">{q.text}</span>
        {multi && (
          <span data-testid={`followup-multi-badge-${q.question_id}`}
             className="followup-note-banner">
            可多选
          </span>
        )}
      </div>
      <div  className="followup-note-review">{q.reason}</div>
      <div  className="followup-row-reason">
        {q.options.map((option) => {
          const selected = selectedIds.includes(option.option_id);
          return (
            <UiCapsule key={option.option_id} type="button" className={isExclusiveOption(option) ? "is-neutral" : undefined}
              aria-pressed={selected}
              onClick={() => setChoices((prev) => ({
                ...prev,
                [q.question_id]: toggleOption(q, prev[q.question_id] || [], option),
              }))}
              selected={selected}>
              {option.label}
            </UiCapsule>
          );
        })}
      </div>
      {q.role === 'safety' && selectedSafety.length > 0 && (
        <div data-testid="safety-selection-warning" role="status"
           className="followup-note-fact">
          该项可能在发起时触发安全硬拦截；系统会先完成前门急症核对，命中时不出具方剂。
        </div>
      )}
    </div>
    );
  };

  const answeredCount = questions.filter((q) => (choices[q.question_id] || []).length > 0).length;
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  return (
    <PageFrame
      testId="followup-consult-page"
      eyebrow="复诊"
      title={analysisStarted ? '本次核对与推演' : '本次采集'}
      description={analysisStarted
        ? '本次核对已提交；复诊推演不会退出本页，结果生成后仍在此处呈现。'
        : '系统已按前次记录生成本次核对问题；逐项选择，无法判断可选“不确定”。'}
      status={
        <span className={`badge ${storePhase === 'hard_stop' ? 'badge-danger' : analysisStarted ? 'badge-accent' : 'badge-muted'}`}>
          {storePhase === 'running' ? '正在生成本次建议' : storePhase === 'hard_stop' ? '需要先处理安全提醒' : analysisStarted ? '正在核对本次建议' : '请逐项核对本次情况'}
        </span>
      }
      busy={busy || initializing}
      actions={analysisStarted ? (
        <div className="page-actions-row">
          <span className="page-actions-hint">
            {storePhase === 'running'
              ? '正在分析，可查看右栏进度；请勿重复发起。'
              : storePhase === 'hard_stop'
                ? '系统未生成参考方剂，请先处理右栏安全提醒。'
                : '完整建议与确认保存入口在右栏，本页保留本次核对记录。'}
          </span>
        </div>
      ) : (
        <div className="page-actions-row">
          {questions.length > 0 && (
            <>
              <span className={`page-actions-count${allAnswered ? '' : ' is-incomplete'}`}>已答 {answeredCount}/{questions.length}</span>
              <button className="btn" disabled={busy || answeredCount === 0} onClick={() => void saveAnswers()}>保存本次核对</button>
            </>
          )}
          <button className="btn btn-primary btn-page-primary" data-testid="followup-start-analysis"
            disabled={busy || initializing || (questions.length > 0 && !allAnswered)}
            onClick={() => void startAnalysis()}>
            {busy ? '受理中…' : '确认本次情况，发起复诊分析'} <ChevronRight size={15} />
          </button>
        </div>
      )}
    >
      {error && (
        <div className="page-error-summary" role="alert" data-testid="followup-consult-error">
          <div className="page-error-title">本次操作暂时没有完成</div>
          <div>{error}</div>
          <button type="button" className="btn" disabled={busy || initializing} onClick={() => void retryAction.current()}>重新尝试</button>
          <div className="page-error-next">输入是否保留：当前选择、答案与补充说明仍保留在本次复诊现场。</div>
          <div className="page-error-next">下一步：请重试，或返回上一步核对后再继续。</div>
          <div className="page-error-next">
            是否可能已完成：{/保存|提交|超时|网络|回执|未知|冲突/.test(error)
              ? '可能已提交但未收到可核验回执，重试前先确认上一次结果。'
              : '未收到成功回执，可按提示重试。'}
          </div>
        </div>
      )}
      {error?.includes('性别与年龄') && <button type="button" className="btn" onClick={() => {
        useWorkbenchStore.getState().openLeftSection('profile');
        requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="patient-popover-trigger"]')?.focus());
      }}>前往健康档案中心补充资料</button>}
      {notice && !(notice === '分析已受理，正在进入本次复诊推演。' && storePhase !== 'running') && <div className="page-notice" role="status">{notice}</div>}

      <section className="section-card compact" aria-labelledby="followup-baseline-title">
        <div className="section-card-head">
          <div className="section-card-title" id="followup-baseline-title">上次建议与实际执行</div>
        </div>
        <div className="section-card-body section-grid">
          <div><span className="field-key">上次方剂：</span>{baseline?.prescription_name || '未形成结构化记录'}</div>
          {cpm.length > 0 && <div><span className="field-key">中成药：</span>{cpm.map((item) => item.name).filter(Boolean).join('、')}</div>}
          <div><span className="field-key">实际执行：</span>{executionText}</div>
          {execution && typeof execution.actual_description === 'string' && (
            <div className="section-muted">{execution.actual_description}</div>
          )}
          {execution && typeof execution.coherence_warning === 'string' && execution.coherence_warning.trim() && (
            <div data-testid="prior-execution-coherence-warning" className="field-warning">
              {execution.coherence_warning}
            </div>
          )}
        </div>
      </section>

      {!analysisStarted && storePhase !== 'closed' && <button type="button" className="btn btn-ghost" onClick={() => useWorkbenchStore.getState().setStep(3)}>返回调整实际执行</button>}
      {analysisStarted ? (
        <section
          data-testid="followup-analysis-status"
          className="section-card"
        >
          <div className="followup-status-title">
            {storePhase === 'running' ? <Loader2 size={17} className="spin" /> : <ChevronRight size={17} />}
            {storePhase === 'running'
              ? '本次复诊推演进行中'
              : storePhase === 'hard_stop'
                ? '本次复诊触发安全硬拦截'
                : storePhase === 'closed'
                  ? '本次复诊已结案归档'
                  : storePhase === 'awaiting'
                    ? '本次复诊建议已生成'
                    : '本次复诊已受理'}
          </div>
          {storePhase === 'running' && (
            <div className="section-muted">
              分析席、推理辨证席与审核质控席的实时阶段和状态见右栏；完成后结果仍在本页呈现，不会跳回第三步。
            </div>
          )}
          {storePhase === 'awaiting' && inference && (
            <div className="section-grid">
              <div><span className="field-key">本次辨证：</span>{inference.syndrome || '未返回证型'}</div>
              <div><span className="field-key">AI 方剂建议：</span>{hasCurrentFormula(inference) ? inference.prescription_name || '—' : noCurrentFormulaMessage}</div>
              {hasCurrentFormula(inference) && <div><span className="field-key">建议剂数：</span>{suggestedDoseLabel(inference)}</div>}
              <div className="section-muted">完整药味、审核结论与确认归档入口在右栏。</div>
            </div>
          )}
          {storePhase === 'awaiting' && !inference && (
            <div className="section-muted">建议已生成，请在右栏审阅或确认归档。</div>
          )}
          {storePhase === 'hard_stop' && (
            <div className="field-warning">系统未出具方剂，请按右栏安全警示处置后再行复诊。</div>
          )}
        </section>
      ) : (
        <>
          {initializing && (
            <section className="section-card page-loading is-ai-thinking">
              <Loader2 size={16} className="spin" /> 正在根据前次记录与执行情况，生成本次核对问题…
            </section>
          )}

          {surfaceText && !initializing && (
            <div className="followup-surface-text">{surfaceText}</div>
          )}

          <section className="section-card" aria-label="本次情况固定采集">
            <strong>本次情况</strong>
            <FixedFourDiagnosis />
          </section>
          {grouping.map((group) => (
            <section key={group.role} className="followup-question-group" aria-labelledby={`followup-group-${group.role}`}>
              <div className="t-label" id={`followup-group-${group.role}`}>{ROLE_LABEL[group.role]}</div>
              {group.items.map(renderQuestion)}
            </section>
          ))}
          {ungrouped.map(renderQuestion)}

          {!initializing && questions.length === 0 && (
            <section className="section-card empty-questions">
              <div className="section-muted">
                当前没有可用的核对问题。可重新生成，或直接补充说明后发起分析。
              </div>
              <button className="btn btn-sm" disabled={busy} onClick={() => void regenerateSurface()}>
                <RefreshCw size={14} /> 重新生成
              </button>
            </section>
          )}

          {questions.length > 0 && (
            <div className="followup-regenerate-row">
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void regenerateSurface()}>
                <RefreshCw size={14} /> 重新生成核对问题
              </button>
            </div>
          )}

          {session && <FollowUpTimeEvents key={feedbackSessionId} session={session} disabled={busy || initializing} onSaved={setSession} onDirty={setTimeDirty} onBusy={setBusy} />}

          <section className="section-card compact" aria-labelledby="followup-notes-title">
            <div className="section-card-head">
              <div className="section-card-title" id="followup-notes-title">补充说明（可选）</div>
            </div>
            <div className="section-card-subsection">
              <div className="field-help">仅补充选项无法表达的内容，例如服药后第几天开始变化、夜间是否加重。</div>
              <UiTextarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} rows={3}
                placeholder="可以留空" />
            </div>
          </section>
        </>
      )}
    </PageFrame>
  );
}
