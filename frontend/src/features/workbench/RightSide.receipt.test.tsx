// P3 保存主从与回执（合同 C3.5 §4 / §8 T06-1、T06-2）组件层断言：
// accepted 且回执可校验 → 显示「已保存为草稿」；
// accepted 但缺回执 → 不显示已保存、不写 backendDraft、落待核验（不宣称未落盘）。
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RightSide from './RightSide';
import { snapshotFromState, snapshotToStatePatch, useWorkbenchStore } from '../../store/useWorkbenchStore';

const mocks = vi.hoisted(() => ({ saveDraft: vi.fn(), inspectDraft: vi.fn(), discardCommand: vi.fn() }));
vi.mock('../../api/drafts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/drafts')>();
  return { ...actual, ...mocks };
});
vi.mock('../../api/commands', () => ({ confirmCommand: vi.fn() }));
vi.mock('../../api/feedback', () => ({ getEpisodeHistorySummary: vi.fn() }));
vi.mock('./ConsultPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ConsultPanel')>();
  return { ...actual, default: () => null };
});

function receipt() {
  return {
    schema_version: 'draft_receipt.v1',
    draft_id: 'draft-A',
    state_version: 4,
    generation_id: 'gen-A',
    saved_at: 1790000000,
    status: 'awaiting_operator_confirmation',
    awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
    review_status: 'pending',
    scope: { profile_id: 'A', episode_id: 'ep-A', workflow_id: 'wf-A' },
  };
}

beforeEach(() => {
  localStorage.clear();
  mocks.saveDraft.mockReset();
  mocks.inspectDraft.mockReset();
  mocks.discardCommand.mockReset();
  useWorkbenchStore.setState({
    workflowId: 'wf-A',
    profileId: 'A',
    episodeId: 'ep-A',
    phase: 'awaiting',
    decision: 'pass',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 3 },
    generationId: 'gen-A',
    backendDraft: null,
    draftNotice: null,
    draftOp: 'idle',
    draftVerification: null,
    rightPanelTab: 'prescription',
    artifactCollapsed: false,
    review: { review_status: 'completed' } as never,
    result: {
      inference: {
        prescription_name: '桂枝汤',
        syndrome: '太阳中风',
        treatment: '解肌发表',
        herbs: [{ herb: '桂枝', dose_g: 9 }],
        suggested_doses: 3,
        dose_rationale: '常规',
      },
      review: {},
      fact_source: 'ledger',
      awaiting_state: 'AWAITING_OPERATOR_CONFIRMATION',
      context_envelope: {},
    } as never,
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function clickSave() {
  render(<RightSide />);
  const btn = await screen.findByTestId('action-save-draft');
  fireEvent.click(btn);
}

describe('弃用草稿回执归属', () => {
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    useWorkbenchStore.setState({ backendDraft: { draftId: 'draft-A', stateVersion: 4, savedAt: 1, generationId: 'gen-A' } });
  });

  it('相同 scope 与身份的回执发送原三元组', async () => {
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: receipt() });
    mocks.discardCommand.mockResolvedValue({ result: 'discarded' });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(mocks.discardCommand).toHaveBeenCalledWith(expect.objectContaining({
      workflowId: 'wf-A', profileId: 'A', episodeId: 'ep-A', expectedDraftId: 'draft-A', expectedVersion: 4, generationId: 'gen-A',
    })));
  });

  it.each(['profile_id', 'episode_id', 'workflow_id'] as const)('回执 %s 不一致时不弃用', async (key) => {
    const r = receipt();
    r.scope[key] = 'other';
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: r });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('无法核验'));
    expect(mocks.discardCommand).not.toHaveBeenCalled();
  });

  it('模拟快照恢复后旧回执必须重新纯读核验', async () => {
    const snapshot = snapshotFromState(useWorkbenchStore.getState());
    useWorkbenchStore.setState({ backendDraft: null });
    useWorkbenchStore.setState(snapshotToStatePatch(JSON.parse(JSON.stringify(snapshot))));
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: receipt() });
    mocks.discardCommand.mockResolvedValue({ result: 'discarded' });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(mocks.discardCommand).toHaveBeenCalledTimes(1));
    expect(mocks.inspectDraft).toHaveBeenCalledWith('A', 'ep-A');
  });

  it('请求在途时草稿被并发替换不得应用迟到结果', async () => {
    let resolve!: (value: unknown) => void;
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: receipt() });
    mocks.discardCommand.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(mocks.discardCommand).toHaveBeenCalledTimes(1));
    act(() => useWorkbenchStore.setState({ backendDraft: { draftId: 'draft-new', stateVersion: 5, savedAt: 2, generationId: 'gen-new' } }));
    await act(async () => resolve({ result: 'discarded' }));
    expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-new');
    expect(useWorkbenchStore.getState().result).not.toBeNull();
  });

  it('旧草稿空代次原样发送且不猜测', async () => {
    useWorkbenchStore.setState({ backendDraft: { draftId: 'draft-A', stateVersion: 4, savedAt: 1, generationId: null } });
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: { ...receipt(), generation_id: null } });
    mocks.discardCommand.mockResolvedValue({ result: 'discarded' });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(mocks.discardCommand).toHaveBeenCalledWith(expect.objectContaining({ expectedDraftId: 'draft-A', generationId: null })));
  });

  it.each(['draft_id', 'state_version', 'generation_id'] as const)('草稿身份 %s 不一致时阻断弃用', async (key) => {
    const changed = { ...receipt(), [key]: key === 'state_version' ? 5 : 'other' };
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: changed });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('无法核验'));
    expect(mocks.discardCommand).not.toHaveBeenCalled();
  });

  it('A 到 B 再回 A 后迟到回执不得发起弃用', async () => {
    let resolve!: (value: unknown) => void;
    mocks.inspectDraft.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    const epoch = useWorkbenchStore.getState().navigationEpoch;
    act(() => useWorkbenchStore.setState({ profileId: 'B', navigationEpoch: epoch + 1 }));
    act(() => useWorkbenchStore.setState({ profileId: 'A', navigationEpoch: epoch + 2 }));
    await act(async () => resolve({ result: 'inspected', status: 'present', receipt: receipt() }));
    expect(mocks.discardCommand).not.toHaveBeenCalled();
  });

  it('缺少本地回执时不发送弃用', async () => {
    useWorkbenchStore.setState({ backendDraft: null, draftOp: 'failed' });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toContain('缺少可核验'));
    expect(mocks.discardCommand).not.toHaveBeenCalled();
  });
});

describe('保存草稿回执（T06-1 / T06-2）', () => {
  it('T06-1 正控：accepted 且回执可校验 → 显示已保存并写 backendDraft', async () => {
    mocks.saveDraft.mockResolvedValue({
      result: 'accepted',
      state: 'AWAITING_OPERATOR_CONFIRMATION',
      version: 4,
      receipt: receipt(),
    });
    await clickSave();

    await waitFor(() => expect(screen.getByTestId('draft-saved-notice')).toBeTruthy());
    const notice = useWorkbenchStore.getState().draftNotice ?? '';
    expect(notice).toContain('已保存为草稿');
    const backend = useWorkbenchStore.getState().backendDraft;
    expect(backend?.draftId).toBe('draft-A');
    expect(backend?.stateVersion).toBe(4);
    expect(useWorkbenchStore.getState().draftVerification).toBeNull();
  });

  it('T06-2 反例：accepted 缺回执 → 不显示已保存、backendDraft 不变、落待核验', async () => {
    useWorkbenchStore.setState({
      backendDraft: { draftId: 'draft-old', stateVersion: 2, savedAt: 1, generationId: 'gen-old' },
    });
    mocks.saveDraft.mockResolvedValue({ result: 'accepted', version: 4 });
    await clickSave();

    await waitFor(() =>
      expect(useWorkbenchStore.getState().draftVerification?.code).toBe('unverifiable_response'),
    );
    expect(screen.queryByTestId('draft-saved-notice')).toBeNull();
    expect(useWorkbenchStore.getState().draftNotice).toBeNull();
    // 保持原值，不宣称未落盘、不改写为旧值也不清空
    expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-old');
  });

  it('T06-1 反例：save 返回 503 时不显示已保存且 backendDraft 保持原值', async () => {
    useWorkbenchStore.setState({
      backendDraft: { draftId: 'draft-old', stateVersion: 2, savedAt: 1, generationId: 'gen-old' },
    });
    mocks.saveDraft.mockResolvedValue({
      result: 'persistence_failed',
      error: { code: 'draft_read_failed' },
    });
    await clickSave();

    await waitFor(() => expect(useWorkbenchStore.getState().draftOp).toBe('failed'));
    expect(screen.queryByTestId('draft-saved-notice')).toBeNull();
    expect(useWorkbenchStore.getState().draftNotice).toBeNull();
    expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-old');
  });

  it('RT-D1 反例：保存请求在途切档后，迟到回执不得写入新档案的本地草稿元数据与提示', async () => {
    let resolve!: (value: unknown) => void;
    mocks.saveDraft.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-save-draft'));
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalledTimes(1));
    const epoch = useWorkbenchStore.getState().navigationEpoch;
    // 在途切到档案 B：三元组与导航代次均变化；切档同时清空 A 的结果/草稿现场（与纯状态补丁一致）
    act(() => useWorkbenchStore.setState({
      profileId: 'B', episodeId: 'ep-B', workflowId: 'wf-B', navigationEpoch: epoch + 1,
      result: null, review: null, decision: null, confirmMeta: null, backendDraft: null, generationId: null,
    }));
    await act(async () => resolve({ result: 'accepted', state: 'AWAITING_OPERATOR_CONFIRMATION', version: 4, receipt: receipt() }));
    const st = useWorkbenchStore.getState();
    expect(st.backendDraft).toBeNull();
    expect(st.draftNotice).toBeNull();
    expect(st.draftOp).toBe('idle');
    expect(screen.queryByTestId('draft-saved-notice')).toBeNull();
  });

  it('RT-D1 反例：保存异常在途切档后，迟到失败不得改写新档案现场的提示与保存态', async () => {
    let reject!: (reason: unknown) => void;
    mocks.saveDraft.mockImplementation(() => new Promise((_r, rej) => { reject = rej; }));
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-save-draft'));
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalledTimes(1));
    const epoch = useWorkbenchStore.getState().navigationEpoch;
    act(() => useWorkbenchStore.setState({
      profileId: 'B', episodeId: 'ep-B', workflowId: 'wf-B', navigationEpoch: epoch + 1,
      result: null, review: null, decision: null, confirmMeta: null, backendDraft: null, generationId: null,
    }));
    await act(async () => reject(new Error('network down')));
    const st = useWorkbenchStore.getState();
    expect(st.draftNotice).toBeNull();
    expect(st.draftOp).toBe('idle');
  });
});


describe('封存响应', () => {
  beforeEach(() => useWorkbenchStore.setState({ episodeRounds: [{ workflow_id: 'wf-A', round_index: 1, encounter_type: 'follow_up', sealed: false }], viewRoundIndex: null, encounterContext: { kind: 'none' }, error: null } as never));
  it('保存封存响应不显示成功并标记只读', async () => {
    mocks.saveDraft.mockResolvedValue({ result: 'ENCOUNTER_ALREADY_SEALED', code: 'ENCOUNTER_ALREADY_SEALED' });
    render(<RightSide />);
    fireEvent.click(screen.getByTestId('action-save-draft'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toBe('该分析已归档，无法修改'));
    expect(useWorkbenchStore.getState().episodeRounds[0].sealed).toBe(true);
    expect(screen.queryByTestId('action-confirm')).toBeNull();
    expect(useWorkbenchStore.getState().draftNotice).toBeNull();
  });
  it('弃用封存响应保留草稿并标记只读', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    useWorkbenchStore.setState({ backendDraft: { draftId: 'draft-A', stateVersion: 4, savedAt: 1, generationId: 'gen-A' } });
    mocks.inspectDraft.mockResolvedValue({ result: 'inspected', status: 'present', receipt: receipt() });
    mocks.discardCommand.mockResolvedValue({ result: 'ENCOUNTER_ALREADY_SEALED', code: 'ENCOUNTER_ALREADY_SEALED' });
    render(<RightSide />); fireEvent.click(screen.getByTestId('action-discard'));
    await waitFor(() => expect(useWorkbenchStore.getState().error).toBe('该分析已归档，无法修改'));
    expect(useWorkbenchStore.getState().episodeRounds[0].sealed).toBe(true);
    expect(useWorkbenchStore.getState().backendDraft?.draftId).toBe('draft-A');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });
});

describe('自动保存职责', () => {
  it('挂载待确认结果不重复执行服务端已负责的自动保存', async () => {
    render(<RightSide />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });
});
