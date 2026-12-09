// P3 前端组件层（合同 C3.5 §3.4 / §8：T08-7 / T08-9 / T08-10）
// 波次二改写（重构计划 §3.2 / §8.3）：选人只触发「纯读扫描」填充显式入口，绝不自动恢复；
// 恢复一律由操作者点击「载入分析」（restore-draft-entry）显式发起。四码判据与迟到隔离不变。
// 只证明「结果形态 → 可见状态」与「按钮只重跑纯读」，不冒充真实浏览器旅程。
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RailLeft from './RailLeft';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  inspectDraft: vi.fn(),
  restoreDraftExplicit: vi.fn(),
  listRecords: vi.fn(),
}));
vi.mock('../../store/useWorkbenchStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/useWorkbenchStore')>();
  return { ...actual, listProfileEncounterRecords: mocks.listRecords };
});
// 扫描源改为 useEpisodes（数据驱动）；apiGet 仅作残余兼容。
const data = vi.hoisted(() => ({ episodes: [{ episode_id: 'ep-A' }] as Array<{ episode_id: string }> }));
vi.mock('../../lib/client', () => ({ apiGet: mocks.apiGet, apiGetChecked: mocks.apiGet }));
vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return {
    ...actual,
    inspectDraft: mocks.inspectDraft,
    restoreDraftExplicit: mocks.restoreDraftExplicit,
  };
});
vi.mock('../../api/queries', () => ({
  useProfiles: () => ({
    data: [
      { profile_id: 'A', name: '甲', gender: 'male', age: 40, version: null },
      { profile_id: 'B', name: '乙', gender: 'female', age: 35 },
    ],
    refetch: vi.fn(),
    isError: false,
  }),
  useEpisodes: () => ({ data: data.episodes, refetch: vi.fn() }),
}));
vi.mock('./SecondaryDrawer', () => ({ default: () => null }));

function receipt() {
  return {
    schema_version: 'draft_receipt.v1',
    draft_id: 'draft-A',
    state_version: 3,
    generation_id: 'gen-A',
    saved_at: 1,
    status: 'awaiting_operator_confirmation',
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    review_status: 'pending',
    scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-A' },
  };
}

it('列表档案版本为空时立即打开删除确认卡，不显示建档刷新失败', async () => {
  render(<RailLeft />);
  selectPatient('甲');
  await waitFor(() => expect(screen.getByTestId('profile-drawer').querySelector('h2')?.textContent).toBe('甲'));
  fireEvent.click(screen.getByRole('button', { name: '删除整份档案' }));
  expect(await screen.findByRole('dialog', { name: '删除档案确认' })).toBeTruthy();
  expect(screen.getByTestId('delete-summary-name').textContent).toBe('甲');
  expect(screen.queryByText(/档案已创建，但列表刷新失败/)).toBeNull();
});

function present() {
  return {
    result: 'inspected',
    schema_version: 'draft_inspect.v1',
    status: 'present',
    scope: { profile_id: 'A', episode_id: 'ep-A' },
    draft: { draft_id: 'draft-A' },
    receipt: receipt(),
    restorable: true,
    block_reason: null,
    delete_status_known: true,
  };
}

beforeEach(() => {
  useWorkbenchStore.setState({ leftSections: { profileOpen: true, catalogOpen: false } });
  localStorage.clear();
  data.episodes = [{ episode_id: 'ep-A' }];
  mocks.listRecords.mockReset();
  mocks.listRecords.mockResolvedValue({ records: [] });
  mocks.apiGet.mockReset();
  mocks.inspectDraft.mockReset();
  mocks.restoreDraftExplicit.mockReset();
  mocks.apiGet.mockResolvedValue([{ episode_id: 'ep-A' }]);
  mocks.inspectDraft.mockResolvedValue(present());
  useWorkbenchStore.setState({
    railCollapsed: false,
    recordSelection: null,
    recordSelectionNotice: null,
    profileId: null,
    episodeId: null,
    step: 1,
    phase: 'idle',
    result: null,
    anchor: null,
    chiefComplaint: '',
    confirmedFacts: {},
    temporaryDrafts: [],
    encounterNavBusy: false,
    draftVerification: null,
    backendDraft: null,
    encounterContext: { kind: 'first_visit', workflowId: 'initial' },
    workflowId: 'initial',
    profileInput: {
      ...useWorkbenchStore.getState().profileInput,
      name: '',
      gender: 'male',
      age: 38,
      phone: '',
    },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** 选人＝查看引用：只触发纯读扫描，绝不自动恢复。 */
function selectPatient(name: string) {
  fireEvent.click(screen.getByText(name));
}

/** 选中档案后，草稿默认收在行内；显式打开该行下拉栏才呈现载入入口。 */
async function expandSelectedDrafts() {
  expect(await screen.findByTestId('profile-drawer')).toBeTruthy();
}

/** 重新打开档案弹层并点击第一条「载入分析」显式入口，发起一次显式恢复。 */
async function resumeFirstEntry() {
  await expandSelectedDrafts();
  const entry = await screen.findByTestId('restore-draft-entry');
  fireEvent.click(entry);
}

it('普通本机草稿确认删除后调用单条删除', async () => {
  mocks.listRecords.mockResolvedValue({ records: [{ workflowId: 'saved-A', source: 'local', closed: false, snapshot: { workflowId: 'saved-A', profileId: 'A', chiefComplaint: '草稿内容', savedAt: 1 } }] });
  const original = useWorkbenchStore.getState().deleteLocalDraft;
  const remove = vi.fn().mockResolvedValue({ ok: true });
  useWorkbenchStore.setState({ deleteLocalDraft: remove });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    render(<RailLeft />);
    selectPatient('甲');
      await expandSelectedDrafts();
    fireEvent.click(screen.getByRole('button', { name: /删除此条草稿：草稿内容/ }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('saved-A'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /删除此条草稿：草稿内容/ })).toBeNull());
  } finally { useWorkbenchStore.setState({ deleteLocalDraft: original }); }
});

it('档案抽屉挂载于 body 并在侧栏右侧定位，Escape 关闭', async () => {
  render(<RailLeft />);
  const anchor = screen.getByTestId('rail-left');
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({ right: 220, top: 100, height: 600 } as DOMRect);
  selectPatient('甲');
  const drawer = await screen.findByTestId('profile-drawer');
  expect(screen.getByTestId('profile-drawer').parentElement).toBe(document.body);
  expect(drawer.style.left).toBe('226px');
  expect(drawer.style.top).toBe('100px');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('profile-drawer')).toBeNull();
});

describe('P3 待核验与「重新查看」', () => {
  it('跨分析归属冲突保留原回执并明确阻断', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({ result: 'state_conflict', error: { code: 'draft_ownership_conflict' } });
    render(<RailLeft />);
    selectPatient('甲');
    // 浏览阶段零恢复
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
    await resumeFirstEntry();
    await waitFor(() => expect(useWorkbenchStore.getState().draftVerification?.code).toBe('draft_ownership_conflict'));
    expect(screen.getByTestId('draft-verification').textContent).toContain('另一次分析');
    expect(useWorkbenchStore.getState().backendDraft).toBeNull();
    expect(mocks.restoreDraftExplicit.mock.calls[0][0].expectedDraftId).toBe('draft-A');
  });
  it('T08-7：会话非纯净 → 待核验、不写后端草稿、不重发恢复', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'state_conflict',
      error: { code: 'session_not_pristine' },
      actual_state: 'AWAITING_OPERATOR_CONFIRMATION',
      actual_version: 5,
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('session_not_pristine'),
    );
    const bar = screen.getByTestId('draft-verification');
    expect(bar.textContent).toContain('待核验');
    expect(useWorkbenchStore.getState().backendDraft).toBeNull();
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);
  });

  it('T08-9：版本未对齐 → 待核验且不应用后端草稿', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'restored',
      schema_version: 'draft_restore.v1',
      draft: { draft_id: 'draft-A', state_version: 3, chief_complaint: '甲诉求' },
      receipt: receipt(),
      hydrated: true,
      session_version: 4, // 与回执 3 不一致
      session_state: 'AWAITING_OPERATOR_CONFIRMATION',
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('unverifiable_response'),
    );
    expect(screen.getByTestId('draft-verification').textContent).toContain('待核验');
    expect(useWorkbenchStore.getState().backendDraft).toBeNull();
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('');
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);
  });

  it('T08-10 正控：四码之一（draft_receipt_mismatch）显示「重新查看」，点击只重跑纯读', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'state_conflict',
      error: { code: 'draft_receipt_mismatch' },
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();
    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('draft_receipt_mismatch'),
    );
    // 成功前提：提示条存在，且确实含待核验
    expect(screen.getByTestId('draft-verification').textContent).toContain('待核验');
    const before = mocks.inspectDraft.mock.calls.length;
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('重新查看'));
    await waitFor(() => expect(mocks.inspectDraft.mock.calls.length).toBe(before + 1));
    // 只重跑纯读，不自动重发 restore
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);
  });

  it('T08-10 反例：集合外码（draft_scope_mismatch）不渲染「重新查看」', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'persistence_failed',
      error: { code: 'draft_scope_mismatch' },
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();
    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('draft_scope_mismatch'),
    );
    // 先确立成功前提：提示条已渲染
    expect(screen.getByTestId('draft-verification').textContent).toContain('待核验');
    expect(screen.queryByText('重新查看')).toBeNull();
  });

  it('T08-2 链 A 反例：POST 在途期间切人，迟到恢复结果不得回填', async () => {
    let resolveRestore!: (v: unknown) => void;
    mocks.restoreDraftExplicit.mockImplementation(
      () => new Promise((resolve) => { resolveRestore = resolve; }),
    );
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();
    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));

    // 恢复在途期间操作者经统一导航切到乙（真实 select_profile，bump navigationEpoch）；
    // 先确立异步导航成功，再释放旧响应。
    await act(async () => {
      await useWorkbenchStore.getState().requestEncounter({ kind: 'select_profile', profileId: 'B' });
    });
    await waitFor(() => expect(useWorkbenchStore.getState().profileId).toBe('B'));
    const before = {
      profileId: useWorkbenchStore.getState().profileId,
      episodeId: useWorkbenchStore.getState().episodeId,
      navigationEpoch: useWorkbenchStore.getState().navigationEpoch,
    };
    await act(async () => {
      resolveRestore({
        result: 'restored',
        schema_version: 'draft_restore.v1',
        draft: { draft_id: 'draft-A', state_version: 3, chief_complaint: '甲诉求' },
        receipt: receipt(),
        hydrated: true,
        session_version: 3,
      });
    });

    // 迟到结果既不得写后端草稿，也不得写「待核验」污染乙
    expect(useWorkbenchStore.getState().backendDraft).toBeNull();
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
    expect({
      profileId: useWorkbenchStore.getState().profileId,
      episodeId: useWorkbenchStore.getState().episodeId,
      navigationEpoch: useWorkbenchStore.getState().navigationEpoch,
    }).toEqual(before);
  });

  it('T08-5：两条可载入条目浏览零恢复，点击首条仅触发一次', async () => {
    data.episodes = [{ episode_id: 'ep-1' }, { episode_id: 'ep-2' }];
    mocks.inspectDraft.mockImplementation((pid: string, eid: string) =>
      Promise.resolve({
        result: 'inspected',
        schema_version: 'draft_inspect.v1',
        status: 'present',
        receipt: {
          ...receipt(),
          draft_id: `draft-${eid}`,
          scope: { profile_id: pid, episode_id: eid, workflow_id: 'wf-A' },
        },
        restorable: true,
        block_reason: null,
        delete_status_known: true,
      }),
    );
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'state_conflict',
      error: { code: 'session_not_pristine' },
    });

    render(<RailLeft />);
    selectPatient('甲');

    // 纯读扫描两条，浏览阶段绝不自动恢复
    await waitFor(() => expect(mocks.inspectDraft).toHaveBeenCalledTimes(2));
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();

    // 货架按病程列表顺序呈现（ep-1 在前）；点击首条只发起一次显式恢复
    await expandSelectedDrafts();
    const entries = await screen.findAllByTestId('restore-draft-entry');
    expect(entries).toHaveLength(2);
    fireEvent.click(entries[0]);
    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));
    expect(mocks.restoreDraftExplicit.mock.calls[0][0].expectedDraftId).toBe('draft-ep-1');
  });

  it('正常恢复成功时不出现待核验提示条', async () => {
    // A4 后点击档案行会经统一导航建立新的工作面身份；恢复响应必须回显
    // 当前工作流，否则 store 的归属校验会（正确地）拒绝跨现场写入。
    mocks.restoreDraftExplicit.mockImplementation(() => {
      const workflowId = useWorkbenchStore.getState().workflowId;
      const base = receipt();
      return Promise.resolve({
        result: 'restored',
        schema_version: 'draft_restore.v1',
        draft: { draft_id: 'draft-A', state_version: 3, chief_complaint: '甲诉求', workflow_id: workflowId, profile_id: 'A', episode_id: 'ep-A', generation_id: 'gen-A', saved_at: 1, awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION' },
        receipt: { ...base, scope: { ...base.scope, workflow_id: workflowId } },
        hydrated: true,
        session_version: 3,
        session_state: 'AWAITING_OPERATOR_CONFIRMATION',
        workflow_id: workflowId,
      });
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();
    await waitFor(() =>
      expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-A'),
    );
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
    expect(screen.queryByTestId('draft-verification')).toBeNull();
  });

  it('T08-5：可载入条目渲染为显式入口，浏览不触发恢复', async () => {
    mocks.restoreDraftExplicit.mockResolvedValue({ result: 'state_conflict', error: { code: 'session_not_pristine' } });
    render(<RailLeft />);
    selectPatient('甲');
    // 浏览阶段零恢复；展开行内草稿下拉栏才看到显式入口（条目本身不触发任何恢复）
    await expandSelectedDrafts();
    await waitFor(() => expect(screen.getByTestId('restore-draft-entry')).toBeTruthy());
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
    // 点显式条目发起一次恢复
    fireEvent.click(screen.getByTestId('restore-draft-entry'));
    await waitFor(() =>
      expect(mocks.restoreDraftExplicit.mock.calls.length).toBe(1),
    );
  });

  it('缺陷 B：秒级 saved_at 正确换算为当年日期（不显示 1970），且恢复传草稿原 workflow_id', async () => {
    const secTimestamp = Math.floor(new Date(2026, 10, 28, 10, 0, 0).getTime() / 1000);
    mocks.inspectDraft.mockResolvedValue({
      ...present(),
      receipt: { ...receipt(), saved_at: secTimestamp },
      draft: {
        draft_id: 'draft-A',
        chief_complaint: '失眠多梦',
        inference: { prescription_name: '酸枣仁汤', suggested_doses: 5 },
      },
    });
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'restored',
      schema_version: 'draft_restore.v1',
      draft: {
        draft_id: 'draft-A',
        state_version: 3,
        chief_complaint: '失眠多梦',
        workflow_id: 'wf-A',
        profile_id: 'A',
        episode_id: 'ep-A',
        generation_id: 'gen-A',
        saved_at: secTimestamp,
        awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
        inference: { prescription_name: '酸枣仁汤' },
        review: { decision: 'pass' },
        facts: { observed: {}, denied: {}, unknown: {}, unobserved: [] },
      },
      receipt: { ...receipt(), saved_at: secTimestamp },
      hydrated: true,
      session_version: 3,
      session_state: 'AWAITING_OPERATOR_CONFIRMATION',
      workflow_id: 'wf-A',
    });

    render(<RailLeft />);
    selectPatient('甲');
    await expandSelectedDrafts();
    const shelf = await screen.findByTestId('profile-drawer');
    expect(shelf.textContent).toContain('2026');
    expect(shelf.textContent).not.toContain('1970');
    expect(shelf.textContent).toContain('待确认');
    expect(shelf.textContent).not.toContain('已保存分析');

    fireEvent.click(screen.getByTestId('restore-draft-entry'));
    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));
    expect(mocks.restoreDraftExplicit.mock.calls[0][0].workflowId).toBe('wf-A');
    await waitFor(() => expect(useWorkbenchStore.getState().workflowId).toBe('wf-A'));
    expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-A');
    expect(useWorkbenchStore.getState().recordSelection).toBeNull();
  });

  it('缺陷 B：receipt.scope.workflow_id 缺失时按归属异常拦截，不伪造 workflowId', async () => {
    mocks.inspectDraft.mockResolvedValue({
      ...present(),
      receipt: { ...receipt(), scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: null } },
    });
    render(<RailLeft />);
    selectPatient('甲');
    await resumeFirstEntry();
    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('draft_ownership_conflict'),
    );
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });

  it('点击本地待确认草稿项走统一恢复链路，不落入只读 recordSelection', async () => {
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', schema_version: 'draft_inspect.v1', status: 'absent', restorable: false });
    const recallSpy = vi.fn().mockResolvedValue(true);
    const originalRecall = useWorkbenchStore.getState().recallPendingDraft;
    useWorkbenchStore.setState({
      profileId: 'A',
      pendingDrafts: [{
        workflowId: 'wf-local-1',
        profileId: 'A',
        episodeId: null,
        patientName: '甲',
        chiefComplaint: '局部草稿',
        anchorLabel: '',
        prescriptionName: '桂枝汤',
        suggestedDoses: 3,
        step: 3,
        updatedAt: Date.now(),
      }],
      recallPendingDraft: recallSpy,
    });
    try {
      render(<RailLeft />);
      selectPatient('甲');
      await expandSelectedDrafts();
      fireEvent.click(await screen.findByTestId('pending-draft-recall'));
      await waitFor(() => expect(recallSpy).toHaveBeenCalledWith('wf-local-1'));
      expect(useWorkbenchStore.getState().recordSelection).toBeNull();
    } finally {
      useWorkbenchStore.setState({ recallPendingDraft: originalRecall });
    }
  });
});
