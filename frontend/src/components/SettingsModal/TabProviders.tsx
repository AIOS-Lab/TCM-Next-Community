import { operatorMessage } from '../../lib/operatorMessage';
import { UiInput, UiSelect } from '../ui';
import React, { useEffect, useState } from 'react';
import builtinCatalog from '../../../../config/ui/provider-catalog.json';
import { buildAgentHelperPrompt, type ProviderCatalogData } from '../../features/onboarding/agentHelperPrompt';
import { apiGet, apiPost } from '../../lib/client';
import { Eye, EyeOff, CheckCircle2, AlertCircle, Loader2, PlayCircle, Copy, ExternalLink, ChevronDown } from 'lucide-react';
import type { ModelItemConfig, ProviderItemConfig, ProviderTestResult, SystemConfig } from './types';

interface TabProvidersProps {
  config: SystemConfig;
  onChange: (updated: SystemConfig) => void;
  saving?: boolean;
  onSaveAndApply?: (activeProviderKey: string) => void;
}

function emptyProvider(): ProviderItemConfig {
  return { api_base: '', api_key: '', model_chat: '', model_reasoner: '', enabled: true, models: {} };
}

export default function TabProviders({ config, onChange, saving = false, onSaveAndApply }: TabProvidersProps) {
  const [activeProviderKey, setActiveProviderKey] = useState<string>(() => Object.keys(config.providers)[0] || 'openai');
  const [showKey, setShowKey] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [probeModelId, setProbeModelId] = useState('');
  const [showPlatforms, setShowPlatforms] = useState(false);

  const [catalog, setCatalog] = useState<ProviderCatalogData>(builtinCatalog as ProviderCatalogData);
  const [copyStatus, setCopyStatus] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const loadCatalog = async () => {
    try {
      const data = await apiGet<ProviderCatalogData>('/system/cloud/providers', 10000);
      if (
        data?.schema_version === 'provider_catalog.v1' &&
        Array.isArray(data.providers) &&
        data.providers.length &&
        data.providers.every(
          (p) =>
            p.id &&
            p.name &&
            p.register_url?.startsWith('https://') &&
            p.api_base?.startsWith('https://') &&
            Array.isArray(p.api_key_steps),
        )
      ) {
        setCatalog(data);
      }
    } catch {
      /* 静默保留内置目录 */
    }
  };

  useEffect(() => {
    void loadCatalog();
  }, []);

  const prompt = buildAgentHelperPrompt(catalog);
  const currentProvider: ProviderItemConfig = config.providers?.[activeProviderKey] || emptyProvider();
  const explicit = Boolean(config.agents?.routes);
  const models = currentProvider.models ?? {};
  const selectedProbeModel = probeModelId || Object.keys(models)[0] || '';

  const updateProvider = (patch: Partial<ProviderItemConfig>, syncSeats = false) => {
    const nextProviders = { ...config.providers, [activeProviderKey]: { ...currentProvider, ...patch } };
    const shouldSyncSeat = (cur?: string) => syncSeats || !cur || !nextProviders[cur];
    const nextAgents = {
      ...config.agents,
      ui_provider: shouldSyncSeat(config.agents.ui_provider) ? activeProviderKey : config.agents.ui_provider,
      reasoning_provider: shouldSyncSeat(config.agents.reasoning_provider) ? activeProviderKey : config.agents.reasoning_provider,
      review_provider: shouldSyncSeat(config.agents.review_provider) ? activeProviderKey : config.agents.review_provider,
    };
    onChange({
      ...config,
      providers: nextProviders,
      agents: nextAgents,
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
      setTestResult({
        ok: false,
        provider: activeProviderKey,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestLoading(false);
    }
  };

  const providerKeys = Object.keys(config.providers);

  return (
    <div className="settings-tab-pane">
      {/* 顶部一行紧凑新手协助条：不抢占主表单视野 */}
      <div
        className="settings-helper-strip"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          padding: '10px 14px',
          borderRadius: 10,
          background: 'rgba(46, 125, 108, 0.08)',
          border: '1px solid var(--border)',
          marginBottom: 14,
          fontSize: 13,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span>还没有密钥或不太会配？</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setShowPlatforms((v) => !v)}
            aria-expanded={showPlatforms}
          >
            <span>{showPlatforms ? '收起推荐平台' : '挑选推荐平台领额度'}</span>
            <ChevronDown size={13} style={{ transform: showPlatforms ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }} />
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(prompt);
                setCopyStatus('已复制，粘贴到豆包/WorkBuddy即可');
              } catch {
                setCopyStatus('请展开推荐平台查看并手动复制');
              }
            }}
          >
            <Copy size={13} />
            <span>一键复制代配指令包</span>
          </button>
          {copyStatus && <span role="status" style={{ fontSize: 12, color: 'var(--accent)' }}>{copyStatus}</span>}
        </div>
      </div>

      {/* 按需展开的推荐平台列表（默认收起） */}
      {showPlatforms && (
        <div
          className="settings-section"
          style={{
            padding: 12,
            borderRadius: 10,
            border: '1px solid var(--border)',
            background: 'var(--bg-sunken)',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>推荐 OpenAI 兼容平台（点「选用」自动填好接口与默认模型）</strong>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await apiPost('/system/cloud/refresh', {});
                  await loadCatalog();
                } catch {
                  /* 忽略刷新错误 */
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              刷新列表
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {catalog.providers.map((entry) => (
              <div
                key={entry.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '6px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-panel)',
                  fontSize: 13,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                  <strong>{entry.name}</strong>
                  <span style={{ fontSize: 11, padding: '1px 6px', borderRadius: 999, background: 'rgba(46,125,108,0.16)', color: 'var(--accent)' }}>
                    {entry.badge}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <a className="btn btn-sm btn-ghost" href={entry.register_url} target="_blank" rel="noopener noreferrer">
                    <span>去注册</span>
                    <ExternalLink size={12} />
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={`选用${entry.name}`}
                    onClick={() => {
                      updateProvider(
                        {
                          api_base: entry.api_base,
                          model_chat: entry.default_chat_model,
                          model_reasoner: entry.default_reasoner_model,
                          models: explicit
                            ? {
                                ...models,
                                legacy_chat: { name: entry.default_chat_model },
                                legacy_reasoner: { name: entry.default_reasoner_model },
                              }
                            : {},
                        },
                        true,
                      );
                      setTestResult(null);
                    }}
                  >
                    选用此平台
                  </button>
                </div>
              </div>
            ))}
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '8px 0 0', lineHeight: 1.5 }}>{catalog.disclosure}</p>
          <details style={{ marginTop: 8, fontSize: 12 }}>
            <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>预览豆包 / WorkBuddy 代配指令</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginTop: 6, fontSize: 12 }}>{prompt}</pre>
          </details>
        </div>
      )}

      {/* 主接入表单：第一屏即完整可见 */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>模型服务接入 (BYOK)</span>
          <div className="settings-detail-35" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {providerKeys.map((providerKey) => (
              <button
                key={providerKey}
                type="button"
                className={`btn btn-sm ${activeProviderKey === providerKey ? 'btn-primary' : 'btn-ghost'}`}
                style={{ padding: '2px 8px', fontSize: 'var(--fs-11)' }}
                onClick={() => {
                  setActiveProviderKey(providerKey);
                  setProbeModelId('');
                  setTestResult(null);
                }}
              >
                {providerKey.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        {/* 快速选择平台（单行胶囊） */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>快捷填入：</span>
          {catalog.providers.map((entry) => (
            <button
              key={`quick-${entry.id}`}
              type="button"
              className="btn btn-sm btn-ghost"
              aria-label={`选用${entry.name}`}
              onClick={() => {
                updateProvider(
                  {
                    api_base: entry.api_base,
                    model_chat: entry.default_chat_model,
                    model_reasoner: entry.default_reasoner_model,
                    models: explicit
                      ? {
                          ...models,
                          legacy_chat: { name: entry.default_chat_model },
                          legacy_reasoner: { name: entry.default_reasoner_model },
                        }
                      : {},
                  },
                  true,
                );
                setTestResult(null);
              }}
            >
              {entry.name.split(' ')[0]}
            </button>
          ))}
          <select
            id="community-provider-template"
            aria-label="OpenAI 兼容接口预置模板"
            defaultValue=""
            className="settings-select"
            style={{ width: 'auto', minWidth: 130, height: 28, fontSize: 12 }}
            onChange={(event) => {
              const template = event.target.value;
              if (!template) return;
              setTestResult(null);
              updateProvider(
                {
                  api_base: template === 'openai' ? 'https://api.openai.com/v1' : template === 'deepseek' ? 'https://api.deepseek.com/v1' : '',
                  model_chat: template === 'deepseek' ? 'deepseek-chat' : template === 'openai' ? 'gpt-4o-mini' : '',
                  model_reasoner: template === 'deepseek' ? 'deepseek-reasoner' : template === 'openai' ? 'gpt-4o-mini' : '',
                  models: {},
                },
                true,
              );
            }}
          >
            <option value="">其他模板...</option>
            <option value="openai">OpenAI 官方</option>
            <option value="deepseek">DeepSeek</option>
            <option value="custom">自定义兼容端点</option>
          </select>
        </div>

        <div className="settings-form-row">
          <label className="settings-label" htmlFor="settings-api-base">服务接口地址 (API Base)</label>
          <UiInput
            id="settings-api-base"
            type="text"
            className="settings-input"
            value={currentProvider.api_base}
            onChange={(event) => updateProvider({ api_base: event.target.value })}
            placeholder="例如 https://api.siliconflow.cn/v1 或 https://api.deepseek.com/v1"
          />
        </div>

        <div className="settings-form-row">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
            <label className="settings-label" htmlFor="settings-api-key" style={{ margin: 0 }}>API 密钥凭据 (API Key)</label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={currentProvider.enabled ?? true}
                onChange={(event) => updateProvider({ enabled: event.target.checked })}
                style={{ width: 14, height: 14, margin: 0, cursor: 'pointer' }}
              />
              <span>启用此连接</span>
            </label>
          </div>
          <div className="settings-input-group">
            <UiInput
              id="settings-api-key"
              type={showKey ? 'text' : 'password'}
              className="settings-input"
              value={currentProvider.api_key ?? ''}
              onChange={(event) => updateProvider({ api_key: event.target.value })}
              placeholder="粘贴您的 API Key（留空保存将保留已存密钥）"
            />
            <button
              type="button"
              className="settings-input-toggle"
              onClick={() => setShowKey(!showKey)}
              title={showKey ? '隐藏密钥' : '显示明文密钥'}
            >
              {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div className="settings-grid-2">
          <div className="settings-form-row">
            <label className="settings-label" htmlFor="settings-model-chat">日常对话模型 (Chat)</label>
            <UiInput
              id="settings-model-chat"
              type="text"
              className="settings-input"
              value={currentProvider.model_chat ?? ''}
              onChange={(event) => updateProvider({ model_chat: event.target.value })}
              placeholder="选好平台后自动预填"
            />
          </div>
          <div className="settings-form-row">
            <label className="settings-label" htmlFor="settings-model-reasoner">深度辨证模型 (Reasoner)</label>
            <UiInput
              id="settings-model-reasoner"
              type="text"
              className="settings-input"
              value={currentProvider.model_reasoner ?? ''}
              onChange={(event) => updateProvider({ model_reasoner: event.target.value })}
              placeholder="选好平台后自动预填"
            />
          </div>
        </div>

        <div className="settings-test-bar" style={{ marginTop: 12 }}>
          <div className="settings-detail-21" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={testLoading || (explicit && !selectedProbeModel)}
              onClick={handleTestConnection}
            >
              {testLoading ? <Loader2 size={13} className="spin" /> : <PlayCircle size={13} />}
              <span>测试当前服务连通性</span>
            </button>
            {onSaveAndApply && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={saving}
                onClick={() => onSaveAndApply(activeProviderKey)}
              >
                {saving ? <Loader2 size={13} className="spin" /> : null}
                <span>保存并自动配置三席</span>
              </button>
            )}
          </div>
          {testResult && (
            <div className={`settings-test-status ${testResult.ok ? 'success' : 'error'}`} style={{ marginTop: 8 }}>
              {testResult.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
              <span>
                {testResult.ok
                  ? `连接成功 (延迟: ${testResult.latency_ms ?? 0}ms)`
                  : `连接失败: ${operatorMessage(testResult.reason, '请检查连接设置后重试')}`}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 高级选项默认折叠：新手无需接触内部模型 ID 与推理档位 */}
      <details
        style={{
          marginTop: 12,
          padding: '10px 14px',
          borderRadius: 10,
          border: '1px solid var(--border)',
          background: 'var(--bg-sunken)',
        }}
      >
        <summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--text-muted)', fontWeight: 500 }}>
          高级：多模型路由与推理档位（新手无需修改）
        </summary>
        <div style={{ marginTop: 12 }}>
          <div className="settings-test-status" style={{ marginBottom: 10, fontSize: 12 }}>
            <span>执行模式：{config.agents.mode === 'provider' ? '真实模型模式' : '离线确定性模拟桩'}</span>
            <span className="settings-label-sub">（由服务端启动参数固定）</span>
          </div>
          {explicit && (
            <div>
              <div className="settings-section-title">
                <span>连接模型清单</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <UiSelect
                    className="settings-select"
                    aria-label="连接测试模型"
                    value={selectedProbeModel}
                    onChange={(event) => setProbeModelId(event.target.value)}
                  >
                    <option value="">选择测试模型</option>
                    {Object.keys(models).map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {models[modelId].name || modelId}
                      </option>
                    ))}
                  </UiSelect>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={addModel}>
                    新增模型
                  </button>
                </div>
              </div>
              {Object.entries(models).map(([modelId, model]) => (
                <div className="settings-grid-3" key={modelId} data-testid={`model-${modelId}`} style={{ marginBottom: 6 }}>
                  <UiInput className="settings-input" aria-label="模型 ID" value={modelId} readOnly />
                  <UiInput
                    className="settings-input"
                    aria-label="上游模型名"
                    value={model.name}
                    onChange={(event) => updateModel(modelId, { name: event.target.value })}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <UiInput
                      className="settings-input"
                      aria-label="推理档位"
                      value={model.reasoning_effort ?? ''}
                      placeholder="留空不发送"
                      onChange={(event) => updateModel(modelId, { reasoning_effort: event.target.value || null })}
                    />
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => removeModel(modelId)}>
                      移除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
