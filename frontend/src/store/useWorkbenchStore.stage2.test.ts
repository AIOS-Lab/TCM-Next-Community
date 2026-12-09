import { beforeEach, expect, it } from 'vitest';
import { defaultPanelPreferences, getPanelStageGroup, useWorkbenchStore } from './useWorkbenchStore';

const store = useWorkbenchStore;
beforeEach(() => {
  localStorage.clear();
  store.setState({ step: 1, viewStep: null, viewRoundIndex: null, recordSelection: null, phase: 'idle',
    panelPreferences: defaultPanelPreferences(), captureCurrent: [], confirmedFacts: {}, candidateFacts: [],
    profileInput: { ...store.getState().profileInput, gender: 'female' } });
});

it('第二步手动打开左栏不改变持久化偏好，步骤三即进入结论布局', () => {
  const s = store.getState();
  expect(getPanelStageGroup(s)).toBe('intake');
  s.setStep(2);
  expect(getPanelStageGroup(store.getState())).toBe('capture');
  s.setLeftRailOpen(true);
  expect(store.getState().railCollapsed).toBe(false);
  expect(localStorage.getItem('tcm-next.panelPreferences.v2')).toBeNull();
  expect(store.getState().panelPreferences).toMatchObject({ capture: { leftOpen: false } });
  s.setStep(3);
  expect(getPanelStageGroup(store.getState())).toBe('conclusion');
});

it('明确正常和异常等价计分，无法判断不计分', () => {
  const s = store.getState();
  s.setMultiFact('四诊.问诊.寒热', ['寒热正常']);
  s.setMultiFact('四诊.问诊.汗出', ['几乎无汗']);
  s.setMultiFact('四诊.问诊.睡眠', ['睡眠正常']);
  s.setUnknownFact('四诊.望诊.舌象.舌质.颜色');
  expect(store.getState().captureCurrent.find(f => f.key.endsWith('寒热'))).toMatchObject({ state: 'denied', value_kind: 'multi_enum', value: ['寒热正常'] });
  expect(s.getEvidenceCompleteness()).toMatchObject({ score: 45, segment: '接近充分', reached: false });
  s.setConfirmedFact('四诊.望诊.舌象.舌质.颜色', '淡红(正常)');
  expect(s.getEvidenceCompleteness()).toMatchObject({ score: 60, segment: '核心信息较充分', reached: true, missingSuggestions: [] });
  s.setMultiFact('四诊.问诊.寒热', []);
  expect(store.getState().captureCurrent.find(f => f.key.endsWith('寒热'))).toBeUndefined();
});

it('切换性别清理原有第十问及其条件子项', () => {
  const s = store.getState();
  s.setMultiFact('四诊.问诊.月经', ['痛经/血块']);
  s.setMultiFact('四诊.问诊.月经.痛经详情', ['暗红血块多']);
  s.setProfileInput({ gender: 'male' });
  expect(store.getState().captureCurrent).toEqual([]);
  expect(store.getState().confirmedFacts).toEqual({});
});
