import { componentLabel } from '../../lib/operatorMessage';
import { UiInput } from '../ui';
import React, { useEffect, useState } from 'react';
import { RefreshCw, Server, Database, Shield, BookOpen, Scale } from 'lucide-react';
import type { ConfigView, HealthView, SystemConfig, TraditionalUnitRule } from './types';
import { apiGet } from '../../lib/client';

interface TabHealthProps {
  config: SystemConfig;
  onChange?: (config: SystemConfig) => void;
  savedConfig?: SystemConfig | null;
  runtimeRules?: ConfigView['runtime_unit_rules'];
}

export default function TabHealth({ config, onChange, savedConfig, runtimeRules }: TabHealthProps) {
  const [health, setHealth] = useState<HealthView | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [lastCheckTime, setLastCheckTime] = useState<string>('');

  const fetchHealth = async () => {
    setLoading(true);
    try {
      const data = await apiGet<HealthView>('/system/health');
      setHealth(data && data.schema_version === 'sample_health.v1' ? data : null);
      const now = new Date();
      setLastCheckTime(now.toLocaleTimeString('zh-CN', { hour12: false }));
    } catch {
      setHealth(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchHealth();
  }, []);

  const components = health?.components ?? {};
  const sidecarOk = components.sidecar?.status === 'ready';
  const ovHealth = components.sqlite ?? components.storage;
  const ovOk = ovHealth?.status === 'ready';
  const pendingRestart = health?.pending_restart ?? [];
  const repairMode = health?.startup_mode === 'repair';
  const units = config.traditional_units ?? { default_action: 'preserve_raw' as const, version: 'v1', rules: [] };
  const describeWeights = (value: SystemConfig['weights_and_measures'] | null | undefined) => value
    ? `${value.standard}（一两 ${value.liang_to_gram} 克，一钱 ${value.qian_to_gram} 克）` : '未知';
  const ruleLabels = { unit: '单位', basis: '依据', source: '来源', rule_version: '规则版本',
    herb: '药味', form: '炮制形式', text_source: '文本来源' };
  const updateRule = (index: number, patch: Partial<TraditionalUnitRule>) => {
    onChange?.({ ...config, traditional_units: { ...units, rules: units.rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) } });
  };

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div>已保存规则版本：{savedConfig?.traditional_units?.version ?? '未知'}；度量衡：{describeWeights(savedConfig?.weights_and_measures)}</div>
        <div>当前生效规则版本：{runtimeRules?.traditional_units_version ?? '未知'}；度量衡：{describeWeights(runtimeRules?.weights_and_measures)}</div>
      </div>
      {(repairMode || pendingRestart.length > 0) && (
        <div className="settings-section" style={{ color: repairMode ? 'var(--danger)' : 'var(--warning)' }}>
          {repairMode
            ? '设置需要修复，请检查当前设置后重新保存。'
            : `以下组件已保存但需受控重启后生效：${pendingRestart.map(componentLabel).join('、')}`}
        </div>
      )}
      {/* 1. 核心进程实时健康状态 */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>核心独立常驻服务监控</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost settings-detail-14"

            onClick={fetchHealth}
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            <span>{loading ? '检测中' : '刷新探针'}</span>
            {lastCheckTime && <span className="settings-detail-15">({lastCheckTime})</span>}
          </button>
        </div>

        <div className="settings-grid-3">
          {/* Sidecar */}
          <div className="settings-card">
            <div className="settings-card-header">
              <div className="settings-detail-16">
                <Server size={14} color="var(--accent)" />
                <span className="settings-detail-17">分析服务</span>
              </div>
              <span className={`settings-badge ${sidecarOk ? 'healthy' : 'offline'}`}>
                {sidecarOk ? '在线' : '探针未就绪'}
              </span>
            </div>
            <div className="settings-detail-18">
              端口: {config.server?.port ?? 18000} · 版本: {config.version ?? '0.1.0'}
            </div>
            <div className="settings-label-sub">
              为分析流程提供计算与保存支持
            </div>
          </div>

          {/* OpenViking */}
          <div className="settings-card">
            <div className="settings-card-header">
              <div className="settings-detail-16">
                <Database size={14} color="var(--accent)" />
                <span className="settings-detail-17">知识与档案存储</span>
              </div>
              <span className={`settings-badge ${ovOk ? 'healthy' : ovHealth ? 'degraded' : ''}`}>
                {ovOk ? '本地存储就绪' : ovHealth ? '本地存储待检查' : '待检查'}
              </span>
            </div>
            <div className="settings-detail-18">
              社区版单文件 SQLite 本地存储
            </div>
            <div className="settings-label-sub">
              {ovOk
                ? 'SQLite 本地档案存储'
                : '请刷新本地存储检查，无需启动额外存储服务'}
            </div>
          </div>

          {/* 安全前门 */}
          <div className="settings-card">
            <div className="settings-card-header">
              <div className="settings-detail-16">
                <Shield size={14} color="var(--accent)" />
                <span className="settings-detail-17">安全前门守卫</span>
              </div>
              <span className={`settings-badge ${components.safety?.status === 'ready' ? 'healthy' : 'degraded'}`}>
                {components.safety?.status === 'ready' ? '守护中' : '未验证'}
              </span>
            </div>
            <div className="settings-detail-18">
              10 类危急重症红旗 · 十八反十九畏
            </div>
            <div className="settings-label-sub">
              本地确定性硬拦截，绝不放行毒性配伍
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>知识检索模型状态</span></div>
        <div className="settings-grid-3">
          {['摘要', '查询规划', '嵌入'].map((label) => (
            <div className="settings-card" key={label}>
              <div className="settings-card-header"><span className="settings-detail-17">{label}</span><span className="settings-badge degraded">只读</span></div>
              <div className="settings-detail-18">模型设置由知识服务单独管理</div>
              <div className="settings-label-sub">运行证据：未知</div>
            </div>
          ))}
        </div>
        <div className="settings-input-hint">分析服务的设置保存或连接测试，不代表知识服务已使用相同模型。</div>
      </div>

      {/* 2. 医学资料与知识资产 */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>装载知识资产与度量衡规范</span>
        </div>

        <div className="settings-grid-2">
          <div className="settings-card">
            <div className="settings-card-header">
              <div className="settings-detail-16">
                <BookOpen size={14} color="var(--accent)" />
                <span className="settings-detail-17">规范化中医药数据资产</span>
              </div>
              <span className="settings-badge primary">
                就绪
              </span>
            </div>
            <div className="settings-detail-19">
              <div>• 方剂库：<strong>33,800</strong> 首历代规范化方剂集（752 首核心经方深度标注）</div>
              <div>• 古籍库：<strong>701</strong> 部历代原典切片 + <strong>39</strong> 部核心经典全文检索</div>
              <div>• 规则库：十八反十九畏硬性禁忌结构化规则已就绪</div>
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-card-header">
              <div className="settings-detail-16">
                <Scale size={14} color="var(--accent)" />
                <span className="settings-detail-17">古代度量衡法定折算标准</span>
              </div>
              <span className="settings-badge primary">
                汉制基准
              </span>
            </div>
            <div className="settings-detail-19">
              <label>一两（克）<UiInput type="number" min="0.001" aria-label="一两克数" value={config.weights_and_measures.liang_to_gram} onChange={e => onChange?.({ ...config, weights_and_measures: { ...config.weights_and_measures, liang_to_gram: Number(e.target.value) } })} /></label>
              <label>一钱（克）<UiInput type="number" min="0.001" aria-label="一钱克数" value={config.weights_and_measures.qian_to_gram} onChange={e => onChange?.({ ...config, weights_and_measures: { ...config.weights_and_measures, qian_to_gram: Number(e.target.value) } })} /></label>
              <div>• 规范依据：《伤寒杂病论》经方剂量统一换算规范（自适应剂数推导真源）</div>
            </div>
          </div>
        </div>
        <div className="settings-card">
          <label>规则版本 <UiInput aria-label="规则版本" value={units.version} onChange={e => onChange?.({ ...config, traditional_units: { ...units, version: e.target.value } })} /></label>
          <div>无适用规则时保留原单位</div>
          {units.rules.map((rule, index) => <div key={index}>
            {(['unit', 'basis', 'source', 'rule_version'] as const).map(key => <label key={key}>{ruleLabels[key]}<UiInput aria-label={`${index + 1} ${ruleLabels[key]}`} value={rule[key]} onChange={e => updateRule(index, { [key]: e.target.value })} /></label>)}
            <label>每单位克数<UiInput type="number" aria-label={`${index + 1} 每单位克数`} value={rule.grams_per_unit} onChange={e => updateRule(index, { grams_per_unit: Number(e.target.value) })} /></label>
            {(['herb', 'form', 'text_source'] as const).map(key => <label key={key}>{ruleLabels[key]}<UiInput aria-label={`${index + 1} ${ruleLabels[key]}`} value={rule.applicability[key] ?? ''} onChange={e => updateRule(index, { applicability: { ...rule.applicability, [key]: e.target.value || null } })} /></label>)}
            <label><UiInput type="checkbox" checked={rule.enabled} onChange={e => updateRule(index, { enabled: e.target.checked })} />启用</label>
            <button type="button" onClick={() => onChange?.({ ...config, traditional_units: { ...units, rules: units.rules.filter((_, i) => i !== index) } })}>删除规则</button>
          </div>)}
          <button type="button" onClick={() => onChange?.({ ...config, traditional_units: { ...units, rules: [...units.rules, { unit: '', grams_per_unit: 1, basis: '', source: '', rule_version: units.version, applicability: { herb: null, form: null, text_source: null }, enabled: true }] } })}>添加规则</button>
        </div>
      </div>
    </div>
  );
}
