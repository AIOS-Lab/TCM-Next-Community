import { componentLabel } from '../../lib/operatorMessage';
import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import type { HealthView, SystemConfig } from './types';
import { apiGet } from '../../lib/client';

interface TabDiagnosticsProps {
  config: SystemConfig;
}

const STATUS_LABEL: Record<string, string> = {
  ready: '正常',
  missing: '缺失',
  unavailable: '不可用',
  failed: '异常',
  unknown: '未确认',
  checking: '检查中',
};

export default function TabDiagnostics({ config }: TabDiagnosticsProps) {
  const [health, setHealth] = useState<HealthView | null>(null);
  const [loading, setLoading] = useState(false);
  const [checkedAt, setCheckedAt] = useState('');

  const refresh = async () => {
    setLoading(true);
    try {
      const data = await apiGet<HealthView>('/system/health');
      setHealth(data && data.schema_version === 'sample_health.v1' ? data : null);
      setCheckedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } catch {
      setHealth(null);
      setCheckedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  const components = Object.entries(health?.components ?? {});
  const readyCount = components.filter(([, item]) => item.status === 'ready').length;

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div className="settings-section-title">
          <span>当前运行状态</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> {loading ? '检查中' : '刷新'}
          </button>
        </div>
        <div className="settings-card">
          <div className="settings-card-header">
            <div className="settings-detail-7">
              <Activity size={14} color="var(--accent)" /> 服务与组件
            </div>
            <span className={`settings-badge ${health ? 'healthy' : 'degraded'}`}>
              {health ? `${readyCount}/${components.length} 正常` : '状态暂不可读'}
            </span>
          </div>
          {health ? (
            <div className="settings-detail-11">
              <div>启动模式：{health.startup_mode === 'repair' ? '修复模式' : '正常'}</div>
              <div>设置保存状态：{health.saved_revision ? '已取得' : '未取得'}</div>
              <div>当前生效状态：{health.runtime_revision ? '已取得' : '未取得'}</div>
              <div>待重启生效：{health.pending_restart.length > 0 ? health.pending_restart.map(componentLabel).join('、') : '无'}</div>
              {checkedAt && <div className="settings-label-sub">本次检查：{checkedAt}</div>}
            </div>
          ) : (
            <div className="settings-label-sub">健康状态读取失败，请确认服务是否在线后重试。</div>
          )}
        </div>
      </div>

      {components.length > 0 && (
        <div className="settings-section">
          <div className="settings-section-title"><span>组件状态</span></div>
          <div className="settings-card">
            <div className="settings-detail-11">
              {components.map(([key, item]) => (
                <div className="settings-detail-12" key={key}>
                  <span>{componentLabel(key)}</span>
                  <span style={{ color: item.status === 'ready' ? 'var(--success)' : 'var(--warning)' }}>
                    {STATUS_LABEL[item.status] ?? '未确认'}

                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="settings-section">
        <div className="settings-section-title"><span>维护边界</span></div>
        <div className="settings-card">
          <div className="settings-label-sub">
            本页只展示本机服务状态与设置状态，不读取健康档案正文、姓名、手机号、诉求原文、密钥或完整模型上下文。
            诊断包导出与错误时间线尚未接入公开能力，因此这里不提供可点击入口；需要排障时请保留当前运行状态与检查时间。
          </div>
          <div className="settings-detail-13">
            当前版本：{config.app_name} {config.version}
          </div>
        </div>
      </div>
    </div>
  );
}
