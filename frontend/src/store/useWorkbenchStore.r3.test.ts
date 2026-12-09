// 第三轮优化 R3-1 / R3-2 纯单元层（SPEC §8.1）：
// U-7 折叠比例转换为 fr 权重正确；U-8 比例触地板退化不击穿下限；
// U-9 草稿白名单序列化（瞬态字段不入）；U-10 恢复过程不触发网络请求。
// 全部为纯逻辑断言；布局只验证约束计算，不冒充真实渲染（真机证据见 E 层）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldedFrRatio,
  foldedNeedsDrawer,
  hasPersistedChange,
  readRailFold,
  readRailWidth,
  snapshotHasContent,
  snapshotFromState,
  snapshotToStatePatch,
  useWorkbenchStore,
} from './useWorkbenchStore';
import type { FoldedSplit } from '../features/workbench/types';
import type { WorkbenchSnapshotSource } from './useWorkbenchStore';

const store = () => useWorkbenchStore.getState();

function resetLayout() {
  useWorkbenchStore.setState({
    step: 1,
    railCollapsed: false,
    foldedSplit: { center: 6, artifact: 4 },
    railWidth: 236,
    artifactWidth: 400,
    viewportWidth: 1440,
    artifactCollapsed: false,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetLayout();
});

// ---------------- U-7 ----------------

describe('U-7 折叠比例转换为 fr 权重', () => {
  it('6:4 转换为 1.5:1', () => {
    expect(foldedFrRatio({ center: 6, artifact: 4 })).toBeCloseTo(1.5, 10);
  });

  it('归一化前后比例语义不变（同乘同除 1.5:1）', () => {
    const split: FoldedSplit = { center: 9, artifact: 6 };
    expect(foldedFrRatio(split)).toBeCloseTo(1.5, 10);
    // CSS fr 权重直接用 center / artifact，两值同乘同除不改变比例
    expect(foldedFrRatio({ center: 3, artifact: 2 })).toBeCloseTo(1.5, 10);
  });

  it('非法比例回退到定案默认值，不产生 NaN/Infinity', () => {
    expect(foldedFrRatio(null)).toBeCloseTo(1.5, 10);
    expect(foldedFrRatio({ center: 0, artifact: 0 })).toBeCloseTo(1.5, 10);
    expect(foldedFrRatio({ center: Number.NaN, artifact: 4 })).toBeCloseTo(1.5, 10);
  });

  it('setFoldedSplit 拒绝非正/非数值输入，保持原比例', () => {
    store().setFoldedSplit({ center: 8, artifact: 2 });
    expect(store().foldedSplit).toEqual({ center: 8, artifact: 2 });

    store().setFoldedSplit({ center: 0, artifact: 2 });
    expect(store().foldedSplit).toEqual({ center: 8, artifact: 2 });

    store().setFoldedSplit({ center: Number.NaN, artifact: 2 });
    expect(store().foldedSplit).toEqual({ center: 8, artifact: 2 });
  });

  it('比例持久化到本地存储（存比例值，不存像素值）', () => {
    store().setFoldedSplit({ center: 7, artifact: 3 });
    const persisted = readRailFold();
    expect(persisted.split).toEqual({ center: 7, artifact: 3 });
  });
});

// ---------------- U-8 ----------------

describe('U-8 比例触地板退化不击穿下限', () => {
  it('两侧地板 + 图标栏 + 双手柄装得下时不退化为抽屉', () => {
    // 56 + 6*2 + 480 + 320 = 868 ≤ 900
    expect(
      foldedNeedsDrawer({
        viewportWidth: 900,
        railIconBarPx: 56,
        handlePx: 6,
        centerMinPx: 480,
        artifactMinPx: 320,
      }),
    ).toBe(false);
  });

  it('装不下时退化为抽屉，而不是把某侧压到地板以下', () => {
    expect(
      foldedNeedsDrawer({
        viewportWidth: 800,
        railIconBarPx: 56,
        handlePx: 6,
        centerMinPx: 480,
        artifactMinPx: 320,
      }),
    ).toBe(true);
  });

  it('折叠态收敛不修改像素宽度，仅切换抽屉降级标志', () => {
    useWorkbenchStore.setState({
      railCollapsed: true,
      railWidth: 260,
      artifactWidth: 420,
      viewportWidth: 1440,
    });
    store().convergeLayout(1440);

    expect(store().railWidth).toBe(260);
    expect(store().artifactWidth).toBe(420);
    expect(store().artifactCollapsed).toBe(false);

    store().convergeLayout(700);
    expect(store().artifactCollapsed).toBe(false);
    // 即便降级，像素宽度仍不得被压到地板以下之外
    const { artifactMinPx } = store().layoutConfig;
    expect(store().artifactWidth).toBeGreaterThanOrEqual(artifactMinPx);
  });

  it('折叠态步进：Step 1 → Step 2 自动折叠，且不误触 Step 3', () => {
    useWorkbenchStore.setState({ step: 1, railCollapsed: false });
    store().setStep(2);
    expect(store().railCollapsed).toBe(false);

    store().setRailCollapsed(false);
    store().setStep(2);
    expect(store().railCollapsed).toBe(false);

    store().setRailCollapsed(false);
    store().setStep(3);
    expect(store().railCollapsed).toBe(false);
  });

  it('手动调整左栏宽度后写入实际收敛值，并持久化到独立存储键', () => {
    store().setRailWidth(300);
    expect(store().railWidth).toBe(300);
    expect(readRailWidth()).toBe(300);

    store().setRailWidth(999);
    expect(store().railWidth).toBe(340);
    expect(readRailWidth()).toBe(340);

    localStorage.setItem('tcm-next.railWidth', 'invalid');
    expect(readRailWidth()).toBeNull();
  });
});

// ---------------- U-9 ----------------

describe('U-9 草稿白名单序列化', () => {
  /** 白名单字段的最小基点；其余字段与白名单无关，故以类型断言补足 */
  const baseline = () =>
    ({
      workflowId: 'wf-1',
      profileId: 'p-1',
      episodeId: 'e-1',
      step: 2,
      profileInput: { name: '张三' },
      anchor: null,
      chiefComplaint: '咳嗽',
      confirmedFacts: {},
      candidateFacts: [],
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      phase: 'idle',
      awaitingState: null,
      assemblyState: 'done',
      assemblyPath: 'A_STATIC_RULE',
      assemblyArchetypes: [],
      currentClinicalContext: null,
      anchorRelation: null,
      generationId: 'gen-1',
    }) as unknown as WorkbenchSnapshotSource;

  it('白名单内字段变化触发写盘判定', () => {
    const prev = baseline();
    expect(hasPersistedChange({ ...prev, step: 3 }, prev)).toBe(true);
    expect(hasPersistedChange({ ...prev, chiefComplaint: '头痛' }, prev)).toBe(true);
    expect(hasPersistedChange({ ...prev, phase: 'awaiting' }, prev)).toBe(true);
  });

  it('瞬态字段变化不触发写盘判定', () => {
    const prev = baseline();
    const transient = {
      thinking: ['a', 'b'],
      agents: { intake: 'run' },
      error: 'oops',
      clarify: { message: 'x' },
      hardStop: { message: 'y' },
      connection: 'connecting',
      lowAckChecked: true,
      consultMessages: [{ messageId: 'm1' }],
      consultState: 'running',
      rightPanelTab: 'consult',
      // R3-2 布局偏好自带独立存储键，不进活跃分析快照白名单
      railCollapsed: true,
      foldedSplit: { center: 7, artifact: 3 },
      railWidth: 300,
      pendingDrafts: [
        {
          workflowId: 'd1', profileId: null, episodeId: null, patientName: '李四',
          chiefComplaint: '头痛', anchorLabel: '', prescriptionName: '', suggestedDoses: null,
          step: 3 as const, updatedAt: 1,
        },
      ],
    };
    expect(hasPersistedChange({ ...prev, ...transient } as unknown as WorkbenchSnapshotSource, prev)).toBe(false);
  });

  it('完全相同状态不触发写盘', () => {
    const prev = baseline();
    expect(hasPersistedChange({ ...prev }, prev)).toBe(false);
  });

  it('落盘快照不含瞬态字段（研析消息、思考流、布局偏好均不入盘）', async () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-snap',
      chiefComplaint: '咳嗽',
      phase: 'awaiting',
      thinking: ['推理中……'],
      agents: { intake: 'run', reasoning: 'run', review: 'wait' },
      error: 'oops',
      connection: 'connecting',
      lowAckChecked: true,
      consultMessages: [
        { messageId: 'm1', role: 'agent', text: '辨析文本', references: [], createdAt: 1 },
      ],
      consultState: 'running',
      rightPanelTab: 'consult',
      railCollapsed: true,
      foldedSplit: { center: 7, artifact: 3 },
      pendingDrafts: [
        {
          workflowId: 'd1', profileId: null, episodeId: null, patientName: '张三',
          chiefComplaint: '头痛', anchorLabel: '', prescriptionName: '', suggestedDoses: null,
          step: 3 as const, updatedAt: 1,
        },
      ],
    });

    await store().saveActiveEncounter();

    const raw = localStorage.getItem('tcm-next.activeEncounter.v1');
    expect(raw, '有内容时必须真实落盘').toBeTruthy();
    const parsed = JSON.parse(raw as string) as Record<string, unknown>;

    for (const forbidden of [
      'thinking', 'agents', 'error', 'connection', 'lowAckChecked',
      'consultMessages', 'consultState', 'rightPanelTab',
      'railCollapsed', 'foldedSplit', 'pendingDrafts',
    ]) {
      expect(Object.keys(parsed), `瞬态字段 ${forbidden} 不得落盘`).not.toContain(forbidden);
    }
    // 且必须真的写入了白名单内容（避免「什么都不写」也能通过）
    expect(parsed.chiefComplaint).toBe('咳嗽');
    expect(parsed.phase).toBe('awaiting');
    expect(parsed.workflowId).toBe('wf-snap');
  });

  it('无内容时不落盘，保持就绪待录入纯净态', async () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-empty',
      // 真正的纯净态：不得混入示例性别/年龄，否则按 T05 合同已属于已录入内容
      profileInput: { name: '', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected' },
      chiefComplaint: '',
      anchor: null,
      confirmedFacts: {},
      candidateFacts: [],
      result: null,
      pendingOperation: null,
      phase: 'idle',
    });
    await store().saveActiveEncounter();
    expect(localStorage.getItem('tcm-next.activeEncounter.v1')).toBeNull();
  });

  // T05 正控：只填写电话/年龄/过敏也必须判为非空现场，导航前严格保存不得跳过
  it.each([
    ['仅年龄', { age: 46 }],
    ['仅过敏史', { allergies: ['青霉素'] }],
    ['仅慢性病史', { chronicDiseases: ['高血压'] }],
  ] as const)('仅单字段输入（%s）也必须落盘，不得当作空现场', async (_label, patch) => {
    useWorkbenchStore.setState({
      workflowId: `wf-single-${_label}`,
      profileInput: {
        name: '', gender: 'unknown', age: '', phone: '',
        chronicDiseases: [] as string[], allergies: [] as string[], surgeryHistory: 'uncollected',
        ...(patch as Partial<{ phone: string; age: number; allergies: string[]; chronicDiseases: string[] }>),
      },
      chiefComplaint: '',
      anchor: null,
      confirmedFacts: {},
      candidateFacts: [],
      result: null,
      pendingOperation: null,
      phase: 'idle',
    });
    expect(snapshotHasContent(snapshotFromState(useWorkbenchStore.getState()))).toBe(true);
    await store().saveActiveEncounter();
    expect(localStorage.getItem('tcm-next.activeEncounter.v1')).toBeTruthy();
  });

  it('仅待续操作引用也必须判为非空现场', () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-pending-operation',
      profileInput: { name: '', gender: 'unknown', age: '', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected' },
      chiefComplaint: '', anchor: null, confirmedFacts: {}, candidateFacts: [], result: null,
      pendingOperation: { kind: 'confirm', commandId: 'c1', workflowId: 'wf-pending-operation', createdAt: 1 }, phase: 'idle',
    });
    expect(snapshotHasContent(snapshotFromState(useWorkbenchStore.getState()))).toBe(true);
  });
});

// ---------------- U-10 ----------------

describe('U-10 后端草稿对账不覆盖本地完整审核产物', () => {
  it('后端旧草稿缺少三色字段时保留本地 review 与方剂', () => {
    useWorkbenchStore.setState({
      workflowId: 'wf-merge',
      profileInput: { name: '张三', gender: 'male', age: 38, phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'none' },
      chiefComplaint: '咳嗽',
      step: 3,
      phase: 'awaiting',
      review: {
        decision: 'pass',
        band: 'green',
        opinion: '本地完整审核意见',
        classical_note: '经典依据',
        modern_note: '现代依据',
        review_action: 'none',
      } as never,
      result: {
        inference: { prescription_name: '本地方剂', herbs: [] },
        review: {
          decision: 'pass',
          band: 'green',
          opinion: '本地完整审核意见',
          classical_note: '经典依据',
          modern_note: '现代依据',
        },
      } as never,
    });

    store().applyBackendDraft({
      draft_id: 'draft-merge',
      profile_id: 'p-1',
      episode_id: 'e-1',
      workflow_id: 'wf-merge',
      schema_version: '1',
      status: 'pending',
      state_version: 2,
      saved_at: Date.now(),
      awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
      generation_id: 'gen-merge',
      facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] },
      inference: {},
      review: { decision: 'pass', band: null, opinion: '', classical_note: null },
    } as never);

    expect(store().step).toBe(3);
    expect(store().review?.band).toBe('green');
    expect(store().review?.opinion).toBe('本地完整审核意见');
    expect(store().review?.classical_note).toBe('经典依据');
    expect(store().result?.inference?.prescription_name).toBe('本地方剂');
  });
});

describe('U-11 恢复过程不触发网络请求', () => {
  it('restoreActiveEncounter 全程零 fetch', () => {
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    try {
      localStorage.setItem(
        'tcm-next.activeEncounter.v1',
        JSON.stringify({
          schemaVersion: 1,
          savedAt: Date.now(),
          workflowId: 'wf-restore',
          profileId: 'p-1',
          episodeId: 'e-1',
          step: 3,
          profileInput: { name: '张三', gender: 'male', age: 38, phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'none' },
          anchor: null,
          chiefComplaint: '咳嗽',
          confirmedFacts: {},
          candidateFacts: [],
          result: null,
          review: null,
          decision: null,
          confirmMeta: null,
          phase: 'awaiting',
          awaitingState: 'AWAITING_OPERATOR_CONFIRMATION',
          assemblyState: 'done',
          assemblyPath: 'A_STATIC_RULE',
          assemblyArchetypes: [],
          currentClinicalContext: null,
          anchorRelation: null,
          generationId: null,
        }),
      );

      const ok = store().restoreActiveEncounter();
      expect(ok).toBe(true);
      expect(store().step).toBe(3);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('无快照时返回 false 且不抛错', () => {
    expect(store().restoreActiveEncounter()).toBe(false);
  });

  it('损坏快照安全回退，不整树崩溃', () => {
    localStorage.setItem('tcm-next.activeEncounter.v1', '{不是合法 JSON');
    expect(() => store().restoreActiveEncounter()).not.toThrow();
    expect(store().restoreActiveEncounter()).toBe(false);
  });

  it('多标签页不同 workflowId 的活跃快照分区保存与定向恢复（F-1 闭环）', async () => {
    // 标签页 A：保存张三快照
    store().reset();
    store().setProfileInput({ name: '张三', gender: 'male', age: 35 });
    useWorkbenchStore.setState({
      workflowId: 'wf-tab-A',
      chiefComplaint: '恶寒发热',
      step: 2,
    });
    await store().saveActiveEncounter();

    // 标签页 B：保存李四快照
    useWorkbenchStore.setState({
      workflowId: 'wf-tab-B',
      chiefComplaint: '反复头痛',
      step: 1,
    });
    store().setProfileInput({ name: '李四', gender: 'female', age: 28 });
    await store().saveActiveEncounter();
    await store().saveActiveEncounter();

    // 验证各自的分区存储槽位均完整存在且未被冲刷
    expect(localStorage.getItem('tcm-next.activeEncounter.v1.wf-tab-A')).toContain('张三');
    expect(localStorage.getItem('tcm-next.activeEncounter.v1.wf-tab-B')).toContain('李四');

    // 定向恢复 A 标签页快照
    useWorkbenchStore.setState({ workflowId: 'wf-tab-A' });
    expect(store().restoreActiveEncounter()).toBe(true);
    expect(store().profileInput?.name).toBe('张三');
    expect(store().chiefComplaint).toBe('恶寒发热');

    // 定向恢复 B 标签页快照
    useWorkbenchStore.setState({ workflowId: 'wf-tab-B' });
    expect(store().restoreActiveEncounter()).toBe(true);
    expect(store().profileInput?.name).toBe('李四');
    expect(store().chiefComplaint).toBe('反复头痛');
  });

  it('刷新恢复已落盘的 running 快照：保留当前工作流和事实，按钮恢复可操作态', async () => {
    store().reset();
    useWorkbenchStore.setState({
      workflowId: 'wf-mu9yfsqh-b5p8bf',
      step: 3,
      phase: 'running',
      chiefComplaint: '入睡困难，彻夜不眠',
      profileInput: { name: '应吉', gender: 'female', age: 44, phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'none' },
    });
    await store().saveActiveEncounter();
    const saved = localStorage.getItem('tcm-next.activeEncounter.v1');
    expect(saved).toBeTruthy();
    expect(JSON.parse(saved as string).phase).toBe('running');

    useWorkbenchStore.setState({ phase: 'closed', step: 1, chiefComplaint: '' });
    expect(store().restoreActiveEncounter()).toBe(true);
    expect(store().workflowId).toBe('wf-mu9yfsqh-b5p8bf');
    expect(store().step).toBe(3);
    expect(store().chiefComplaint).toBe('入睡困难，彻夜不眠');
    expect(store().phase).toBe('idle');
    expect(store().result).toBeNull();
    expect(snapshotToStatePatch(JSON.parse(saved as string)).phase).toBe('idle');
  });

  it('本地存储不可用时 readRailFold 回退默认态', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    try {
      const fold = readRailFold();
      expect(fold.collapsed).toBe(false);
      expect(fold.split).toEqual({ center: 6, artifact: 4 });
    } finally {
      spy.mockRestore();
    }
  });
});
