// 幂等标识生成：command_id 与 workflow_id 均由客户端生成，保证可重放。
const rnd = () => Math.random().toString(36).slice(2, 8);

export const genId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${rnd()}`;

export const genWorkflowId = (): string => genId('wf');

// 档案与反馈类命令的 command_id 在服务端契约为 UUID（domain/feedback.py CommandId），
// 前缀式 genId 会被 422 拒绝，故统一用 UUID；环境缺 randomUUID 时退回 v4 手工生成。
export const genCommandId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const value = Math.floor(Math.random() * 16);
    return (ch === 'x' ? value : (value & 0x3) | 0x8).toString(16);
  });
};
