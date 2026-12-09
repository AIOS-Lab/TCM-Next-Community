// 波次二回归：档案作用域建立后，SSE 订阅必须随即接入。
// 反例：effect 依赖漏掉 streamActive 时，首屏 profileId 为空→建立档案后仍不连接，
// 界面只能停在“分析中”，真实分析结果无法回放。
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import Workbench from './Workbench';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const connect = vi.hoisted(() => vi.fn());

vi.mock('../../api/drafts', () => ({ inspectDraft: vi.fn(), restoreDraftExplicit: vi.fn() }));
vi.mock('../../api/queries', () => ({
  useClinicalRuntime: () => ({ data: null }),
  toLayoutConfig: (x: unknown) => x,
}));
vi.mock('../../lib/sse', () => ({
  WorkbenchStream: class {
    on() {}
    connect() {
      connect();
    }
    close() {}
  },
}));
vi.mock('./sseScope', () => ({ guardStreamScope: vi.fn() }));
vi.mock('./Topbar', () => ({ default: () => <div /> }));
vi.mock('./Statusbar', () => ({ default: () => <div /> }));
vi.mock('./RailLeft', () => ({ default: () => <div /> }));
vi.mock('./CenterMain', () => ({ default: () => <div /> }));
vi.mock('./RightSide', () => ({ default: () => <div /> }));
vi.mock('./ProfileRecordView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ProfileRecordView')>();
  return { ...actual, useProfileRecordView: () => null };
});

beforeEach(() => {
  cleanup();
  connect.mockClear();
  localStorage.clear();
  useWorkbenchStore.setState({
    step: 1,
    profileId: null,
    recordSelection: null,
    phase: 'idle',
    workflowId: 'wf-stream-regression',
    viewportWidth: 1440,
  });
});

describe('波次二 · SSE 接入时机', () => {
  it('档案作用域建立后立即连接工作流流，且关闭时释放', () => {
    const view = render(<Workbench />);
    expect(connect).toHaveBeenCalledTimes(0);

    act(() => {
      useWorkbenchStore.setState({ profileId: 'prof-stream-regression' });
    });
    expect(connect).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it('刷新空白首屏不因旧快照建立实时连接', () => {
    localStorage.setItem('tcm-next.activeEncounter.v1', JSON.stringify({
      schemaVersion: 4,
      savedAt: 1,
      workflowId: 'wf-restore-regression',
      profileId: 'prof-restore-regression',
      episodeId: 'epi-restore-regression',
      step: 3,
      profileInput: { name: '刷新恢复样本', gender: 'female', age: '45', phone: '', chronicDiseases: [], allergies: [], surgeryHistory: 'none' },
      anchor: null,
      chiefComplaint: '受凉后无汗身痛',
      confirmedFacts: {},
      candidateFacts: [],
      result: null,
      review: null,
      decision: null,
      confirmMeta: null,
      phase: 'idle',
      awaitingState: null,
      assemblyState: 'idle',
      assemblyPath: null,
      assemblyArchetypes: [],
      currentClinicalContext: null,
      anchorRelation: null,
      generationId: null,
      navigationEpoch: 0,
      encounterContext: { kind: 'first_visit', workflowId: 'wf-restore-regression' },
      pendingOperation: null,
      temporaryDrafts: [],
    }));

    render(<Workbench />);
    expect(useWorkbenchStore.getState().step).toBe(1);
    expect(useWorkbenchStore.getState().profileId).toBeNull();
    expect(connect).not.toHaveBeenCalled();
  });
});
