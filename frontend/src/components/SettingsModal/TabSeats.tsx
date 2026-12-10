import React from 'react';
import { UiInput, UiSelect } from '../ui';
import type { AgentsConfig, ProviderItemConfig, RouteConfig, SystemConfig } from './types';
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
    intake: { provider_id: providerFor('intake'), model_id: modelFor('intake'), timeout_ms: 60000 },
    reasoning: { provider_id: providerFor('reasoning'), model_id: modelFor('reasoning'), timeout_ms: 60000 },
    review: { provider_id: providerFor('review'), model_id: modelFor('review'), timeout_ms: 60000 },
  };
}

export default function TabSeats({ config, onChange }: { config: SystemConfig; onChange: (config: SystemConfig) => void }) {
const explicit = Boolean(config.agents.routes);
const providerKeys = Object.keys(config.providers);
const routeIds: Array<'intake' | 'reasoning' | 'review'> = ['intake', 'reasoning', 'review'];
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

return <div className="settings-tab-pane"><p>采集席 / 推理辨证席 / 独立复核席：新建单席默认超时 60 秒，最大重试 2 次；已有超时保留，以实际运行配置为准。</p>      <div className="settings-section">
        <div className="settings-section-title">
          <span>三席独立任务绑定</span>
          {!explicit && <button type="button" className="btn btn-sm btn-ghost" onClick={enableExplicitRoutes}>启用三路模型绑定</button>}
        </div>
        <div className="settings-grid-3">
          {routeIds.map((routeId, index) => {
            const route = config.agents?.routes?.[routeId];
            const rawProviderId = route?.provider_id ?? [config.agents.ui_provider, config.agents.reasoning_provider, config.agents.review_provider][index];
            const providerId = rawProviderId && config.providers[rawProviderId] ? rawProviderId : (providerKeys[0] ?? '');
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
</div>;
}
