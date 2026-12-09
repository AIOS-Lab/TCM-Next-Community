export interface ProviderCatalogEntry {
  id: string; name: string; badge: string; description: string;
  register_url: string; api_key_guide_url: string; api_base: string;
  default_chat_model: string; default_reasoner_model: string;
  api_key_steps: string[]; is_referral: boolean;
}
export interface ProviderCatalogData {
  schema_version: string; updated_at: string; disclosure: string;
  providers: ProviderCatalogEntry[];
}
export function buildAgentHelperPrompt(catalog: ProviderCatalogData): string {
  return `请帮我设置 TCM-Next 社区版，用日常中文，每次只问一个问题，等我回答再继续。
第一步温和询问：您注册了哪家平台？如果还没注册，请根据下表引导。
第二步：请在可信的本机设置中贴出 API 密钥。纯对话框（如豆包）不要索取或接收真实密钥，改为指导用户直接填入本机设置。
有本机文件权限（如 WorkBuddy）：先读取 config/app_config.json，保留其他配置，只修改所选 providers 条目的 api_base、api_key、model_chat、model_reasoner，保留现有三席绑定。不要在日志或回复回显密钥。完成后检查 http://127.0.0.1:18000/api/v1/system/health，如未生效，指导用户在设置中校验、保存、应用，不要假称成功。
纯对话框路径：1. 打开设置 → AI 模型接入，选用已注册平台。2. 在本机填入 API 密钥，核对接口地址和两个模型名。3. 点击测试连通性，再校验、保存、应用；失败时只提供去除密钥的错误说明。
严禁上传或外传密钥；不得发送到聊天平台、云端、代码仓库或第三方工具。不要把密钥加入网址、剪贴板指令包或截图。健康档案也不得上传。
平台对照表（免费福利、权限和收费以平台当前说明为准）：
平台 | api_base | Chat 模型 | Reasoner 模型 | 注册入口 | 取 Key 指南与步骤
${catalog.providers.map(p => `${p.name} | ${p.api_base} | ${p.default_chat_model} | ${p.default_reasoner_model} | ${p.register_url} | ${p.api_key_guide_url}\n${p.api_key_steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}`).join('\n\n')}
${catalog.disclosure}`;
}
