import type { ConfigView, ProviderItemConfig, SystemConfig } from './types';

/**
 * 配置视图与编辑态之间的契约适配：
 * - 服务端 ConfigView 只下发公共配置与凭据“是否已配置”，绝不下发真实密钥；
 * - 编辑态把 api_key 统一置空，留空即“保持原值”（后端 credential_updates=keep）；
 * - 保存时只提交真正变化的配置小节，并携带 expected_revision 做并发保护。
 */

function emptyProvider(): ProviderItemConfig {
  return {
    model_chat: '',
    model_reasoner: '',
    api_base: '',
    api_key: '',
    reasoning_effort: null,
    enabled: true,
    models: {},
  };
}

export function toEditableConfig(view: ConfigView): SystemConfig {
  const publicConfig = (view.config_public ?? {}) as Record<string, unknown>;
  const rawProviders = (publicConfig.providers ?? {}) as Record<string, Partial<ProviderItemConfig>>;
  const providers: Record<string, ProviderItemConfig> = {};
  for (const [key, value] of Object.entries(rawProviders)) {
    providers[key] = {
      ...emptyProvider(),
      ...value,
      api_key: '',
    };
  }
  return { ...(publicConfig as unknown as SystemConfig), providers };
}

function withoutKey(provider: ProviderItemConfig): Record<string, unknown> {
  const { api_key: _apiKey, ...rest } = provider;
  return rest;
}

export function newCommandId(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const rand = (Math.random() * 16) | 0;
    const value = char === 'x' ? rand : (rand & 0x3) | 0x8;
    return value.toString(16);
  });
}

export interface ConfigWritePayload {
  command_id: string;
  expected_revision: string | null;
  config_patch: Record<string, unknown>;
  credential_updates: Record<string, { action: 'set' | 'keep'; value?: string }>;
  apply: boolean;
}

export function buildConfigWrite(
  initial: SystemConfig,
  current: SystemConfig,
  view: ConfigView,
  apply = false,
): ConfigWritePayload {
  const patch: Record<string, unknown> = {};

  const providerPatch: Record<string, unknown> = {};
  let providerChanged = false;
  for (const [key, provider] of Object.entries(current.providers)) {
    const before = initial.providers[key];
    if (!before) {
      providerPatch[key] = withoutKey(provider);
      providerChanged = true;
      continue;
    }
    if (JSON.stringify(withoutKey(provider)) !== JSON.stringify(withoutKey(before))) {
      providerPatch[key] = withoutKey(provider);
      providerChanged = true;
    }
  }
  for (const key of Object.keys(initial.providers)) {
    if (!current.providers[key]) {
      providerPatch[key] = null;
      providerChanged = true;
    }
  }
  if (providerChanged) patch.providers = providerPatch;

  if (JSON.stringify(initial.agents) !== JSON.stringify(current.agents)) {
    patch.agents = current.agents;
  }
  if (JSON.stringify(initial.openviking) !== JSON.stringify(current.openviking)) {
    patch.openviking = current.openviking;
  }
  if (JSON.stringify(initial.weights_and_measures) !== JSON.stringify(current.weights_and_measures)) {
    patch.weights_and_measures = current.weights_and_measures;
  }
  if (JSON.stringify(initial.traditional_units) !== JSON.stringify(current.traditional_units)) {
    patch.traditional_units = current.traditional_units;
  }

  const credentialUpdates: Record<string, { action: 'set' | 'keep'; value?: string }> = {};
  for (const [key, provider] of Object.entries(current.providers)) {
    const typed = (provider.api_key ?? '').trim();
    credentialUpdates[key] = typed ? { action: 'set', value: typed } : { action: 'keep' };
  }

  return {
    command_id: newCommandId(),
    expected_revision: view.saved_revision,
    config_patch: patch,
    credential_updates: credentialUpdates,
    apply,
  };
}
