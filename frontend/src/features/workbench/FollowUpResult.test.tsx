// 肆 · 复诊结果驻留页：无前端会话句柄、但结果已存在时仍展示复诊结果。
import React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import FollowUpResult from './FollowUpResult';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

beforeEach(() => {
  useWorkbenchStore.setState({
    confirmedFacts: {
      '历史就诊基准.last_prescription_name': {
        factKey: '历史就诊基准.last_prescription_name', factVal: '杏苏散加减',
        status: 'observed', source: 'imported_record', declared: true,
      },
      '历史就诊基准.suggested_doses_text': {
        factKey: '历史就诊基准.suggested_doses_text', factVal: '3 剂',
        status: 'observed', source: 'imported_record', declared: true,
      },
      '实际服药执行.actual_description': {
        factKey: '实际服药执行.actual_description', factVal: '按建议完成3剂，每日2次。',
        status: 'observed', source: 'imported_record', declared: true,
      },
      '患者主诉': {
        factKey: '患者主诉', factVal: '整体情况如何？：明显好转；咳嗽程度如何？：明显减轻',
        status: 'observed', source: 'imported_record', declared: true,
      },
    },
    chiefComplaint: '',
    phase: 'awaiting',
    result: { inference: { syndrome: '风寒余邪未尽，肺失宣和证', prescription_name: '杏苏散化裁', herbs: [{ name: '杏仁', dose_gram: 6 }], suggested_doses: 3 } },
  });
});
afterEach(cleanup);

describe('FollowUpResult', () => {
  it('展示上次执行、本次核对与本次建议，并留在复诊页', () => {
    render(<FollowUpResult />);
    expect(screen.getByTestId('followup-result')).toBeDefined();
    expect(screen.getByText('杏苏散加减')).toBeDefined();
    expect(screen.getByText('按建议完成3剂，每日2次。')).toBeDefined();
    expect(screen.getByText('整体情况如何？：明显好转')).toBeDefined();
    expect(screen.getByText('杏苏散化裁')).toBeDefined();
    expect(screen.getByText('风寒余邪未尽，肺失宣和证')).toBeDefined();
  });
});
