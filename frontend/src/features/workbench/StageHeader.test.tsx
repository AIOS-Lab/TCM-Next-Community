import React from 'react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
function readStylesheet(file: string): string {
  return readFileSync(file, 'utf8').replace(
    /^@import "(\.[^"]+)";\r?\n?/gm,
    (_statement, relativePath: string) => readStylesheet(resolve(dirname(file), relativePath)),
  );
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import StageHeader from './StageHeader';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import * as feedbackApi from '../../api/feedback';

vi.mock('./AgentProgress', () => ({ default: () => <div data-testid="agent-progress" /> }));

function reset(overrides: Record<string, unknown> = {}) {
  useWorkbenchStore.setState({
    step: 1,
    maxReachedStep: 1, roundIndex: 0, viewRoundIndex: null, viewRoundStep: null, episodeRounds: [], recordSelection: null,
    viewStep: null,
    phase: 'idle',
    result: null,
    encounterContext: { kind: 'none' },
    viewportWidth: 1440,
    ...overrides,
  } as never);
}

beforeEach(() => reset());
afterEach(cleanup);

describe('StageHeader 信息层级合同', () => {
  it('新分析没有归档时不请求历史，待确认状态不重复显示', () => {
    const history = vi.spyOn(feedbackApi, 'getEpisodeHistorySummary');
    reset({ step: 3, maxReachedStep: 3, profileId: 'new-profile', episodeId: 'new-episode', phase: 'awaiting', roundIndex: 0, episodeRounds: [], viewRoundIndex: null, recordSelection: null });
    render(<StageHeader />);
    expect(history).not.toHaveBeenCalled();
    expect(screen.queryByTestId('stage-header-state')).toBeNull();
    expect(screen.queryByText('待确认建议')).toBeNull();
    expect(screen.getByRole('button', { name: /3\. 核对与推演/ }).getAttribute('aria-current')).toBe('page');
    history.mockRestore();
  });

  it('窄屏样式为导航面板按钮预留阶段头左侧空间', () => {
    const appCss = readStylesheet('src/styles/app.css');
    const narrowStyles = appCss.split('@media (max-width: 900px) {')[1]?.split('@media')[0];
    expect(narrowStyles).not.toContain('padding-left: 128px');
  });
  it('初次分析只显示当前阶段与一个紧凑状态，不复制三席进度', () => {
    render(<StageHeader />);
    expect(screen.getByTestId('stage-header').textContent).toContain('诉求与特征');
    expect(screen.getByTestId('stage-header').textContent).toContain('当前任务');
    expect(screen.queryByTestId('agent-progress')).toBeNull();
    expect(screen.getByTestId('stage-header-state').getAttribute('data-tone')).toBe('neutral');
  });

  it('运行中只显示业务语言，不把内部席位堆进阶段头', () => {
    reset({ step: 3, phase: 'running' });
    render(<StageHeader />);
    expect(screen.getByTestId('stage-header-state').textContent).toBe('正在分析');
    expect(screen.queryByText(/推理辨证席|审核质控席/)).toBeNull();
  });

  it('复诊是独立工作模式，step=4 映射为局部阶段而非第四步', () => {
    reset({
      step: 4,
      phase: 'idle',
      encounterContext: {
        kind: 'follow_up', profileId: 'p1', sourceEpisodeId: 'e1', sourceWorkflowId: 'w1',
        feedbackSessionId: 'f1', stage: 'analyze', workflowId: 'w2',
      },
    });
    render(<StageHeader />);
    expect(screen.getByRole('button', { name: '1. 诉求与特征' })).toBeTruthy();
    expect(screen.queryByText('本次核对与推演')).toBeNull();
    expect(screen.getByTestId('stage-header').textContent).not.toContain('肆');
    expect(useWorkbenchStore.getState().step).toBe(4);
  });
});


describe('复诊历史导航', () => {
  it('三步均读取首次分析，活动轮次返回时保留草稿', () => {
    const select = vi.fn(async () => true), back = vi.fn(), leave = vi.fn();
    const original = useWorkbenchStore.getState();
    useWorkbenchStore.setState({ step: 4, maxReachedStep: 3, roundIndex: 2, viewRoundIndex: null, episodeRounds: [{ workflow_id: 'old', round_index: 1, encounter_type: 'follow_up', sealed: true }], encounterContext: { kind: 'follow_up', profileId: 'p', sourceEpisodeId: 'e', sourceWorkflowId: 'w', feedbackSessionId: 'f', stage: 'entry', workflowId: 'active' }, selectRoundView: select, returnToActiveRound: back, leaveStageView: leave, chiefComplaint: '活动草稿' } as never);
    render(<StageHeader />);
    for (const name of ['1\\. 诉求与特征', '2\\. 四诊采集', '3\\. 核对与推演']) fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
    expect(select.mock.calls).toEqual([[0, 1], [0, 2], [0, 3]]);
    fireEvent.click(screen.getByRole('button', { name: '复诊 1' }));
    expect(select).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: '复诊 2' }));
    expect(back).toHaveBeenCalledOnce();
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('活动草稿');
    useWorkbenchStore.setState({ selectRoundView: original.selectRoundView, returnToActiveRound: original.returnToActiveRound, leaveStageView: original.leaveStageView, episodeRounds: [], roundIndex: 0 } as never);
  });

  it('已归档初诊只读视图（phase=idle, roundIndex=0, viewRoundIndex=0）点击 1/2/3 页签保持只读并切换阶段', () => {
    const select = vi.fn(async () => true), back = vi.fn(), leave = vi.fn();
    const original = useWorkbenchStore.getState();
    useWorkbenchStore.setState({
      step: 1,
      maxReachedStep: 1,
      phase: 'idle',
      roundIndex: 0,
      viewRoundIndex: 0,
      viewRoundStep: 3,
      episodeRounds: [{ workflow_id: 'wf-0', round_index: 0, encounter_type: 'first_visit', sealed: true }],
      encounterContext: { kind: 'first_visit', workflowId: 'wf-active' },
      selectRoundView: select,
      returnToActiveRound: back,
      leaveStageView: leave,
    } as never);
    render(<StageHeader />);
    fireEvent.click(screen.getByRole('button', { name: '1. 诉求与特征' }));
    fireEvent.click(screen.getByRole('button', { name: '2. 四诊采集' }));
    expect(back).not.toHaveBeenCalled();
    expect(select.mock.calls).toEqual([[0, 1], [0, 2]]);
    useWorkbenchStore.setState({ selectRoundView: original.selectRoundView, returnToActiveRound: original.returnToActiveRound, leaveStageView: original.leaveStageView, episodeRounds: [], roundIndex: 0, viewRoundIndex: null, viewRoundStep: null } as never);
  });
});

it('U1 中栏头固定 40px token，顶底栏保持独立高度', () => {
  const css = readFileSync('src/styles/design-tokens.css', 'utf8');
  expect(css).toContain('--panel-header-h: 40px');
  expect(css).toContain('--topbar-h:46px');
  expect(css).toContain('--statusbar-h:26px');
  render(<StageHeader />);
  expect(screen.getByTestId('stage-header').style.height).toBe('var(--panel-header-h)');
});
