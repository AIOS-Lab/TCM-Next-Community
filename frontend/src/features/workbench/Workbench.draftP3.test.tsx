// P3 链 B（工作台挂载对账）专项：合同 C3.5 §3.4 链 B + §8 T08-9（链 B 一遍）。
// 只验证「纯读 → 判定 → POST 前捕获 scope → 显式恢复 → A10」这一条路径的状态落点。
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import Workbench from './Workbench';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const mocks = vi.hoisted(() => ({ inspectDraft: vi.fn(), restoreDraftExplicit: vi.fn() }));
vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return {
    ...actual,
    inspectDraft: mocks.inspectDraft,
    restoreDraftExplicit: mocks.restoreDraftExplicit,
  };
});
vi.mock('../../api/queries', () => ({
  useClinicalRuntime: () => ({ data: null }),
  toLayoutConfig: (x: unknown) => x,
}));
vi.mock('../../lib/sse', () => ({
  WorkbenchStream: class {
    on() {}
    connect() {}
    close() {}
  },
}));
vi.mock('./sseScope', () => ({ guardStreamScope: vi.fn() }));
vi.mock('./Topbar', () => ({ default: () => null }));
vi.mock('./Statusbar', () => ({ default: () => null }));
vi.mock('./RailLeft', () => ({ default: () => null }));
vi.mock('./CenterMain', () => ({ default: () => null }));
vi.mock('./RightSide', () => ({ default: () => null }));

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

function present() {
  return {
    result: 'inspected',
    schema_version: 'draft_inspect.v1',
    status: 'present',
    receipt: receipt(),
    restorable: true,
    block_reason: null,
    delete_status_known: true,
  };
}

function restored(overrides: Record<string, unknown> = {}) {
  return {
    result: 'restored',
    schema_version: 'draft_restore.v1',
    draft: { draft_id: 'draft-A', state_version: 3 },
    receipt: receipt(),
    hydrated: true,
    session_version: 3,
    ...overrides,
  };
}

let applySpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  mocks.inspectDraft.mockReset();
  mocks.restoreDraftExplicit.mockReset();
  applySpy = vi.fn();
  useWorkbenchStore.setState({
    applyBackendDraft: applySpy as never,
    phase: 'awaiting',
    profileId: 'A',
    episodeId: 'ep-A',
    workflowId: 'wf-A',
    navigationEpoch: 0,
    encounterEpoch: 0,
    draftVerification: null,
    draftRestoreRequested: true,
    encounterNavBusy: false,
    encounterNavError: null,
    lastNavTarget: null,
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('链 B：挂载对账', () => {
  it('刚完成的活分析响应不调用恢复接口', async () => {
    useWorkbenchStore.setState({ draftRestoreRequested: false });
    render(<Workbench />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.inspectDraft).not.toHaveBeenCalled();
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });
  it('挂载后才置为需对账时，链 B 仍必须启动（首屏快照恢复路径）', async () => {
    useWorkbenchStore.setState({ draftRestoreRequested: false });
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockResolvedValue(restored());
    render(<Workbench />);
    expect(mocks.inspectDraft).not.toHaveBeenCalled();

    act(() => { useWorkbenchStore.setState({ draftRestoreRequested: true }); });
    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));
  });

  it('纯净工作台挂载后显式召回仍执行对账，元数据更新不重复恢复', async () => {
    useWorkbenchStore.setState({ phase: 'idle', profileId: null, episodeId: null, workflowId: 'blank' });
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockResolvedValue(restored());
    render(<Workbench />);
    expect(mocks.inspectDraft).not.toHaveBeenCalled();
    act(() => { useWorkbenchStore.setState({ phase: 'awaiting', profileId: 'A', episodeId: 'ep-A', workflowId: 'wf-A', navigationEpoch: 1 }); });
    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));
    act(() => { useWorkbenchStore.setState({ backendDraft: { draftId: 'draft-A', stateVersion: 3, generationId: 'gen-A', savedAt: 1 } }); });
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);
  });
  it('T08-9 链 B 正控：纯读 + 显式恢复，三处版本一致则应用后端草稿', async () => {
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockResolvedValue(restored());
    render(<Workbench />);

    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
    expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1);
    // 请求体逐字段映射（禁止 spread 多带字段）
    const payload = mocks.restoreDraftExplicit.mock.calls[0][0];
    expect(payload).toMatchObject({
      workflowId: 'wf-A',
      profileId: 'A',
      episodeId: 'ep-A',
      expectedDraftId: 'draft-A',
      expectedStateVersion: 3,
      expectedGenerationId: 'gen-A',
    });
  });

  it('复诊草稿有独立 workflow 时，恢复必须使用回执范围而不是来源首诊 workflow', async () => {
    const followUpReceipt = {
      ...receipt(),
      scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-follow' },
    };
    mocks.inspectDraft.mockResolvedValue({ ...present(), receipt: followUpReceipt });
    mocks.restoreDraftExplicit.mockResolvedValue(restored({ receipt: followUpReceipt }));
    render(<Workbench />);

    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));
    expect(mocks.restoreDraftExplicit.mock.calls[0][0]).toMatchObject({
      workflowId: 'wf-follow',
      profileId: 'A',
      episodeId: 'ep-A',
    });
  });

  it('T08-9 链 B 反例：版本未对齐 → 待核验且不应用', async () => {
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockResolvedValue(restored({ session_version: 4 }));
    render(<Workbench />);

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('unverifiable_response'),
    );
    expect(applySpy).not.toHaveBeenCalled();
  });

  it('T08-7 链 B 反例：会话非纯净 → 待核验且不应用', async () => {
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockResolvedValue({
      result: 'state_conflict',
      error: { code: 'session_not_pristine' },
    });
    render(<Workbench />);

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('session_not_pristine'),
    );
    expect(applySpy).not.toHaveBeenCalled();
  });

  it('A2 序 3：纯读 absent 时清空旧提示条且不发起恢复', async () => {
    useWorkbenchStore.setState({ draftVerification: { code: 'draft_read_failed', draftId: null, at: 1 } });
    mocks.inspectDraft.mockResolvedValue({
      result: 'inspected',
      schema_version: 'draft_inspect.v1',
      status: 'absent',
      receipt: null,
      restorable: false,
      block_reason: null,
    });
    render(<Workbench />);

    await waitFor(() => expect(useWorkbenchStore.getState().draftVerification).toBeNull());
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });

  it('T08-2 链 B 反例：POST 在途期间导航代次变化，迟到结果整体丢弃', async () => {
    let resolveRestore!: (v: unknown) => void;
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockImplementation(
      () => new Promise((resolve) => { resolveRestore = resolve; }),
    );
    render(<Workbench />);
    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));

    // 模拟操作者在恢复在途期间切人（导航代次推进）
    useWorkbenchStore.setState({ navigationEpoch: 99, profileId: 'B', episodeId: 'ep-B' });
    resolveRestore(restored());

    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));
    // 迟到结果既不得应用草稿，也不得写待核验
    expect(applySpy).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
    expect(useWorkbenchStore.getState().profileId).toBe('B');
  });

  it('T08-2 链 B 反例：POST 在途期间导航代次变化，迟到的失败结果同样不得写提示条', async () => {
    let resolveRestore!: (v: unknown) => void;
    mocks.inspectDraft.mockResolvedValue(present());
    mocks.restoreDraftExplicit.mockImplementation(
      () => new Promise((resolve) => { resolveRestore = resolve; }),
    );
    render(<Workbench />);
    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));

    useWorkbenchStore.setState({ navigationEpoch: 99, profileId: 'B', episodeId: 'ep-B' });
    resolveRestore({ result: 'state_conflict', error: { code: 'session_not_pristine' } });

    await waitFor(() => expect(mocks.restoreDraftExplicit).toHaveBeenCalledTimes(1));
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
  });

  it('反例：不可验证响应（raw）写待核验且不发起恢复', async () => {
    mocks.inspectDraft.mockResolvedValue({ result: 'unverifiable_response', error: { code: 'unverifiable_response' } });
    render(<Workbench />);

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('unverifiable_response'),
    );
    expect(mocks.restoreDraftExplicit).not.toHaveBeenCalled();
  });
});
