export function operatorMessage(value: unknown, fallback = '本次操作未完成，请稍后重试。'): string {
  const text = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  if (/归档结果未确认/.test(text)) return '归档结果未确认，请先查看保存结果，再决定是否重试。';
  if (/超时|timeout|AbortError/i.test(text)) return '等待服务响应超时，当前输入已保留，请先查看结果再重试。';
  if (/network|fetch|ECONN|连接失败|无法连接/i.test(text)) return '暂时无法连接服务，请检查连接后重试。';
  if (/ENCOUNTER_ALREADY_SEALED|已归档，无法修改/.test(text)) return '该分析已归档，无法修改。';
  if (/version_conflict|版本.*变更|版本.*冲突/.test(text)) return '内容已更新，请重新读取后再操作。';
  if (!text || /[A-Za-z_]{2,}|(?:[A-Za-z]:[\\/])|[{}]|主诉|患者|就诊人|处方|接诊|开诊|账本|作用域|数据库|持久未决/.test(text)) return fallback;
  return text;
}
export const componentLabel = (key: string) => ({ sidecar: '分析服务', ov_health: '知识与档案存储', safety: '安全核对', knowledge: '知识资料', providers: '模型连接', config: '系统设置' }[key] || '辅助组件');
