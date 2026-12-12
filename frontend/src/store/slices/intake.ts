import type { AnalysisInvalidationRequest, PreflightRequest, SupplementQuestion } from '../../api/intake';
import { postAnalysisInvalidation, postPreflight, postSupplement } from '../../api/intake';
import { operatorMessage } from '../../lib/operatorMessage';
import { APPETITE, BODY, BREATH, CHILLS, DYNAMIC_SUPPLEMENT_SLOTS, ENERGY, LIMBS, MALE_VITALITY, MENSES, PULSE_KEY, SLEEP, STOOL, SWEAT, THIRST, TONGUE_FIELDS, URINE, VOICE, fieldFor, statusForValue } from '../../features/workbench/factCatalog';
import type { SupplementRound, WorkbenchSnapshotSource, WorkbenchState } from '../types';
import { defaultProfileInput } from '../projections/snapshots';
import { closeSupplement, isPlaceholderProfileIdentity, newUuid, supplementFactVersion, upsertCaptureFact } from '../projections/intake';
import type { StateCreator } from 'zustand';
import { captureAsyncScope, isCurrentScope } from '../runtime/asyncScope';

function isCurrentSupplement(s: WorkbenchState, round: SupplementRound): boolean {
  return s.supplementRound === round && s.intakeRef === round.intakeRef && s.step === 2
    && s.frozenRevision === null && s.phase !== 'running' && !s.profileDeletionPending && isCurrentScope(round.scope, { ignoreInputRevision: true });
}
function validSupplementQuestion(s: WorkbenchState, round: SupplementRound, question: SupplementQuestion): boolean {
  const target = question.target_key;
  if (!isCurrentSupplement(s, round) || s.supplementExcluded.has(target) || s.confirmedFacts[target]
      || s.captureCurrent.some((fact) => fact.key === target)) return false;
  return question.depends_on_keys.every((key) => {
    const fact = s.captureCurrent.find((item) => item.key === key);
    return fact !== undefined && round.factVersions.get(key) === supplementFactVersion(fact);
  });
}
function updateSupplementAfterInput(s: WorkbenchState, patch: Partial<WorkbenchState>): Partial<WorkbenchState> {
  const round = s.supplementRound;
  if (!round || s.supplementState !== 'success') return patch;
  const next = { ...s, ...patch };
  const questions = s.supplementQuestions.filter((question) => validSupplementQuestion(next, round, question));
  return questions.length === s.supplementQuestions.length ? patch : {
    ...patch, supplementQuestions: questions, supplementState: questions.length ? 'success' : 'empty',
  };
}


function normalizePreflightProfileId(profileId: string | null | undefined, workflowId: string): string | null {
  return profileId && !isPlaceholderProfileIdentity(profileId, workflowId) ? profileId : null;
}

export function buildPreflightPayload(
  s: Pick<WorkbenchState, 'workflowId' | 'profileId' | 'safetyScreen' | 'quickSensations' | 'temporalOverride' | 'timeProcess' | 'chiefComplaint' | 'anchor' | 'profileInput'>,
  profileIdOverride?: string | null,
): PreflightRequest {
  const rawProfileId = profileIdOverride !== undefined ? profileIdOverride : s.profileId;
  const profileId = normalizePreflightProfileId(rawProfileId, s.workflowId);
  return {
    request_id: newUuid(),
    encounter_id: s.workflowId,
    profile_id: profileId,
    intake: {
      safety_screen: s.safetyScreen,
      ...(s.quickSensations ? { quick_sensations: s.quickSensations } : {}),
      ...(s.temporalOverride ? { temporal_override: s.temporalOverride } : {}),
      ...(s.timeProcess ? { time_process: s.timeProcess } : {}),
      chief_complaint: s.chiefComplaint,
      menu_ids: s.anchor ? (s.anchor.groupId && s.anchor.groupId !== s.anchor.diseaseId ? [s.anchor.groupId, s.anchor.diseaseId] : [s.anchor.diseaseId]) : [],
      profile_context: {
        gender: s.profileInput.gender,
        age: s.profileInput.age,
        chronic_diseases: s.profileInput.chronicDiseases,
        allergies: s.profileInput.allergies,
        surgery_history: s.profileInput.surgeryHistory,
        surgery_detail: s.profileInput.surgeryDetail ?? '',
        menstrual_status: ['yes', 'no', 'unknown'].includes(s.profileInput.menstrualStatus ?? '') ? s.profileInput.menstrualStatus : null,
        ...(s.profileInput.pregnancyStatus ? { pregnancy_status: s.profileInput.pregnancyStatus } : {}),
        ...(s.profileInput.lactationStatus ? { lactation_status: s.profileInput.lactationStatus } : {}),
      },
    },
  };
}

export const createIntakeSlice = ((set, get) => ({
  step: 1,
  viewStep: null,
  maxReachedStep: 1,
  profileInput: { ...defaultProfileInput },
  quickSensations: null,
  temporalOverride: null,
  setQuickSensations: (value) => { if (get().viewStep !== null || get().viewRoundIndex !== null) return; set({ quickSensations: value }); get().markStale(); },
  setTemporalOverride: (value) => { if (get().viewStep !== null || get().viewRoundIndex !== null || get().phase === 'closed') return; set({ temporalOverride: value }); get().markStale(); },
  safetyScreen: {},
  timeProcess: null,
  setSafetyScreen: (value) => { if (get().viewStep !== null) return; set({ safetyScreen: value }); get().markStale(); },
  setTimeProcess: (value) => { if (get().viewStep !== null) return; set({ timeProcess: value }); get().markStale(); },
  anchor: null,
  chiefComplaint: '',

  candidateFacts: [],
  confirmedFacts: {},
  captureCurrent: [],
  captureHistory: [],
  intakeRef: null,
  supplementDeadlineMs: 32000,
  supplementState: 'idle',
  supplementQuestions: [],
  supplementError: null,
  supplementRound: null,
  supplementExcluded: new Set<string>(),

  // 输入版本与正式分析冻结
  inputRevision: 1,
  frozenRevision: null,

  // 工作面与装配状态（第二轮修复 SPEC §6）
  workSurfaceStatus: 'fresh',
  generationId: null,
  assemblyToken: null,
  assemblyRequestHash: null,
  assemblyInputRevision: null,
  assemblyState: 'idle',
  assemblyError: null,
  anchorRelation: null,
  currentClinicalContext: null,
  assemblyPath: null,
  assemblyArchetypes: [],
  assemblyQuestions: [],

  factCandidates: [],
  setStep: (step) => {
    const s = get();
    if (s.viewStep !== null || (s.encounterContext.kind === 'first_visit' && s.phase === 'running' && s.frozenRevision !== null)) return;
    const prev = s.step;
    const patch: Partial<WorkbenchSnapshotSource> = { step, maxReachedStep: Math.max(s.maxReachedStep, step) };
    if (prev === 2 && step !== 2) Object.assign(patch, closeSupplement(s), step === 1 ? { intakeRef: null } : {});
    if (step === 2 && prev !== 2 && s.phase !== 'running') patch.frozenRevision = null;
    set(patch);

  },
  viewStage: (step) => {
    if (!Number.isInteger(step) || step < 1 || step > get().maxReachedStep) return false;
    set({ viewStep: step });
    return true;
  },
  leaveStageView: () => set({ viewStep: null }),
  setProfileInput: (patch) => {
    if (get().viewStep !== null) return;
    set((s) => {
      const profileInput = { ...s.profileInput, ...patch };
      if (profileInput.gender === s.profileInput.gender) return { profileInput };
      const excluded = [
        ...(profileInput.gender !== 'female' ? [MENSES.key, MENSES.child!.field.key] : []),
        ...(profileInput.gender !== 'male' ? [MALE_VITALITY.key] : []),
      ];
      const confirmedFacts = { ...s.confirmedFacts };
      excluded.forEach(key => delete confirmedFacts[key]);
      return { profileInput, confirmedFacts, captureCurrent: s.captureCurrent.filter(fact => !excluded.includes(fact.key)) };
    });
    get().markStale();
  },
  /**
   * 锚点写入守卫（第二轮修复 SPEC §2.2 双层守卫之 Store 层）。
   *
   * Step > 1 一律拒绝写入并返回 false：UI 层的拦截只是提示，
   * 真正防止「工作面版本与病症语境错位」的是这里拒绝状态变更。
   * Step 1 内写入成功则同步把工作面标记为 stale。
   */
  setAnchor: (anchor) => {
    if (get().viewStep !== null) return false;
    if (get().step > 1) return false;
    set({ anchor });
    get().markStale();
    return true;
  },
  setChiefComplaint: (text) => {
    if (get().viewStep !== null) return;
    set({ chiefComplaint: text });
    get().markStale();
  },
  // ---------------- 装配状态机（SPEC §4.10 / §6） ----------------

  /**
   * 进入装配：返回本次装配令牌。
   * 令牌用于丢弃迟到响应——generationId 与当前不一致的响应必须整体丢弃，
   * 不得部分合并、不得覆盖新页面（SPEC §4.10）。
   */
  beginAssembly: (requestHash?: string, inputRevision?: number) => {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    set({
      assemblyState: 'assembling',
      assemblyError: null,
      assemblyToken: token,
      assemblyRequestHash: requestHash ?? null,
      assemblyInputRevision: inputRevision ?? null,
      // 装配期间不得展示旧卡或假卡：旧工作面即刻失效
      currentClinicalContext: null,
      anchorRelation: null,
      assemblyArchetypes: [],
      assemblyQuestions: [],
      candidateFacts: [],
      workSurfaceStatus: 'stale',
    });
    return token;
  },

  applyAssembly: (token, { generationId, path, assembly, requestHash, workflowId, inputRevision }) => {
    // 迟到响应四元守卫：令牌、流程身份、输入版本、请求载荷指纹必须同时匹配。
    const s = get();
    if (s.assemblyToken !== token) return false;
    if (workflowId && s.workflowId !== workflowId) return false;
    if (inputRevision !== undefined && s.inputRevision !== inputRevision) return false;
    if (s.assemblyRequestHash !== null && requestHash && s.assemblyRequestHash !== requestHash) return false;
    set({
      assemblyState: 'ready',
      assemblyError: null,
      generationId,
      assemblyPath: path,
      workSurfaceStatus: 'fresh',
      anchorRelation: assembly.anchorRelation,
      currentClinicalContext: assembly.currentClinicalContext,
      assemblyArchetypes: assembly.archetypes,
      assemblyQuestions: assembly.questions,
      candidateFacts: assembly.candidateFacts.map((cf, idx) => ({
        candidateId: `${generationId}_${idx}_${cf.factKey}`,
        factKey: cf.factKey,
        factVal: cf.factVal,
        status: 'candidate' as const,
        source: path === 'B_LLM_JIT' ? ('agent_normalized' as const) : ('rule_candidate' as const),
        candidateClass: cf.candidateClass,
        evidenceSnippet: cf.evidenceSnippet,
      })),
    });
    return true;
  },

  failAssembly: (token, err, state = 'failed') => {
    if (get().assemblyToken !== token) return false; // 迟到响应整体丢弃
    set({
      assemblyState: state,
      assemblyError: err,
      // 失败即清空工作面：绝不显示旧卡或假卡（SPEC §4.10）
      currentClinicalContext: null,
      anchorRelation: null,
      assemblyArchetypes: [],
      assemblyQuestions: [],
      candidateFacts: [],
      workSurfaceStatus: 'stale',
    });
    return true;
  },

  /** 输入变更 → 工作面失效：清候选、作废 generationId（SPEC §2.2）；revision 自增放行新一轮补问 */
  markStale: () =>
    set((s) => ({
      workSurfaceStatus: 'stale',
      generationId: null,
      assemblyToken: null,
      assemblyRequestHash: null,
      assemblyInputRevision: null,
      candidateFacts: [],
      assemblyState: 'idle',
      assemblyError: null,
      currentClinicalContext: null,
      anchorRelation: null,
      assemblyArchetypes: [],
      assemblyQuestions: [],
      intakeRef: null,
      supplementState: 'idle',
      supplementQuestions: [],
      supplementError: null,
      supplementRound: null,
      supplementExcluded: new Set<string>(),
      inputRevision: s.inputRevision + 1,
    })),

  setCandidateFacts: (facts) => set({ candidateFacts: facts }),

  confirmCandidateFact: (candidateId, customVal) =>
    set((s) => {
      if (s.viewStep !== null) return s;
      const target = s.candidateFacts.find((c) => c.candidateId === candidateId);
      if (!target) return s;
      const updatedCandidates = s.candidateFacts.map((c) =>
        c.candidateId === candidateId ? { ...c, status: 'confirmed' as const } : c
      );
      const val = customVal ?? target.factVal;
      const status = statusForValue(target.factKey, val);
      const field = fieldFor(target.factKey);
      return updateSupplementAfterInput(s, {
        candidateFacts: updatedCandidates,
        confirmedFacts: {
          ...s.confirmedFacts,
          [target.factKey]: { factKey: target.factKey, factVal: val, status, source: 'operator_confirmed', declared: true },
        },
        captureCurrent: upsertCaptureFact(
          s.captureCurrent, target.factKey, status, field?.kind === 'multi_enum' && field.options?.includes(val) ? [val] : val,
          field?.kind === 'text' ? 'text' : field?.kind === 'multi_enum' && field.options?.includes(val) ? 'multi_enum' : 'enum',
          'confirmed_candidate',
        ),
        inputRevision: s.inputRevision + 1,
      });
    }),

  discardCandidateFact: (candidateId) =>
    set((s) => ({
      candidateFacts: s.candidateFacts.map((c) =>
        c.candidateId === candidateId ? { ...c, status: 'discarded' as const } : c
      ),
    })),

  setUnknownFact: (factKey) =>
    set((s) => {
      if (s.viewStep !== null) return s;
      const confirmedFacts = { ...s.confirmedFacts,
        [factKey]: { factKey, factVal: '不确定', status: 'unknown' as const, source: 'unknown_declared' as const, declared: true },
      };
      const childKey = fieldFor(factKey)?.child?.field.key;
      if (childKey) delete confirmedFacts[childKey];
      return updateSupplementAfterInput(s, {
        inputRevision: s.inputRevision + 1, confirmedFacts,
        captureCurrent: upsertCaptureFact(s.captureCurrent.filter(fact => fact.key !== childKey), factKey, 'unknown', null, 'none'),
      });
    }),

  setConfirmedFact: (factKey, factVal, source = 'operator_input') =>
    set((s) => {
      if (s.viewStep !== null) return s;
      if (factVal === '未查') {
        return updateSupplementAfterInput(s, {
          inputRevision: s.inputRevision + 1,
          confirmedFacts: {
            ...s.confirmedFacts,
            [factKey]: { factKey, factVal, status: 'unobserved', source: 'unknown_declared', declared: true },
          },
          captureCurrent: upsertCaptureFact(s.captureCurrent, factKey, 'unobserved', null, 'none'),
        });
      }
      const status = statusForValue(factKey, factVal);
      const field = fieldFor(factKey);
      return updateSupplementAfterInput(s, {
        inputRevision: s.inputRevision + 1,
        confirmedFacts: {
          ...s.confirmedFacts,
          [factKey]: { factKey, factVal, status, source, declared: true },
        },
        captureCurrent: upsertCaptureFact(
          s.captureCurrent, factKey, status, field?.kind === 'multi_enum' && field.options?.includes(factVal) ? [factVal] : factVal,
          field?.kind === 'text' ? 'text' : field?.kind === 'multi_enum' && field.options?.includes(factVal) ? 'multi_enum' : 'enum',
        ),
      });
    }),

  setMultiFact: (factKey, values) => {
    if (!values.length) { get().removeConfirmedFact(factKey); return; }
    set((s) => {
      if (s.viewStep !== null) return s;
      const status = values.length === 1 ? statusForValue(factKey, values[0]) : 'observed';
      const confirmedFacts = { ...s.confirmedFacts, [factKey]: { factKey, factVal: values.join('、'), status, source: 'operator_input' as const, declared: true } };
      let captureCurrent = upsertCaptureFact(s.captureCurrent, factKey, status, values, 'multi_enum');
      const child = fieldFor(factKey)?.child;
      if (child && !values.includes(child.trigger)) {
        delete confirmedFacts[child.field.key];
        captureCurrent = captureCurrent.filter(fact => fact.key !== child.field.key);
      }
      return updateSupplementAfterInput(s, { inputRevision: s.inputRevision + 1, confirmedFacts, captureCurrent });
    });
  },

  removeConfirmedFact: (factKey) =>
    set((s) => {
      if (s.viewStep !== null) return s;
      const confirmedFacts = { ...s.confirmedFacts };
      const childKey = fieldFor(factKey)?.child?.field.key;
      delete confirmedFacts[factKey];
      if (childKey) delete confirmedFacts[childKey];
      return updateSupplementAfterInput(s, {
        confirmedFacts,
        captureCurrent: s.captureCurrent.filter(fact => fact.key !== factKey && fact.key !== childKey),
        inputRevision: s.inputRevision + 1,
      });
    }),

  declareUnchecked: (factKey) => get().setConfirmedFact(factKey, '未查'),

  enterFixedIntake: async () => {
    const s = get();
    if (s.viewStep !== null) return { request_id: '', status: 'blocked', code: 'read_only', reason: '只读回看' };
    if (s.assemblyState === 'assembling') return { request_id: '', status: 'blocked', reason: '正在准备四诊采集' };
    set({ assemblyState: 'assembling', assemblyError: null });
    const requestScope = captureAsyncScope();
    const request: PreflightRequest = buildPreflightPayload(s);
    try {
      const { status, body } = await postPreflight(request);
      const current = get();
      if (!isCurrentScope(requestScope) || current.step !== s.step || current.inputRevision !== s.inputRevision || current.profileDeletionPending) {
        return { ...request, status: 'blocked', code: 'stale_context', reason: '' };
      }
      if (current.viewStep !== null) {
        set({ assemblyState: s.assemblyState, assemblyError: s.assemblyError });
        return { ...request, status: 'blocked', code: 'stale_context', reason: '' };
      }
      if (status >= 400 || body.status !== 'allow' || !body.intake_ref) {
        const blocked = { ...body, status: 'blocked' as const, reason: operatorMessage(body.reason ?? body.message, '当前暂未完成准备，请稍后重试。') };
        set({ assemblyState: 'failed', assemblyError: { reason: blocked.reason } });
        return blocked;
      }
      set({
        intakeRef: body.intake_ref,
        supplementDeadlineMs: body.supplement_response_deadline_ms ?? 32000,
        supplementState: 'idle', supplementQuestions: [], supplementError: null, supplementRound: null,
        assemblyState: 'ready', assemblyError: null,
      });
      get().setStep(2);
      void get().startSupplement();
      return body;
    } catch (error) {
      const current = get();
      if (!isCurrentScope(requestScope) || current.step !== s.step || current.inputRevision !== s.inputRevision || current.profileDeletionPending) {
        return { ...request, status: 'blocked', code: 'stale_context', reason: '' };
      }
      if (current.viewStep !== null) {
        set({ assemblyState: s.assemblyState, assemblyError: s.assemblyError });
        return { ...request, status: 'blocked', code: 'stale_context', reason: '' };
      }
      const reason = operatorMessage(error, '当前暂未完成准备，请稍后重试。');
      set({ assemblyState: 'failed', assemblyError: { reason } });
      return { ...request, status: 'blocked', reason };
    }
  },

  startSupplement: async () => {
    const s = get();
    if (s.viewStep !== null || s.step !== 2 || !s.intakeRef || s.frozenRevision !== null || s.phase === 'running' || s.profileDeletionPending) return;
    if (s.supplementRound && s.supplementState === 'pending' && isCurrentSupplement(s, s.supplementRound)) return;
    const round: SupplementRound = {
      id: newUuid(), scope: captureAsyncScope(), intakeRef: s.intakeRef, inputRevision: s.inputRevision,
      factVersions: new Map(s.captureCurrent.map((fact) => [fact.key, supplementFactVersion(fact)])),
    };
    const requestedTargetKeys = DYNAMIC_SUPPLEMENT_SLOTS.filter(key => !s.supplementExcluded.has(key)
      && !s.captureCurrent.some(fact => fact.key === key) && !s.confirmedFacts[key]);
    set({ supplementRound: round, supplementState: 'pending', supplementError: null, supplementQuestions: [] });
    let activeRound = round;
    const fail = (message = '补问未生成，可继续四诊') => {
      if (!isCurrentSupplement(get(), activeRound)) return;
      set({ supplementRound: null, supplementState: 'failed', supplementError: message });
    };
    try {
      const supplementProfileId = normalizePreflightProfileId(activeRound.scope.profileId, activeRound.scope.workflowId);
      const runOnce = (r: SupplementRound, deadlineMs: number) => postSupplement({
        request_id: r.id, encounter_id: r.scope.workflowId, profile_id: supplementProfileId,
        intake_ref: r.intakeRef, input_revision: r.inputRevision,
        facts: get().captureCurrent, requested_target_keys: requestedTargetKeys,
      }, deadlineMs);
      let status = 0;
      let body: Awaited<ReturnType<typeof postSupplement>>['body'] = {} as never;
      let timedOut = false;
      try {
        ({ status, body } = await runOnce(activeRound, s.supplementDeadlineMs));
      } catch (err) {
        if (err instanceof Error && (err.name === 'AbortError' || /timeout/i.test(err.message))) {
          timedOut = true;
        } else {
          fail();
          return;
        }
      }
      let current = get();
      if (!isCurrentSupplement(current, activeRound)) return;
      if (timedOut || status === 504 || body?.code === 'supplement_timeout') {
        const retryRound: SupplementRound = { ...activeRound, id: newUuid() };
        activeRound = retryRound;
        set({ supplementRound: retryRound, supplementState: 'pending', supplementError: '补充追问超时，正在重试…' });
        timedOut = false;
        try {
          ({ status, body } = await runOnce(activeRound, current.supplementDeadlineMs));
        } catch {
          fail('补充追问超时未生成，请点击“重试补问”');
          return;
        }
        current = get();
        if (!isCurrentSupplement(current, activeRound)) return;
      }
      if ((status >= 400 || body?.status === 'failed') && body?.code === 'stale_context') {
        const refreshed = await postPreflight(buildPreflightPayload(current));
        current = get();
        if (!isCurrentSupplement(current, activeRound)) return;
        if (refreshed.status < 400 && refreshed.body.status === 'allow' && refreshed.body.intake_ref) {
          const nextRound: SupplementRound = {
            ...activeRound,
            id: newUuid(),
            intakeRef: refreshed.body.intake_ref,
          };
          activeRound = nextRound;
          set({ intakeRef: refreshed.body.intake_ref, supplementRound: nextRound });
          const retried = await runOnce(activeRound, current.supplementDeadlineMs);
          status = retried.status;
          body = retried.body;
          current = get();
          if (!isCurrentSupplement(current, activeRound)) return;
        }
      }
      if ((body?.request_id !== undefined && body.request_id !== activeRound.id) ||
          (body?.encounter_id !== undefined && body.encounter_id !== activeRound.scope.workflowId)) {
        fail();
        return;
      }
      if (status >= 400 || body?.status === 'failed') {
        fail(body?.code === 'supplement_in_progress' ? '上一笔补问仍在处理，请稍后重试'
          : body?.code === 'stale_context' ? '补问未收到，请重新进入采集'
            : (status === 504 || body?.code === 'supplement_timeout') ? '补充追问超时未生成，请点击“重试补问”'
              : undefined);
        return;
      }
      if (body?.status !== 'ok' || body.request_id !== activeRound.id || body.encounter_id !== activeRound.scope.workflowId
        || body.input_revision !== activeRound.inputRevision || !Array.isArray(body.questions)) {
        fail();
        return;
      }
      const seen = new Set<string>();
      for (const q of body.questions) {
        if (!q || !requestedTargetKeys.includes(q.target_key) || seen.has(q.target_key)
          || typeof q.topic !== 'string' || !q.topic.trim() || q.topic.includes('：')
          || typeof q.question !== 'string' || !q.question.trim() || !Array.isArray(q.depends_on_keys)
          || !Array.isArray(q.choices) || q.choices.some(choice => typeof choice !== 'string')
          || (q.answer_mode !== 'choice' && q.answer_mode !== 'text')) { fail(); return; }
        seen.add(q.target_key);
      }
      const questions = body.questions.filter(question => validSupplementQuestion(current, activeRound, question));
      const supplementState = questions.length ? 'success' : body.questions.length ? 'invalidated' : 'empty';
      set({ supplementState, supplementQuestions: questions });
    } catch {
      fail();
    }
  },

  retrySupplement: async () => {
    const s = get();
    if (s.viewStep !== null || s.step !== 2 || s.frozenRevision !== null || s.phase === 'running' || s.assemblyState === 'assembling' || s.supplementState === 'pending') return;
    await s.enterFixedIntake();
  },

  answerSupplement: async (question, value) => {
    const stillAnswerable = (s: WorkbenchState) => s.viewStep === null && s.supplementRound !== null
      && isCurrentSupplement(s, s.supplementRound) && s.supplementQuestions.includes(question)
      && validSupplementQuestion(s, s.supplementRound, question);
    const answer = value.trim();
    const factVal = `${question.topic.trim()}：${answer}`;
    const originalText = `追问：${question.question}｜回答：${answer}`;
    if (!answer || [...factVal].length > 500 || [...originalText].length > 500) return false;
    if (!stillAnswerable(get()) || !await get().prepareFactEdit() || !stillAnswerable(get())) return false;
    set(s => {
      const key = question.target_key;
      return updateSupplementAfterInput(s, {
        inputRevision: s.inputRevision + 1,
        confirmedFacts: { ...s.confirmedFacts, [key]: { factKey: key, factVal, status: 'observed', source: 'operator_input', declared: true } },
        captureCurrent: upsertCaptureFact(s.captureCurrent, key, 'observed', factVal, 'text', 'operator', originalText),
      });
    });
    return true;
  },

  dismissSupplement: (question) => set((s) => {
    if (s.viewStep !== null || !s.supplementRound || !isCurrentSupplement(s, s.supplementRound) || !s.supplementQuestions.includes(question)) return s;
    return updateSupplementAfterInput(s, { supplementExcluded: new Set([...s.supplementExcluded, question.target_key]) });
  }),
  closeSupplement: () => set((s) => closeSupplement(s)),

  prepareFactEdit: async () => {
    const s = get();
    if (s.viewStep !== null || s.phase === 'closed') return false;
    if (s.analysisInvalidated) return true;
    const analysisInput = (s.result as { analysis_input?: { input_snapshot_id?: string } } | null)?.analysis_input;
    if (!analysisInput?.input_snapshot_id) return true;
    if (!s.profileId || !s.episodeId) return false;
    const scope = captureAsyncScope();
    const revision = s.inputRevision;
    const key = `tcm-next.invalidation.${s.workflowId}`;
    const target = {
      workflow_id: s.workflowId, profile_id: s.profileId, episode_id: s.episodeId,
      target_reasoning_version: Number((s.result?.inference as { round?: number } | undefined)?.round ?? 1),
      target_review_version: Number((s.review as { review_version?: number } | null)?.review_version ?? 1),
      input_snapshot_id: analysisInput.input_snapshot_id,
    };
    try {
      const raw = localStorage.getItem(key);
      let payload: AnalysisInvalidationRequest;
      if (raw) {
        const existing = JSON.parse(raw) as AnalysisInvalidationRequest;
        const { command_id, ...previousTarget } = existing;
        if (!command_id || JSON.stringify(previousTarget) !== JSON.stringify(target)) return false;
        payload = existing;
      } else {
        payload = { command_id: newUuid(), ...target };
        const serialized = JSON.stringify(payload);
        localStorage.setItem(key, serialized);
        if (localStorage.getItem(key) !== serialized) return false;
      }
      const { status, body } = await postAnalysisInvalidation(payload);
      if (!isCurrentScope(scope) || get().inputRevision !== revision) return false;
      const code = body.code ?? body.error?.code;
      if (status === 409 && code === 'ENCOUNTER_ALREADY_SEALED') {
        get().markRoundSealed(scope.workflowId);
        set({ phase: 'closed', error: '该分析已归档，无法修改' });
        return false;
      }
      if (status >= 400 || body.result !== 'invalidated') {
        set({ error: '保存结果待确认，请稍后重试' });
        return false;
      }
      if (localStorage.getItem(key) === JSON.stringify(payload)) localStorage.removeItem(key);
      set({ analysisInvalidated: true, error: null });
      return true;
    } catch {
      if (isCurrentScope(scope) && get().inputRevision === revision) set({ error: '保存结果待确认，请稍后重试' });
      return false;
    }
  },

  bumpInputRevision: () => set((s) => updateSupplementAfterInput(s, { inputRevision: s.inputRevision + 1 })),

  freezeInput: () => set((s) => s.viewStep !== null ? s : { ...closeSupplement(s), frozenRevision: s.inputRevision }),

  setFactCandidates: (factCandidates) => set({ factCandidates }),

  /**
   * Gate 1 准入校验。文案即操作者可见的提示，逐条列明缺失项（SPEC §1.2）。
   * 手机号永不进入阻断条件，只走软提示。
   */
  canPassGate1: () => {
    const s = get();
    const hasSource = Boolean(s.chiefComplaint.trim() || s.anchor);
    return {
      pass: hasSource,
      reasons: hasSource ? [] : ['【本次诉求未填写：请选择病症或填写自述】'],
    };
  },

  /** 手机号软校验：强推荐但不阻断（SPEC §1.2.4） */
  needsPhoneSoftPrompt: () => !get().profileInput.phone.trim(),
  canPassGate2: () => {
    const s = get();
    const reasons: string[] = [];
    const validFacts = Object.values(s.confirmedFacts).filter(
      (f) => (f.status === 'observed' || f.status === 'denied') && f.factVal !== '未查'
    );
    const isTotalEmpty = validFacts.length === 0;
    if (isTotalEmpty) {
      reasons.push('未确认任何有效四诊证据，无法发起推演（四诊全空硬阻断）');
    }
    return { pass: !isTotalEmpty, reasons, isTotalEmpty };
  },

  getEvidenceCompleteness: () => {
    const s = get();
    const keys = new Set(Object.values(s.confirmedFacts).filter(fact =>
      (fact.status === 'observed' || fact.status === 'denied') && fact.factVal !== '未查' && fact.factVal.trim()).map(fact => fact.factKey));
    for (const fact of s.captureCurrent) {
      if (fact.state === 'observed' || fact.state === 'denied') keys.add(fact.key);
      else keys.delete(fact.key);
    }
    const count = (fields: { key: string }[]) => fields.filter(field => keys.has(field.key)).length;
    const tongue = Number(count(TONGUE_FIELDS.slice(0, 2)) > 0) + Number(count(TONGUE_FIELDS.slice(2)) > 0);
    const pulse = [...keys].some(key => key === PULSE_KEY || key.startsWith(`${PULSE_KEY}.`));
    const supplement = s.captureCurrent.some(fact => DYNAMIC_SUPPLEMENT_SLOTS.includes(fact.key) && fact.state === 'observed' && fact.value_kind === 'text');
    const support = count([ENERGY, BODY, VOICE, BREATH]) + Number(keys.has(MENSES.key) || keys.has(MALE_VITALITY.key))
      + Number(pulse) + Number(supplement);
    const pillars = [
      { label: '寒热与津液', max: 30, score: Math.min(2, count([CHILLS, SWEAT, THIRST, LIMBS])) * 15 },
      { label: '胃口、二便与睡眠', max: 30, score: Math.min(2, count([SLEEP, APPETITE, STOOL, URINE])) * 15 },
      { label: '舌象', max: 25, score: [0, 15, 25][tongue] },
      { label: '其他所见', max: 15, score: Math.min(3, support) * 5 },
    ];
    const score = pillars.reduce((sum, pillar) => sum + pillar.score, 0);
    const guideLine = 60;
    const reached = score >= guideLine;
    const missing = reached ? [] : [...pillars].sort((a, b) => (b.max - b.score) - (a.max - a.score)).slice(0, 2);
    return { score, guideLine, reached, recordedCount: keys.size, pillars,
      segment: reached ? '核心信息较充分' : score >= 40 ? '接近充分' : '信息偏少',
      missingSuggestions: missing.length ? [`可再补充${missing.map(pillar => pillar.label).join('或')}`] : [],
    };
  },

})) satisfies StateCreator<WorkbenchState, [], [], Partial<WorkbenchState>>;
