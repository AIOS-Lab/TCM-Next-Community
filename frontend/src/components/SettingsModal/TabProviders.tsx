import { operatorMessage } from '../../lib/operatorMessage';
import { UiInput, UiSelect } from '../ui';
import React, { useEffect, useState } from 'react';
import builtinCatalog from '../../../../config/ui/provider-catalog.json';
import { buildAgentHelperPrompt, type ProviderCatalogData } from '../../features/onboarding/agentHelperPrompt';
import { apiGet } from '../../lib/client';
import { Eye, EyeOff, CheckCircle2, AlertCircle, Loader2, PlayCircle } from 'lucide-react';
import type { ModelItemConfig, ProviderItemConfig, ProviderTestResult, SystemConfig } from './types';
import { apiPost } from '../../lib/client';

interface TabProvidersProps {
  config: SystemConfig;
  onChange: (updated: SystemConfig) => void;
}

function emptyProvider(): ProviderItemConfig {
  return { api_base: '', api_key: '', model_chat: '', model_reasoner: '', enabled: true, models: {} };
}

export default function TabProviders({ config, onChange }: TabProvidersProps) {
  const [activeProviderKey, setActiveProviderKey] = useState<string>(() => Object.keys(config.providers)[0] || 'openai');
  const [showKey, setShowKey] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [probeModelId, setProbeModelId] = useState('');

  const [catalog, setCatalog] = useState<ProviderCatalogData>(builtinCatalog);
  const [copyStatus, setCopyStatus] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const loadCatalog = async () => {
    try {
      const data = await apiGet<ProviderCatalogData>('/system/cloud/providers', 10000);
      if (data?.schema_version === 'provider_catalog.v1' && Array.isArray(data.providers) && data.providers.length && data.providers.every(p => p.id && p.name && p.register_url?.startsWith('https://') && p.api_base?.startsWith('https://') && Array.isArray(p.api_key_steps))) setCatalog(data);
    } catch { /* 静默保留内置目录 */ }
  };
  useEffect(() => { void loadCatalog(); }, []);
  const prompt = buildAgentHelperPrompt(catalog);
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


  return (
    <div className="settings-tab-pane">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
        <section className="settings-card" style={{ flex: '1 1 280px', minWidth: 0 }}>
          <h3>还没有 AI 密钥？选一家平台快速注册</h3>
          <button type="button" disabled={refreshing} onClick={async () => { setRefreshing(true); try { await apiPost('/system/cloud/refresh', {}); await loadCatalog(); } catch {} finally { setRefreshing(false); } }}>刷新列表</button>
          <p>{catalog.disclosure}</p>
          {catalog.providers.map(entry => <article key={entry.id}>
            <strong>{entry.name}</strong> <span>{entry.badge}</span><p>{entry.description}</p>
            <a href={entry.register_url} target="_blank" rel="noopener noreferrer">去注册</a>{' '}
            <button type="button" aria-label={`选用${entry.name}`} onClick={() => { updateProvider({ api_base: entry.api_base, model_chat: entry.default_chat_model, model_reasoner: entry.default_reasoner_model, models: explicit ? { ...models, legacy_chat: { name: entry.default_chat_model }, legacy_reasoner: { name: entry.default_reasoner_model } } : {} }); setTestResult(null); }}>选用此平台</button>
          </article>)}
        </section>
        <section className="settings-card" style={{ flex: '1 1 280px', minWidth: 0 }}>
          <h3>不会自己配？让豆包 / WorkBuddy 帮您配</h3>
          <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(prompt); setCopyStatus('已复制'); } catch { setCopyStatus('请展开预览，手动复制'); } }}>一键复制代配指令包</button>
          <span role="status">{copyStatus}</span>
          <details><summary>预览代配指令</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{prompt}</pre></details>
        </section>
      </div>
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

    </div>
  );
}
