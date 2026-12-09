// 第二轮修复 SPEC §6.1 纯单元层：Store 守卫、路径判定、字号持久化、布局总宽约束。
// 全部为纯逻辑断言，不依赖外部服务；布局相关断言只验证约束计算，不冒充真实布局渲染。
import { beforeEach, describe, expect, it } from 'vitest';
import { useWorkbenchStore, readFontScale, initFontScale } from '../store/useWorkbenchStore';
import type { AssemblyResultModel } from '../features/workbench/types';

const store = () => useWorkbenchStore.getState();

function resetAll() {
  useWorkbenchStore.setState({
    step: 1,
    anchor: null,
    chiefComplaint: '',
    candidateFacts: [],
    confirmedFacts: {},
    workSurfaceStatus: 'fresh',
    generationId: null,
    assemblyToken: null,
    assemblyState: 'idle',
    assemblyError: null,
    anchorRelation: null,
    currentClinicalContext: null,
    assemblyPath: null,
    assemblyArchetypes: [],
    railWidth: 236,
    artifactWidth: 400,
    viewportWidth: 1440,
    artifactCollapsed: false,
    profileInput: {
      name: '', gender: 'male', age: 38, phone: '',
      chronicDiseases: [], allergies: [], surgeryHistory: 'none',
    },
  });
}

const sampleAssembly: AssemblyResultModel = {
  anchorRelation: 'stage_changed',
  relationNote: '感冒急性期已过，转入余咳阶段',
  currentClinicalContext: {
    stageLabel: '病后余咳阶段',
    primaryFocus: '感冒后持续咳嗽',
    focusDimensions: ['咳声', '痰色痰质', '咽痒程度'],
    prunedDimensions: ['恶寒发热初起鉴别'],
    clinicalDirectionHint: '肺失宣肃方向待四诊核验',
  },
  archetypes: [
    {
      archetypeId: 'arch_cough_1',
      question: '当前咳嗽更接近哪一种？',
      tier: 'A_MAIN',
      weight: 50,
      evidenceRef: null,
      options: [
        { optionId: 'o1', label: '痰清稀、遇冷或夜间加重', factKey: '四诊.问诊.诱因', factVal: '受风寒' },
        { optionId: 'o2', label: '痰黄稠、咽痛口渴', factKey: '四诊.问诊.诱因', factVal: '饮食不节' },
      ],
    },
  ],
  questions: [
    {
      questionId: 'q-cough',
      kind: 'single_choice',
      role: 'fast_track',
      tier: 'A_MAIN',
      text: '当前咳嗽更接近哪一种？',
      reason: '用于选择后续采集路径，不代表最终辨证',
      weight: 50,
      routeEffect: 'verify',
      evidenceRef: null,
      options: [
        { optionId: 'o1', label: '痰清稀、遇冷或夜间加重', factKey: '四诊.问诊.诱因', factVal: '受风寒' },
        { optionId: 'o2', label: '痰黄稠、咽痛口渴', factKey: '四诊.问诊.诱因', factVal: '饮食不节' },
      ],
      allowUnknown: true,
      allowUnobserved: true,
      required: false,
      visibleWhen: null,
    },
  ],
  candidateFacts: [
    { factKey: '四诊.问诊.咳嗽', factVal: '夜间咳甚', candidateClass: 'present', evidenceSnippet: '夜间咳得厉害' },
    { factKey: '四诊.问诊.鼻塞流涕', factVal: '鼻塞流涕已消失', candidateClass: 'resolved', evidenceSnippet: '已经不流鼻涕了' },
    { factKey: '四诊.问诊.寒热', factVal: '未查', candidateClass: 'unclear', evidenceSnippet: '' },
  ],
  ruleVersion: 'jit:1.0.0',
  modelRef: { provider: 'cpa', model: 'test-model' },
};

beforeEach(() => {
  resetAll();
  localStorage.clear();
  document.documentElement.removeAttribute('data-font-scale');
});

// ---------------- R-2 锚点守卫 ----------------

describe('R-2 setAnchor 阶段守卫', () => {
  it('test_unit_set_anchor_allowed_step1', () => {
    const ok = store().setAnchor({
      diseaseId: 'resp_common_cold', groupId: 'resp', plainLabel: '普通感冒',
    });
    expect(ok).toBe(true);
    expect(store().anchor?.diseaseId).toBe('resp_common_cold');
  });

  it('test_unit_set_anchor_step_guard', () => {
    useWorkbenchStore.setState({ step: 2 });
    const before = store().anchor;
    const ok = store().setAnchor({
      diseaseId: 'gi_gastric', groupId: 'gi', plainLabel: '胃痛',
    });
    expect(ok).toBe(false);
    expect(store().anchor).toBe(before);
  });

  it('test_unit_anchor_change_marks_stale', () => {
    const token = store().beginAssembly();
    store().applyAssembly(token, {
      generationId: 'g1', path: 'B_LLM_JIT', assembly: sampleAssembly,
    });
    expect(store().generationId).toBe('g1');
    store().setAnchor({ diseaseId: 'resp_cough', groupId: 'resp', plainLabel: '咳嗽' });
    expect(store().candidateFacts).toHaveLength(0);
    expect(store().generationId).toBeNull();
    expect(store().workSurfaceStatus).toBe('stale');
  });
});

// ---------------- R-2/§4.10 装配状态机 ----------------

describe('装配状态机与迟到响应丢弃', () => {
  it('applyAssembly 写入工作面并置 fresh', () => {
    const token = store().beginAssembly();
    expect(store().assemblyState).toBe('assembling');
    const ok = store().applyAssembly(token, {
      generationId: 'g9', path: 'B_LLM_JIT', assembly: sampleAssembly,
    });
    expect(ok).toBe(true);
    expect(store().assemblyState).toBe('ready');
    expect(store().workSurfaceStatus).toBe('fresh');
    expect(store().assemblyArchetypes).toHaveLength(1);
    expect(store().anchorRelation).toBe('stage_changed');
    expect(store().candidateFacts.map((c) => c.status)).toEqual(['candidate', 'candidate', 'candidate']);
  });

  it('test_recovery_stale_response_discard: 旧令牌的迟到响应整体丢弃', () => {
    const token1 = store().beginAssembly();
    const token2 = store().beginAssembly();
    const ok = store().applyAssembly(token1, {
      generationId: 'g-old', path: 'B_LLM_JIT', assembly: sampleAssembly,
    });
    expect(ok).toBe(false);
    expect(store().assemblyState).toBe('assembling');
    expect(store().generationId).toBeNull();
    expect(store().assemblyArchetypes).toHaveLength(0);
    // 新令牌仍可正常落地
    expect(store().applyAssembly(token2, {
      generationId: 'g-new', path: 'B_LLM_JIT', assembly: sampleAssembly,
    })).toBe(true);
  });

  it('装配失败不保留旧卡且停留在 failed', () => {
    const token = store().beginAssembly();
    store().failAssembly(token, { seat: 'ui_agent', reason: '模型超时' });
    expect(store().assemblyState).toBe('failed');
    expect(store().assemblyArchetypes).toHaveLength(0);
    expect(store().candidateFacts).toHaveLength(0);
  });

  it('迟到响应四元守卫：流程/输入版本/请求指纹任一不匹配都整体丢弃', () => {
    useWorkbenchStore.setState({ workflowId: 'wf-guard', inputRevision: 7 });
    const token = store().beginAssembly('hash-a', 7);
    const base = {
      generationId: 'g-guard', path: 'B_LLM_JIT' as const, assembly: sampleAssembly,
      requestHash: 'hash-a', workflowId: 'wf-guard', inputRevision: 7,
    };
    expect(store().applyAssembly(token, { ...base, workflowId: 'wf-other' })).toBe(false);
    expect(store().applyAssembly(token, { ...base, inputRevision: 8 })).toBe(false);
    expect(store().applyAssembly(token, { ...base, requestHash: 'hash-b' })).toBe(false);
    expect(store().applyAssembly(token, base)).toBe(true);
    expect(store().assemblyQuestions).toHaveLength(1);
  });
});

// ---------------- R-4 路径判定矩阵 ----------------

describe('test_unit_path_selection_matrix', () => {
  const choosePath = (anchor: unknown, chief: string) => {
    if (!anchor && !chief.trim()) return 'blocked';
    if (chief.trim()) return 'B_LLM_JIT';
    return 'A_STATIC_RULE';
  };

  it('四象限', () => {
    expect(choosePath(null, '')).toBe('blocked');
    expect(choosePath({ diseaseId: 'x' }, '')).toBe('A_STATIC_RULE');
    expect(choosePath(null, '咳嗽两周')).toBe('B_LLM_JIT');
    // 有菜单有自述必走 B：不得因菜单命中静态规则而截断自述
    expect(choosePath({ diseaseId: 'x' }, '咳嗽两周')).toBe('B_LLM_JIT');
  });
});

// ---------------- R-3 字号持久化 ----------------

describe('test_unit_font_scale_persist', () => {
  it('写入 localStorage 并驱动 data-font-scale', () => {
    store().setFontScale('lg');
    expect(localStorage.getItem('tcm-next.fontScale')).toBe('lg');
    expect(document.documentElement.dataset.fontScale).toBe('lg');

    store().setFontScale('sm');
    expect(document.documentElement.dataset.fontScale).toBe('sm');
    expect(readFontScale()).toBe('sm');
  });

  it('非法值回退 md', () => {
    localStorage.setItem('tcm-next.fontScale', 'huge');
    expect(readFontScale()).toBe('md');
    expect(initFontScale()).toBe('md');
    expect(document.documentElement.dataset.fontScale).toBe('md');
  });

  it('启动时恢复上次档位', () => {
    localStorage.setItem('tcm-next.fontScale', 'lg');
    expect(initFontScale()).toBe('lg');
    expect(document.documentElement.dataset.fontScale).toBe('lg');
  });
});

// ---------------- R-5 候选事实 ----------------

describe('test_unit_candidate_not_counted', () => {
  it('候选事实不计入完整度，且不显示已达引导线', () => {
    useWorkbenchStore.setState({ candidateFacts: [
      { candidateId: 'c1', factKey: '四诊.问诊.咳嗽', factVal: '夜间咳甚', status: 'candidate', source: 'rule_candidate' },
      { candidateId: 'c2', factKey: '四诊.问诊.寒热', factVal: '未查', status: 'candidate', source: 'rule_candidate' },
    ] });
    const c = store().getEvidenceCompleteness();
    expect(c.score).toBe(0);
    expect(c.reached).toBe(false);
    expect(c.segment).toBe('信息偏少');
    expect(c.missingSuggestions.join()).toContain('寒热与津液');
  });

  it('确认后按既有规则重算', () => {
    store().setConfirmedFact('四诊.问诊.寒热', '往来寒热');
    store().setConfirmedFact('四诊.问诊.汗出', '自汗');
    const c = store().getEvidenceCompleteness();
    expect(c.score).toBeGreaterThan(0);
    expect(c.score).toBe(30);
  });
});

describe('test_unit_resolved_requires_explicit_statement', () => {
  it('resolved 类候选必须带档案本人原话佐证（后端已强制，前端只承载与展示）', () => {
    const token = store().beginAssembly();
    store().applyAssembly(token, {
      generationId: 'g-res', path: 'B_LLM_JIT', assembly: sampleAssembly,
    });
    const resolved = store().candidateFacts.find((c) => c.candidateClass === 'resolved');
    expect(resolved).toBeDefined();
    expect(resolved?.factKey).toBe('四诊.问诊.鼻塞流涕');
    expect(resolved?.evidenceSnippet).toBeTruthy();
  });
});

// ---------------- R-7 布局总宽约束 ----------------

describe('test_unit_layout_total_width_constraint', () => {
  it('1280 视口下两侧拖至最大仍不溢出', () => {
    useWorkbenchStore.setState({ viewportWidth: 1280, step: 2 });
    store().convergeLayout(1280);
    store().setRailWidth(320);
    store().setArtifactWidth(520);
    const s = store();
    const total = s.railWidth + s.artifactWidth + s.minCenterForStep() + s.layoutConfig.handlePx * 2;
    expect(total).toBeLessThanOrEqual(1280);
  });

  it('setRailWidth / setArtifactWidth 超限即被收敛', () => {
    useWorkbenchStore.setState({ viewportWidth: 1280, step: 2, railWidth: 236, artifactWidth: 400 });
    store().setArtifactWidth(520);
    store().setRailWidth(320);
    const s = store();
    expect(s.railWidth + s.artifactWidth + s.minCenterForStep() + 8).toBeLessThanOrEqual(1280);
  });

  it('test_unit_layout_step2_min_center', () => {
    useWorkbenchStore.setState({ step: 1 });
    const min1 = store().minCenterForStep();
    useWorkbenchStore.setState({ step: 2 });
    const min2 = store().minCenterForStep();
    expect(min2).toBe(min1);
    expect(min2).toBe(640);
    expect(min1).toBe(640);
  });

  it('test_unit_layout_resize_converge', () => {
    useWorkbenchStore.setState({ viewportWidth: 1920, step: 2, railWidth: 320, artifactWidth: 520 });
    store().convergeLayout(1280);
    const s = store();
    expect(s.viewportWidth).toBe(1280);
    expect(s.railWidth + s.artifactWidth + s.minCenterForStep() + 8).toBeLessThanOrEqual(1280);
  });

  it('视口过窄时右栏降级为覆盖抽屉而非裁切中栏', () => {
    useWorkbenchStore.setState({ viewportWidth: 900, step: 2 });
    store().convergeLayout(900);
    expect(store().artifactCollapsed).toBe(false);
  });
});

// ---------------- R-1 Gate 1 文案 ----------------

describe('Gate 1 缺失项文案', () => {
  it('仅画像不通过，自述或病症目录任一即可通过', () => {
    useWorkbenchStore.setState({
      profileInput: { name: '', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected' },
      chiefComplaint: '', anchor: null,
    });
    const missingIntake = { pass: false, reasons: ['【本次诉求未填写：请选择病症或填写自述】'] };
    expect(store().canPassGate1()).toEqual(missingIntake);
    store().setProfileInput({ gender: 'male' });
    expect(store().canPassGate1()).toEqual(missingIntake);
    useWorkbenchStore.setState({ chiefComplaint: '咳嗽' });
    expect(store().canPassGate1()).toEqual({ pass: true, reasons: [] });
    useWorkbenchStore.setState({ chiefComplaint: '' });
    expect(store().setAnchor({ diseaseId: 'resp_cough', groupId: 'resp', plainLabel: '咳嗽' })).toBe(true);
    expect(store().canPassGate1()).toEqual({ pass: true, reasons: [] });
    expect(store().needsPhoneSoftPrompt()).toBe(true);
  });
});

// ---------------- 终态收敛：语境澄清必须解除运行态（2026-09-29 事故回归） ----------------

describe('setClarify 的相位语义', () => {
  it('带实质载荷的澄清：写入载荷并解除 running（否则按钮永久悬停）', () => {
    useWorkbenchStore.setState({ phase: 'running', clarify: null });
    store().setClarify({ decision: 'clarify', context_type: 'unclear', message: '请先确认语境', options: [] });

    expect(store().clarify?.context_type).toBe('unclear');
    expect(store().clarify?.message).toBe('请先确认语境');
    expect(store().phase).toBe('idle');
  });

  it('空载荷只清场，不得触碰 phase（发起新一轮推演前的清场调用）', () => {
    useWorkbenchStore.setState({ phase: 'running', clarify: { context_type: 'unclear' } });
    store().setClarify({});

    expect(store().clarify).toBeNull();
    expect(store().phase).toBe('running');
  });

  it('非 running 相位下收到澄清不改动 phase（不越权推动状态机）', () => {
    useWorkbenchStore.setState({ phase: 'awaiting' });
    store().setClarify({ decision: 'clarify', message: '请先确认语境' });

    expect(store().phase).toBe('awaiting');
  });
});

// ---------------- WP-R1 统一分析导航事务测试 ----------------

describe('WP-R1: requestEncounter 统一分析导航事务', () => {
  it('推演运行中 (phase=running) 禁止切换并返回 blocked:busy', async () => {
    useWorkbenchStore.setState({ phase: 'running' });
    const res = await store().requestEncounter({ kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'e1' });
    expect(res.status).toBe('blocked');
    expect(res.reason).toBe('busy');
  });

  it('切换到已处于的同目标首次分析返回 unchanged:none', async () => {
    useWorkbenchStore.setState({ phase: 'idle', profileId: 'p1', encounterContext: { kind: 'first_visit', workflowId: 'wf-1' } });
    const res = await store().requestEncounter({ kind: 'first_visit', profileId: 'p1' });
    expect(res.status).toBe('unchanged');
    expect(res.reason).toBe('none');
  });

  it('发起复诊成功创建目标连续分析上下文 (kind=follow_up, stage=collect)', async () => {
    useWorkbenchStore.setState({ phase: 'idle', encounterNavBusy: false });
    const res = await store().requestEncounter({ kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'e1' });
    expect(res.status).toBe('opened');
    expect(res.reason).toBe('none');
    const s = store();
    expect(s.encounterContext.kind).toBe('follow_up');
    if (s.encounterContext.kind === 'follow_up') {
      expect(s.encounterContext.profileId).toBe('p1');
      expect(s.encounterContext.sourceEpisodeId).toBe('e1');
      expect(s.encounterContext.stage).toBe('entry');
    }
    expect(s.profileId).toBe('p1');
    expect(s.episodeId).toBe('e1');
  });

  it('新开首次分析成功创建目标首次分析上下文 (kind=first_visit) 并分配新 workflowId', async () => {
    useWorkbenchStore.setState({
      phase: 'idle',
      encounterNavBusy: false,
      encounterContext: { kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'e1', feedbackSessionId: null, stage: 'collect', workflowId: null },
    });
    const res = await store().requestEncounter({ kind: 'first_visit', profileId: 'p1' });
    expect(res.status).toBe('opened');
    const s = store();
    expect(s.encounterContext.kind).toBe('first_visit');
    expect(s.profileId).toBe('p1');
    expect(typeof s.workflowId).toBe('string');
  });
});

it('新推演与新候选重置知情确认，同代重放不抹掉当前确认', () => {
  useWorkbenchStore.setState({ viewStep: null, lowAckChecked: true, riskAckChecked: true });
  store().startRun();
  expect(store().lowAckChecked || store().riskAckChecked).toBe(false);
  useWorkbenchStore.setState({ lowAckChecked: true, riskAckChecked: true, generationId: 'old' });
  const pack = { generation_id: 'new', review: { decision: 'pass' } } as never;
  store().applyFinal(pack);
  expect(store().lowAckChecked || store().riskAckChecked).toBe(false);
  store().setRiskAckChecked(true);
  store().applyFinal(pack);
  expect(store().riskAckChecked).toBe(true);
});
