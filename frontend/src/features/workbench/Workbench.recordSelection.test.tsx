// US-001 组件测试：Workbench 记录选择直接载入统一工作台状态
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import Workbench from './Workbench';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { ActiveEncounterSnapshot, RecordSelection } from './types';

const mocks = vi.hoisted(() => ({
  useProfileRecordView: vi.fn(),
  inspectDraft: vi.fn(),
  restoreDraftExplicit: vi.fn(),
}));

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
vi.mock('./Topbar', () => ({ default: () => <div data-testid="topbar-mock">Topbar</div> }));
vi.mock('./Statusbar', () => ({ default: () => <div data-testid="statusbar-mock">Statusbar</div> }));
vi.mock('./RailLeft', () => ({ default: () => <div data-testid="rail-left-mock">RailLeft</div> }));
vi.mock('./CenterMain', () => ({ default: () => <div data-testid="center-main-mock">CenterMain</div> }));
vi.mock('./RightSide', () => ({ default: () => <div data-testid="right-side-mock">RightSide</div> }));

vi.mock('./ProfileRecordView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ProfileRecordView')>();
  return {
    ...actual,
    useProfileRecordView: mocks.useProfileRecordView,
    ProfileRecordCenter: () => <div data-testid="profile-record-center-mock">ProfileRecordCenter</div>,
    ProfileRecordArtifact: () => <div data-testid="profile-record-artifact-mock">ProfileRecordArtifact</div>,
  };
});

function createSnapshot(profileId = 'A', workflowId = `wf-${profileId}`): ActiveEncounterSnapshot {
  return {
    schemaVersion: 4,
    savedAt: 100,
    workflowId,
    profileId,
    episodeId: `ep-${profileId}`,
    step: 2,
    chiefComplaint: `${profileId}的原主诉`,
    profileInput: {
      name: `${profileId}的姓名`,
      gender: 'female',
      age: 30,
      phone: '',
      chronicDiseases: [],
      allergies: [],
      surgeryHistory: 'uncollected',
    },
    anchor: null,
    confirmedFacts: {
      sweat: { factKey: 'sweat', factVal: '无汗', status: 'observed', source: 'operator_input', declared: true },
      fever: { factKey: 'fever', factVal: '无发热', status: 'denied', source: 'operator_input', declared: true },
      pulse: { factKey: 'pulse', factVal: '不确定', status: 'unknown', source: 'unknown_declared', declared: true },
      tongue: { factKey: 'tongue', factVal: '', status: 'unobserved', source: 'operator_input', declared: false },
    },
    candidateFacts: [{ candidateId: 'c1', factKey: 'cold', factVal: '畏寒', status: 'candidate', source: 'rule_candidate' }],
    followupAnswers: {},
    result: { inference: { prescription_name: `${profileId}方剂` } },
    review: { decision: 'soft_risk', issues: [] },
    decision: 'soft_risk',
    confirmMeta: { state: 'AWAITING_OPERATOR_CONFIRMATION', version: 1 },
    phase: 'awaiting',
    awaitingState: 'AWAITING_OPERATOR_CONFIRMATION',
    assemblyState: 'ready',
    assemblyPath: 'A_STATIC_RULE',
    assemblyArchetypes: [],
    currentClinicalContext: null,
    anchorRelation: null,
    generationId: `gen-${profileId}`,
    pendingOperation: null,
    temporaryDrafts: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  window.innerWidth = 1920;
  mocks.useProfileRecordView.mockReturnValue(null);
  mocks.inspectDraft.mockResolvedValue({ result: 'absent' });
  useWorkbenchStore.setState({
    ...useWorkbenchStore.getInitialState(),
    viewportWidth: 1920,
    artifactCollapsed: false,
    workflowId: 'wf-initial',
    profileId: null,
    recordSelection: null,
    phase: 'idle',
    step: 1,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('US-001 Workbench 记录选择直接载入与统一渲染', () => {
  it('存在 recordSelection 时仍渲染原 CenterMain 与 RightSide，移除 ProfileRecordCenter/ProfileRecordArtifact 作为主三栏替代分支', () => {
    const selection: RecordSelection = {
      profileId: 'patient-A',
      selectionId: 1,
      tab: 'current',
      workflowId: 'wf-A',
      episodeId: 'ep-A',
      profileInput: { name: '档案本人A' },
    };

    useWorkbenchStore.setState({
      recordSelection: selection,
      phase: 'awaiting',
      step: 2,
      artifactCollapsed: false,
    });

    render(<Workbench />);

    expect(screen.getByTestId('center-main-mock')).toBeDefined();
    expect(screen.getByTestId('right-side-mock')).toBeDefined();
    expect(screen.queryByTestId('profile-record-center-mock')).toBeNull();
    expect(screen.queryByTestId('profile-record-artifact-mock')).toBeNull();
  });

  it('健康档案或草稿选择后，快照到达直接把原状态写入统一 store，且原工作台立即更新', async () => {
    const selection: RecordSelection = {
      profileId: 'patient-B',
      selectionId: 42,
      tab: 'current',
      workflowId: 'wf-patient-B',
      episodeId: 'ep-patient-B',
      profileInput: { name: '档案本人B' },
    };

    const snap = createSnapshot('patient-B', 'wf-patient-B');

    mocks.useProfileRecordView.mockReturnValue({
      selection,
      selectionId: 42,
      loading: false,
      selected: {
        kind: 'saved',
        key: 'saved-key',
        snapshot: snap,
        closed: false,
      },
    });

    useWorkbenchStore.setState({
      recordSelection: selection,
      phase: 'idle',
      step: 1,
      workflowId: 'wf-old',
      artifactCollapsed: false,
    });

    render(<Workbench />);

    const st = useWorkbenchStore.getState();
    expect(st.profileId).toBe('patient-B');
    expect(st.workflowId).toBe('wf-patient-B');
    expect(st.episodeId).toBe('ep-patient-B');
    expect(st.step).toBe(2);
    expect(st.chiefComplaint).toBe('patient-B的原主诉');
    expect(st.confirmedFacts.sweat.status).toBe('observed');
    expect(st.confirmedFacts.fever.status).toBe('denied');
    expect(st.candidateFacts[0].status).toBe('candidate');
    expect(st.decision).toBe('soft_risk');
    expect(st.phase).toBe('awaiting');
  });

  it('closed 状态的记录载入后标记 phase 为 closed，且外层 fieldset 为 disabled 并带有 data-record-readonly="true"', () => {
    const selection: RecordSelection = {
      profileId: 'patient-C',
      selectionId: 100,
      tab: 'history',
      workflowId: 'wf-patient-C',
      episodeId: 'ep-patient-C',
      profileInput: { name: '档案本人C' },
    };

    const snap = createSnapshot('patient-C', 'wf-patient-C');

    mocks.useProfileRecordView.mockReturnValue({
      selection,
      selectionId: 100,
      loading: false,
      selected: {
        kind: 'saved',
        key: 'saved-key-c',
        snapshot: snap,
        closed: true,
      },
    });

    useWorkbenchStore.setState({
      recordSelection: selection,
      artifactCollapsed: false,
    });

    const { container } = render(<Workbench />);

    const st = useWorkbenchStore.getState();
    expect(st.phase).toBe('closed');

    const fieldsets = container.querySelectorAll('fieldset[data-record-readonly="true"]');
    expect(fieldsets.length).toBeGreaterThanOrEqual(1);
    fieldsets.forEach((fs) => {
      expect((fs as HTMLFieldSetElement).disabled).toBe(true);
    });
  });

  it('刷新不载入旧首诊与历史查看，保留原存储', () => {
    const active = {
      ...createSnapshot('patient-A', 'wf-source'),
      step: 3 as const,
      episodeId: 'ep-source',
      navigationEpoch: 0,
      generationId: 'gen-source',
      encounterContext: { kind: 'first_visit' as const, workflowId: 'wf-source' },
    };
    localStorage.setItem('tcm-next.activeEncounter.v1', JSON.stringify(active));

    localStorage.setItem('tcm-next.workbenchRecordView.v1', JSON.stringify({ profileId: 'patient-A', workflowId: 'wf-source', selectionId: 8, tab: 'current' }));
    const original = localStorage.getItem('tcm-next.activeEncounter.v1');
    useWorkbenchStore.setState({ ...useWorkbenchStore.getInitialState(), workflowId: 'wf-initial' });

    render(<Workbench />);

    expect(useWorkbenchStore.getState()).toMatchObject({
      recordSelection: null, workflowId: 'wf-initial', profileId: null,
      step: 1, phase: 'idle', chiefComplaint: '', draftRestoreRequested: false,
    });
    expect(localStorage.getItem('tcm-next.activeEncounter.v1')).toBe(original);
  });

  it('刷新不载入旧复诊与历史查看，保留原存储', () => {
    const followUp = {
      ...createSnapshot('patient-A', 'wf-followup'),
      encounterKind: 'follow_up' as const,
      step: 4,
      episodeId: 'ep-followup',
      navigationEpoch: 0,
      encounterContext: {
        kind: 'follow_up' as const, profileId: 'patient-A', sourceEpisodeId: 'ep-source',
        sourceWorkflowId: 'wf-source', feedbackSessionId: 'fs-1', stage: 'analyze' as const,
        workflowId: 'wf-followup',
      },
    };
    localStorage.setItem('tcm-next.activeEncounter.v1', JSON.stringify(followUp));

    localStorage.setItem('tcm-next.workbenchRecordView.v1', JSON.stringify({ profileId: 'patient-A', workflowId: 'wf-followup', selectionId: 7, tab: 'current' }));
    const original = localStorage.getItem('tcm-next.activeEncounter.v1');
    useWorkbenchStore.setState({ ...useWorkbenchStore.getInitialState(), workflowId: 'wf-initial' });

    render(<Workbench />);

    expect(useWorkbenchStore.getState()).toMatchObject({
      recordSelection: null, workflowId: 'wf-initial', profileId: null,
      step: 1, phase: 'idle', chiefComplaint: '', draftRestoreRequested: false,
    });
    expect(localStorage.getItem('tcm-next.activeEncounter.v1')).toBe(original);
  });
});
