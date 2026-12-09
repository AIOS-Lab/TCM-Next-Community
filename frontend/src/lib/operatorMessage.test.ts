import { expect, it } from 'vitest';
import { operatorMessage, componentLabel } from './operatorMessage';
it.each(['MODEL_FAILED', '数据库锁 database_locked', '错误：profiles.p1', '患者主诉未填写', new Error('TypeError: cannot read x')])('隐藏内部异常与不合规文案：%s', value => {
  expect(operatorMessage(value)).toBe('本次操作未完成，请稍后重试。');
});
it('保留中性业务说明并明确未知归档结果', () => {
  expect(operatorMessage('请选择实际执行情况')).toBe('请选择实际执行情况');
  expect(operatorMessage('归档结果未确认 · MODEL_FAILED')).toContain('归档结果未确认');
  expect(componentLabel('private_runtime_component')).toBe('辅助组件');
});
