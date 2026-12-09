import { operatorMessage } from '../../lib/operatorMessage';
import { UiInput, UiSelect } from '../ui';
import React, { useState } from 'react';
import { Eye, EyeOff, CheckCircle2, AlertCircle, Loader2, PlayCircle } from 'lucide-react';
import type { AgentsConfig, ModelItemConfig, ProviderItemConfig, ProviderTestResult, RouteConfig, SystemConfig } from './types';
import { apiPost } from '../../lib/client';

interface TabProvidersProps {
  config: SystemConfig;
  onChange: (updated: SystemConfig) => void;
}

const ROUTE_LABELS: Record<'intake' | 'reasoning' | 'review', string> = {
  intake: '业务采集',
  reasoning: '业务推理',
  review: '独立审核',
};

function emptyProvider(): ProviderItemConfig {
  return { api_base: '', api_key: '', model_chat: '', model_reasoner: '', enabled: true, models: {} };
}

function emptyRoutes(config: SystemConfig): Record<'intake' | 'reasoning' | 'review', RouteConfig> {
  const providerFor = (route: 'intake' | 'reasoning' | 'review') => (
    route === 'intake' ? config.agents.ui_provider
      : route === 'reasoning' ? config.agents.reasoning_provider
        : config.agents.review_provider
  );
  const modelFor = (route: 'intake' | 'reasoning' | 'review') => (
    route === 'reasoning' ? 'legacy_reasoner' : 'legacy_chat'
  );
  return {
    intake: { provider_id: providerFor('intake'), model_id: modelFor('intake'), timeout_ms: 240000 },
    reasoning: { provider_id: providerFor('reasoning'), model_id: modelFor('reasoning'), timeout_ms: 240000 },
    review: { provider_id: providerFor('review'), model_id: modelFor('review'), timeout_ms: 240000 },
  };
}

export default function TabProviders({ config, onChange }: TabProvidersProps) {
  const [activeProviderKey, setActiveProviderKey] = useState<string>(() => Object.keys(config.providers)[0] || 'openai');
  const [showKey, setShowKey] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [probeModelId, setProbeModelId] = useState('');

  const currentProvider: ProviderItemConfig = config.providers?.[activeProviderKey] || emptyProvider();
  const explicit = Boolean(config.agents?.routes);
  const models = currentProvider.models ?? {};
  const selectedProbeModel = probeModelId || Object.keys(models)[0] || '';

  const updateProvider = (patch: Partial<ProviderItemConfig>) => {
    onChange({
      ...config,
      providers: { ...config.providers, [activeProviderKey]: { ...currentProvider, ...patch } },
    });
  };

  const updateModel = (modelId: string, patch: Partial<ModelItemConfig>) => {
    updateProvider({ models: { ...models, [modelId]: { ...models[modelId], ...patch } } });
  };

  const addModel = () => {
    const base = 'model';
    let modelId = `${base}_${Object.keys(models).length + 1}`;
    while (models[modelId]) modelId += '_new';
    updateProvider({ models: { ...models, [modelId]: { name: '', reasoning_effort: null } } });
  };

  const removeModel = (modelId: string) => {
    const next = { ...models };
    delete next[modelId];
    updateProvider({ models: next });
    if (selectedProbeModel === modelId) setProbeModelId('');
  };

  const enableExplicitRoutes = () => {
    const providers = { ...config.providers };
    for (const [providerId, provider] of Object.entries(providers)) {
      const providerModels = { ...(provider.models ?? {}) };
      if (provider.model_chat && !providerModels.legacy_chat) {
        providerModels.legacy_chat = { name: provider.model_chat, reasoning_effort: provider.reasoning_effort ?? null };
      }
      if (provider.model_reasoner && !providerModels.legacy_reasoner) {
        providerModels.legacy_reasoner = { name: provider.model_reasoner, reasoning_effort: provider.reasoning_effort ?? null };
      }
      providers[providerId] = { ...provider, models: providerModels };
    }
    onChange({ ...config, providers, agents: { ...config.agents, routes: emptyRoutes(config) } });
  };

  const updateRoute = (routeId: 'intake' | 'reasoning' | 'review', patch: Partial<RouteConfig>) => {
    const routes = config.agents.routes ?? emptyRoutes(config);
    onChange({ ...config, agents: { ...config.agents, routes: { ...routes, [routeId]: { ...routes[routeId], ...patch } } } });
  };

  const handleSeatChange = (seat: 'ui_provider' | 'reasoning_provider' | 'review_provider', providerName: string) => {
    const agents: AgentsConfig = { ...config.agents, [seat]: providerName };
    onChange({ ...config, agents });
  };

  const handleTestConnection = async () => {
    setTestLoading(true);
    setTestResult(null);
    try {
      const res = await apiPost<ProviderTestResult>('/system/test-provider', {
        provider_name: activeProviderKey,
        ...(explicit ? { model_id: selectedProbeModel } : {}),
        override_config: {
          api_base: currentProvider.api_base,
          api_key: currentProvider.api_key,
          model_chat: currentProvider.model_chat,
          model_reasoner: currentProvider.model_reasoner,
          enabled: currentProvider.enabled ?? true,
          models: currentProvider.models ?? {},
        },
      });
      setTestResult(res);
    } catch (err: unknown) {
      setTestResult({ ok: false, provider: activeProviderKey, reason: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestLoading(false);
    }
  };

  const providerKeys = Object.keys(config.providers);
  const routeIds: Array<'intake' | 'reasoning' | 'review'> = ['intake', 'reasoning', 'review'];

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <label htmlFor="community-provider-template">OpenAI 兼容接口预置模板</label>
        <select id="community-provider-template" defaultValue="" onChange={event => {
          const template = event.target.value;
          if (!template) return;
          setTestResult(null);
          updateProvider({ api_base: template === 'openai' ? 'https://api.openai.com/v1' : template === 'deepseek' ? 'https://api.deepseek.com/v1' : '', model_chat: template === 'deepseek' ? 'deepseek-chat' : template === 'openai' ? 'gpt-4o-mini' : '', model_reasoner: template === 'deepseek' ? 'deepseek-reasoner' : template === 'openai' ? 'gpt-4o-mini' : '', models: {} });
        }}><option value="">选择模板</option><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option><option value="custom">自定义兼容端点</option></select>
        <p>密钥自行配置，调用费用自理。填写后可使用下方连接测试；测试会调用您指定的模型服务。</p>
      </div>
      <div className="settings-section">
        <div className="settings-section-title"><span>系统执行模式</span></div>
        <div className="settings-test-status">
          <span>{config.agents.mode === 'provider' ? '真实模型模式' : '离线确定性模拟桩'}</span>
          <span className="settings-label-sub">模式由服务端启动参数固定，变更需受控重启</span>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title">
          <span>模型服务参数 (BYOK)</span>
          <div className="settings-detail-35">
            {providerKeys.map((providerKey) => (
              <button
                key={providerKey}
                type="button"
                className={`btn btn-sm ${activeProviderKey === providerKey ? 'btn-primary' : 'btn-ghost'}`}
                style={{ padding: '2px 8px', fontSize: 'var(--fs-11)' }}
                onClick={() => { setActiveProviderKey(providerKey); setProbeModelId(''); setTestResult(null); }}
              >
                {providerKey.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        <div className="settings-form-row">
          <label className="settings-label" htmlFor="settings-api-base">服务接口地址 (API Base)</label>
          <UiInput id="settings-api-base" type="text" className="settings-input" value={currentProvider.api_base}
            onChange={(event) => updateProvider({ api_base: event.target.value })}
            placeholder="例如 https://api.openai.com/v1 或 https://api.deepseek.com/v1" />
        </div>

        <div className="settings-form-row">
          <label className="settings-label" htmlFor="settings-api-key">API 密钥凭据 (API Key)</label>
          <div className="settings-input-group">
            <UiInput id="settings-api-key" type={showKey ? 'text' : 'password'} className="settings-input"
              value={currentProvider.api_key ?? ''} onChange={(event) => updateProvider({ api_key: event.target.value })}
              placeholder="请输入供应商密钥凭据" />
            <button type="button" className="settings-input-toggle" onClick={() => setShowKey(!showKey)}
              title={showKey ? '隐藏密钥' : '显示明文密钥'}>
              {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          <label className="settings-label-sub">
            <UiInput type="checkbox" checked={currentProvider.enabled ?? true}
              onChange={(event) => updateProvider({ enabled: event.target.checked })} /> 启用此连接
          </label>
        </div>

        {explicit ? (
          <div className="settings-section">
            <div className="settings-section-title">
              <span>连接模型清单</span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={addModel}>新增模型</button>
            </div>
            {Object.entries(models).map(([modelId, model]) => (
              <div className="settings-grid-3" key={modelId} data-testid={`model-${modelId}`}>
                <UiInput className="settings-input" aria-label="模型 ID" value={modelId} readOnly />
                <UiInput className="settings-input" aria-label="上游模型名" value={model.name}
                  onChange={(event) => updateModel(modelId, { name: event.target.value })} />
                <UiInput className="settings-input" aria-label="推理档位" value={model.reasoning_effort ?? ''}
                  placeholder="留空不发送" onChange={(event) => updateModel(modelId, { reasoning_effort: event.target.value || null })} />
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => removeModel(modelId)}>移除</button>
              </div>
            ))}
          </div>
        ) : (
          <div className="settings-grid-2">
            <div className="settings-form-row">
              <label className="settings-label" htmlFor="settings-model-chat">对话模型名称 (Chat)</label>
              <UiInput id="settings-model-chat" type="text" className="settings-input" value={currentProvider.model_chat ?? ''}
                onChange={(event) => updateProvider({ model_chat: event.target.value })} />
            </div>
            <div className="settings-form-row">
              <label className="settings-label" htmlFor="settings-model-reasoner">深度思考模型名称 (Reasoner)</label>
              <UiInput id="settings-model-reasoner" type="text" className="settings-input" value={currentProvider.model_reasoner ?? ''}
                onChange={(event) => updateProvider({ model_reasoner: event.target.value })} />
            </div>
          </div>
        )}

        <div className="settings-test-bar">
          <div className="settings-detail-21">
            {explicit && (
              <UiSelect className="settings-select" aria-label="连接测试模型" value={selectedProbeModel}
                onChange={(event) => setProbeModelId(event.target.value)}>
                <option value="">选择模型</option>
                {Object.keys(models).map((modelId) => <option key={modelId} value={modelId}>{models[modelId].name || modelId}</option>)}
              </UiSelect>
            )}
            <button type="button" className="btn btn-sm btn-primary settings-detail-6" disabled={testLoading || (explicit && !selectedProbeModel)}
              onClick={handleTestConnection}>
              {testLoading ? <Loader2 size={13} className="spin" /> : <PlayCircle size={13} />}
              <span>测试当前服务连通性</span>
            </button>
          </div>
          {testResult && (
            <div className={`settings-test-status ${testResult.ok ? 'success' : 'error'}`}>
              {testResult.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
              <span>{testResult.ok ? `连接成功 (延迟: ${testResult.latency_ms ?? 0}ms)` : `连接失败: ${operatorMessage(testResult.reason, '请检查连接设置后重试')}`}</span>
            </div>
          )}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title">
          <span>三席独立任务绑定</span>
          {!explicit && <button type="button" className="btn btn-sm btn-ghost" onClick={enableExplicitRoutes}>启用三路模型绑定</button>}
        </div>
        <div className="settings-grid-3">
          {routeIds.map((routeId, index) => {
            const route = config.agents?.routes?.[routeId];
            const providerId = route?.provider_id ?? [config.agents.ui_provider, config.agents.reasoning_provider, config.agents.review_provider][index];
            const providerModels = config.providers[providerId]?.models ?? {};
            return (
              <div className="settings-form-row" key={routeId}>
                <label className="settings-label">{ROUTE_LABELS[routeId]}</label>
                <UiSelect className="settings-select" aria-label={`${ROUTE_LABELS[routeId]}连接`} value={providerId}
                  onChange={(event) => explicit ? updateRoute(routeId, { provider_id: event.target.value, model_id: '' })
                    : handleSeatChange((['ui_provider', 'reasoning_provider', 'review_provider'] as const)[index], event.target.value)}>
                  {providerKeys.map((providerKey) => <option key={providerKey} value={providerKey}>{providerKey.toUpperCase()}</option>)}
                </UiSelect>
                {explicit && (
                  <>
                    <UiSelect className="settings-select" aria-label={`${ROUTE_LABELS[routeId]}模型`} value={route?.model_id ?? ''}
                      onChange={(event) => updateRoute(routeId, { model_id: event.target.value })}>
                      <option value="">选择模型</option>
                      {Object.keys(providerModels).map((modelId) => <option key={modelId} value={modelId}>{providerModels[modelId].name || modelId}</option>)}
                    </UiSelect>
                    <UiInput className="settings-input" type="number" min={1} aria-label={`${ROUTE_LABELS[routeId]}超时毫秒`}
                      value={route?.timeout_ms ?? 240000} onChange={(event) => updateRoute(routeId, { timeout_ms: Number(event.target.value) })} />
                  </>
                )}
                <div className="settings-label-sub">保存、应用、连接测试与真实业务验证分别留证</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
