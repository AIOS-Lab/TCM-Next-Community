import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../api/intake', () => ({
  postPreflight: vi.fn(),
  postSupplement: vi.fn(),
}));

import { postPreflight, postSupplement } from '../../api/intake';
import Step1Intake from './Step1Intake';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const mockedPreflight = vi.mocked(postPreflight);
const mockedSupplement = vi.mocked(postSupplement);
const allowed = {
  status: 200,
  body: {
    request_id: '11111111-1111-4111-8111-111111111111',
    status: 'allow' as const,
    intake_ref: 'intake-ref-1',
    supplement_response_deadline_ms: 32000,
  },
};

function passGate1() {
  act(() => {
    useWorkbenchStore.setState({
      profileInput: {
        name: '', gender: 'female', age: 0, phone: '',
        chronicDiseases: [], allergies: [], surgeryHistory: 'uncollected',
      },
      chiefComplaint: '咽部异物感两周',
      anchor: null,
    });
  });
}

beforeEach(() => {
  document.body.innerHTML = '<div id="center-scroll"></div>';
  (Element.prototype as any).scrollTo = vi.fn();
  mockedPreflight.mockReset();
  mockedSupplement.mockReset();
  mockedSupplement.mockResolvedValue({
    status: 200,
    body: { request_id: '2', encounter_id: 'wf', input_revision: 1, status: 'ok', questions: [] },
  });
  sessionStorage.clear();
  useWorkbenchStore.setState({
    step: 1, workflowId: 'wf-test', navigationEpoch: 0,
    anchor: null, chiefComplaint: '', candidateFacts: [], confirmedFacts: {},
    captureCurrent: [], captureHistory: [], intakeRef: null,
    supplementState: 'idle', supplementQuestions: [], supplementError: null,
    assemblyState: 'idle', assemblyToken: null, assemblyError: null,
    assemblyArchetypes: [], currentClinicalContext: null, anchorRelation: null,
    workSurfaceStatus: 'fresh', generationId: null,
  });
});

afterEach(() => cleanup());

describe('确定性预检与在途护栏', () => {
  it('断网失败显示中性中文提示并保留输入，可直接重新尝试', async () => {
    mockedPreflight.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(allowed);
    render(<Step1Intake />);
    passGate1();
    await act(async () => { fireEvent.click(screen.getByTestId('goto-step2')); });
    const notice = screen.getByTestId('assembly-notice');
    expect(notice.textContent).toContain('当前暂未完成准备，请稍后重试');
    expect(notice.textContent).toContain('暂时无法连接服务');
    expect(notice.textContent).not.toMatch(/Failed to fetch|装配|席位|准入/);
    expect(useWorkbenchStore.getState().assemblyError?.reason).not.toContain('Failed to fetch');
    expect(useWorkbenchStore.getState().chiefComplaint).toBe('咽部异物感两周');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新尝试' })); });
    expect(useWorkbenchStore.getState().step).toBe(2);
    expect(screen.queryByTestId('assembly-notice')).toBeNull();
  });
  it('仅自述即可通过并立即进入固定四诊', async () => {
    mockedPreflight.mockResolvedValue(allowed);
    render(<Step1Intake />);
    passGate1();
    await act(async () => { fireEvent.click(screen.getByTestId('goto-step2')); });
    expect(mockedPreflight).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().step).toBe(2);
    expect(useWorkbenchStore.getState().intakeRef).toBe('intake-ref-1');
    expect(mockedSupplement).toHaveBeenCalledTimes(1);
  });

  it('切档后迟到的成功结果不得推进或触发补问', async () => {
    let resolveFn: (value: typeof allowed) => void = () => {};
    mockedPreflight.mockImplementation(() => new Promise((resolve) => { resolveFn = resolve; }));
    render(<Step1Intake />);
    passGate1();
    fireEvent.click(screen.getByTestId('goto-step2'));
    act(() => useWorkbenchStore.setState({ workflowId: 'wf-other', navigationEpoch: 1 }));
    await act(async () => { resolveFn(allowed); });
    expect(useWorkbenchStore.getState().step).toBe(1);
    expect(mockedSupplement).not.toHaveBeenCalled();
    expect(screen.queryByTestId('assembly-notice')).toBeNull();
  });

  it('切档后迟到的失败结果不得写提示', async () => {
    let rejectFn: (error: Error) => void = () => {};
    mockedPreflight.mockImplementation(() => new Promise((_resolve, reject) => { rejectFn = reject; }));
    render(<Step1Intake />);
    passGate1();
    fireEvent.click(screen.getByTestId('goto-step2'));
    act(() => useWorkbenchStore.setState({ workflowId: 'wf-other', navigationEpoch: 1 }));
    await act(async () => { rejectFn(new Error('timeout')); });
    expect(screen.queryByTestId('assembly-notice')).toBeNull();
    expect(useWorkbenchStore.getState().step).toBe(1);
  });

  it('预检在途时重复触发只发一次请求', async () => {
    mockedPreflight.mockImplementation(() => new Promise(() => {}));
    render(<Step1Intake />);
    passGate1();
    const button = screen.getByTestId('goto-step2') as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(mockedPreflight).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
  });
});
