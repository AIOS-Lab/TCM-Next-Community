import { setDemoIsolation } from '../../lib/demoIsolation';
import { emptyAnalysisRun } from '../../store/analysisRun';
import { runSlots } from '../../store/runtime/analysisRunRuntime';
import { useSyncExternalStore } from 'react';
import {
  defaultPanelPreferences,
  defaultProfileInput,
  useWorkbenchStore,
} from '../../store/useWorkbenchStore';
import type { WorkbenchState } from '../../store/types';
import type { IntakeFact } from '../../api/intake';
import type { FinalPack, Review } from '../../types/api';

export const ONBOARDING_KEY = 'tcm_community_onboarding_seen_v1';

let snapshot = { active: false, tour: false, revision: 0 };
const listeners = new Set<() => void>();
let savedWorkbenchState: WorkbenchState | null = null;

function publish(active: boolean, tour: boolean) {
  snapshot = { active, tour, revision: snapshot.revision + 1 };
  listeners.forEach((listener) => listener());
}

const DEMO_CAPTURE_FACTS: IntakeFact[] = [
  {
    fact_id: 'demo-tongue-color',
    key: '四诊.望诊.舌象.舌质.颜色',
    state: 'observed',
    value_kind: 'enum',
    value: '淡红(正常)',
    time_scope: 'current',
    source: { kind: 'operator' },
    captured_at: '',
    fact_revision: 1,
  },
  {
    fact_id: 'demo-tongue-coat',
    key: '四诊.望诊.舌象.舌苔.颜色',
    state: 'observed',
    value_kind: 'enum',
    value: '白苔',
    time_scope: 'current',
    source: { kind: 'operator' },
    captured_at: '',
    fact_revision: 1,
  },
  {
    fact_id: 'demo-chills',
    key: '四诊.问诊.寒热',
    state: 'observed',
    value_kind: 'multi_enum',
    value: ['怕风', '恶寒发热并见'],
    time_scope: 'current',
    source: { kind: 'operator' },
    captured_at: '',
    fact_revision: 1,
  },
  {
    fact_id: 'demo-sweat',
    key: '四诊.问诊.汗出',
    state: 'observed',
    value_kind: 'multi_enum',
    value: ['动辄自汗'],
    time_scope: 'current',
    source: { kind: 'operator' },
    captured_at: '',
    fact_revision: 1,
  },
  {
    fact_id: 'demo-pulse',
    key: '四诊.切诊.脉象.整体脉势',
    state: 'observed',
    value_kind: 'multi_enum',
    value: ['轻按即得(浮)'],
    time_scope: 'current',
    source: { kind: 'operator' },
    captured_at: '',
    fact_revision: 1,
  },
];

const DEMO_REVIEW: Review = {
  decision: 'pass',
  band: 'green',
  opinion: '独立复核通过：主证与太阳中风营卫不和高度吻合，未见十八反、十九畏配伍禁忌。',
  readable_opinions: [
    '独立复核通过：发热、汗出、恶风、脉浮缓与太阳中风证高度契合，药味配伍未触发十八反/十九畏禁忌。',
    '辨证鉴别提醒：桂枝本为解肌，若其人脉浮紧、发热汗不出者（表实证），不可与之。',
  ],
  classical_note: '《伤寒论》第 12 条、第 16 条：太阳中风用桂枝汤解肌发表、调和营卫；表实无汗忌用。',
  modern_note: '本演示结果仅用于展示三代理协同研析与典籍核验交互，非医疗诊断或处方建议。',
};

const DEMO_FINAL_PACK: FinalPack = {
  generation_id: 'demo-guizhi-gen-1',
  inference: {
    round: 1,
    syndrome: '太阳中风 · 营卫不和',
    pathogenesis: '风邪袭表，卫阳浮盛于外而发热，营阴不能内守而自汗出；风性开泄故恶风，太阳经气不利则头痛项强。',
    treatment_principle: '解肌发表，调和营卫',
    prescription_name: '桂枝汤（《伤寒论》演示）',
    herbs: [
      { name: '桂枝', dose_gram: null, dose_han: '三两（去皮）', role: '君' },
      { name: '白芍', dose_gram: null, dose_han: '三两', role: '臣' },
      { name: '炙甘草', dose_gram: null, dose_han: '二两（炙）', role: '佐使' },
      { name: '生姜', dose_gram: null, dose_han: '三两（切）', role: '佐' },
      { name: '大枣', dose_gram: null, dose_han: '十二枚（擘）', role: '佐' },
    ],

    dose_rationale: '表证初起，中病即止；古方原量仅供研习，不作现代剂量换算或实际用药建议。',
    decoction_instructions:
      '以水七升，微火煮取三升，去滓，适寒温，服一升。服已须臾，啜热稀粥一升余，以助药力。温覆令一时许，遍身漐漐微似有汗者益佳，不可令如水流漓，病必不除。',
    knowledge_refs: ['shl-12', 'shl-16'],
    derivation: {
      path: 'cited',
      base_formula: '桂枝汤',
      basis_refs: ['shl-12', 'shl-16'],
      rationale: '直接对应《伤寒论》辨太阳病脉证并治上第 12 条主证，并以第 16 条作为表实无汗的独立复核禁忌边界。',
    },
  },
  review: DEMO_REVIEW,
  evidence: {
    status: 'ok', source_status: { classic: 'ok', formula: 'ok' }, knowledge_gap: false, duration_ms: 0,
    items: [
      {
        id: 'shl-12',
        source_type: 'classic', exact_read: true, content_sha256: null,
        title: '《伤寒论》辨太阳病脉证并治上',
        locator: '第 12 条 · 太阳中风证',
        excerpt: '太阳中风，阳浮而阴弱。阳浮者，热自发；阴弱者，汗自出。啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。',
        summary: '太阳中风营卫不和核心条文：见发热、汗出、恶风、脉浮缓，主以桂枝汤解肌调和营卫。',
        content: '太阳中风，阳浮而阴弱。阳浮者，热自发；阴弱者，汗自出。啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。桂枝三两（去皮），芍药三两，甘草二两（炙），生姜三两（切），大枣十二枚（擘）。',
      },
      {
        id: 'shl-16',
        source_type: 'classic', exact_read: true, content_sha256: null,
        title: '《伤寒论》辨太阳病脉证并治上',
        locator: '第 16 条 · 桂枝汤禁例',
        excerpt: '桂枝本为解肌，若其人脉浮紧，发热汗不出者，不可与之也。常须识此，勿令误也。',
        summary: '独立复核禁忌边界：若脉浮紧、无汗表实，属麻黄汤证，禁用桂枝汤。',
        content: '桂枝本为解肌，若其人脉浮紧，发热汗不出者，不可与之也。常须识此，勿令误也。',
      },
    ],
  },
};

function captureCleanSnapshot() {
  if (!savedWorkbenchState) savedWorkbenchState = useWorkbenchStore.getState();
}
export function restoreWorkbenchAfterTour() {
  if (!savedWorkbenchState) return;
  useWorkbenchStore.setState(savedWorkbenchState, true);
  savedWorkbenchState = null;
}

/**
 * 将真实工作台内存态切换到指定引导步骤（0..6）。
 * 全程零 SQLite 写入、零后端 API 调用、零档案配额消耗。
 */
export function applyTourStep(stepIndex: number) {
  if (!savedWorkbenchState || stepIndex === 6) return;
  const baseline = savedWorkbenchState;
  useWorkbenchStore.setState({
    ...baseline, ...runSlots(emptyAnalysisRun(baseline.navigationEpoch + 1)),
    workflowId: 'community-tour-guizhi', navigationEpoch: baseline.navigationEpoch + 1,
    profileId: null, episodeId: null, recordSelection: null, viewRoundIndex: null,
    encounterContext: { kind: 'first_visit', workflowId: 'community-tour-guizhi' },
    pendingRun: null, draftRestoreRequested: false, isRestoredDraft: false,
    episodeRounds: [], error: null, hardStop: null, clarify: null,
    confirmedFacts: {}, captureHistory: [], candidateFacts: [],
    assemblyQuestions: [], assemblyArchetypes: [], supplementQuestions: [], supplementRound: null,
    quickSensations: null, temporalOverride: null, timeProcess: null,
    backendDraft: null, draftVerification: null, confirmMeta: null,
    consultMessages: [], consultState: 'idle',
    thinking: stepIndex >= 4 ? ['采集代理：头痛、发热、汗出、恶风。', '推理代理：阳浮阴弱，营卫不和。', '复核代理：脉浮紧、发热无汗者不可与之。'] : [],
  });
  const baseProfile = {
    ...defaultProfileInput,
    name: '演示案例 · 太阳中风',
    gender: 'male' as const,
    age: 35,
  };
  const baseAnchor = {
    groupId: 'respiratory',
    groupLabel: '肺系与外感',
    diseaseId: 'exterior_wind_cold',
    plainLabel: '外感风寒（太阳中风）',
    tcmLabel: '太阳中风证',
  };
  const prefs = defaultPanelPreferences();

  if (stepIndex === 0) {
    // 第 1 步：健康档案与专科辨证目录（左栏展开、右栏收起）
    useWorkbenchStore.setState({
      step: 1,
      viewStep: null,
      maxReachedStep: 1,
      phase: 'idle',
      recordSelection: null,
      viewRoundIndex: null,
      profileInput: baseProfile,
      anchor: baseAnchor,
      chiefComplaint: '',
      captureCurrent: [],
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
      rightPanelTab: 'prescription',
      panelPreferences: prefs,
      railCollapsed: false,
      artifactCollapsed: true,
      rightFocused: false,
    });
    return;
  }

  if (stepIndex === 1) {
    // 第 2 步：输入诉求与特征（仍在第 1 阶段，左栏展开便于对照，中栏已填入主诉）
    useWorkbenchStore.setState({
      step: 1,
      viewStep: null,
      maxReachedStep: 1,
      phase: 'idle',
      profileInput: baseProfile,
      anchor: baseAnchor,
      chiefComplaint: '恶风怕冷，发热，微微自汗出，伴头痛、鼻鸣干呕，持续 1 天。',
      captureCurrent: [],
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
      panelPreferences: prefs,
      railCollapsed: true,
      artifactCollapsed: true,
      rightFocused: false,
    });
    return;
  }

  if (stepIndex === 2) {
    // 第 3 步：四诊采集与注意事项（进入第 2 阶段：左栏自动收起、右栏保持收起，中栏全宽展示真实四诊）
    useWorkbenchStore.setState({
      step: 2,
      viewStep: null,
      maxReachedStep: 2,
      phase: 'idle',
      profileInput: baseProfile,
      anchor: baseAnchor,
      chiefComplaint: '恶风怕冷，发热，微微自汗出，伴头痛、鼻鸣干呕，持续 1 天。',
      captureCurrent: DEMO_CAPTURE_FACTS,
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
      panelPreferences: prefs,
      railCollapsed: true,
      artifactCollapsed: true,
      rightFocused: false,
    });
    return;
  }

  if (stepIndex === 3) {
    // 第 4 步：信息核对与进入 AI 推演（进入第 3 阶段：左栏收起，中栏展示真实信息核对页）
    useWorkbenchStore.setState({
      step: 3,
      viewStep: null,
      maxReachedStep: 3,
      phase: 'idle',
      profileInput: baseProfile,
      anchor: baseAnchor,
      chiefComplaint: '恶风怕冷，发热，微微自汗出，伴头痛、鼻鸣干呕，持续 1 天。',
      captureCurrent: DEMO_CAPTURE_FACTS,
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      agents: { intake: 'wait', reasoning: 'wait', review: 'wait' },
      panelPreferences: prefs,
      railCollapsed: true,
      artifactCollapsed: true,
      rightFocused: false,
    });
    return;
  }

  if (stepIndex === 4 || stepIndex === 5) {
    // 第 5 步（AI 推演与典籍引用）& 第 6 步（与 AI 探讨与人工确认）：
    // 进入结果态：左栏自动收起、右栏自动展开，真实 RightSide 渲染桂枝汤三代理结果与可点击典籍引用
    useWorkbenchStore.setState({
      step: 3,
      viewStep: null,
      maxReachedStep: 3,
      phase: 'awaiting',
      profileInput: baseProfile,
      anchor: baseAnchor,
      chiefComplaint: '恶风怕冷，发热，微微自汗出，伴头痛、鼻鸣干呕，持续 1 天。',
      captureCurrent: DEMO_CAPTURE_FACTS,
      result: DEMO_FINAL_PACK,
      review: DEMO_REVIEW,
      decision: 'pass',
      confirmMeta: null,
      agents: { intake: 'done', reasoning: 'done', review: 'done' },
      rightPanelTab: 'prescription',
      panelPreferences: prefs,
      railCollapsed: true,
      artifactCollapsed: false,
      rightFocused: false,
    });
    return;
  }

  // 第 7 步（终步：配置大模型 LLM 提醒面板）保持当前真实界面作为背景，待用户离开时统一恢复干净状态
}

export function startDemo() {
  if (snapshot.tour) return;
  captureCleanSnapshot();
  setDemoIsolation(true);
  applyTourStep(0);
  publish(true, true);
}

export function finishTour(status: 'done' | 'skipped' = 'done') {
  try {
    localStorage.setItem(ONBOARDING_KEY, status);
  } catch {
    /* 本次会话仍可继续。 */
  }
  restoreWorkbenchAfterTour();
  publish(false, false);
  setDemoIsolation(false);
}

export function exitDemo() {
  if (savedWorkbenchState) finishTour('skipped');
}

export function useDemoOnboarding() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => snapshot,
  );
}

// 兼容导出：供外部参考《伤寒论》公版原文示例
export const demoCase = {
  title: '太阳中风 · 桂枝汤证研习',
  chiefComplaint: '恶风怕冷，发热，微微自汗出，伴头痛、鼻鸣干呕，持续 1 天。',
  source:
    '《伤寒论》辨太阳病脉证并治上：太阳中风，阳浮而阴弱。阳浮者，热自发；阴弱者，汗自出。啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。',
} as const;
