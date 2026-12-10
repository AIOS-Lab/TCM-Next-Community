import React, { useEffect, useState } from 'react';
import { apiGet, apiPatch } from '../../lib/client';

interface CloudStatus { client_id: string; telemetry_enabled: boolean; cloud_enabled: boolean }
export function TelemetryPreferences() {
  const [status, setStatus] = useState<CloudStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void apiGet<CloudStatus>('/system/cloud/status', 10000).then((data) => {
      if (active && typeof data?.telemetry_enabled === 'boolean') setStatus(data);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const enabled = Boolean(status?.telemetry_enabled);

  return (
    <section className="settings-section">
      <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13 }}>匿名安装与运行统计</strong>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {status ? (enabled ? '已开启' : '已关闭') : '暂不可读'}
            </span>
            {message && <span role="status" style={{ fontSize: 12, color: 'var(--accent)' }}>{message}</span>}
          </div>
          <button
            type="button"
            role="switch"
            aria-label="匿名安装与运行统计"
            aria-checked={enabled}
            disabled={!status || busy}
            onClick={async () => {
              if (!status) return;
              setBusy(true);
              try {
                const next = await apiPatch<CloudStatus>('/system/cloud/telemetry', { telemetry_enabled: !status.telemetry_enabled }, 10000);
                if (typeof next?.telemetry_enabled === 'boolean') {
                  setStatus({ ...status, ...next });
                  setMessage('已更新');
                } else {
                  setMessage('暂未确认变更');
                }
              } catch {
                setMessage('暂未确认变更');
              } finally {
                setBusy(false);
              }
            }}
            style={{
              position: 'relative',
              width: 40,
              height: 22,
              borderRadius: 999,
              border: '1px solid var(--border)',
              background: enabled ? 'var(--accent, #2e7d6c)' : 'var(--bg-sunken, rgba(255,255,255,0.12))',
              cursor: !status || busy ? 'not-allowed' : 'pointer',
              transition: 'background 0.15s ease',
              padding: 0,
              flexShrink: 0,
            }}
          >
            <span
              style={{
                position: 'absolute',
                top: 2,
                left: enabled ? 20 : 2,
                width: 16,
                height: 16,
                borderRadius: '50%',
                background: '#ffffff',
                transition: 'left 0.15s ease',
              }}
            />
          </button>
        </div>

        <details style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          <summary style={{ cursor: 'pointer' }}>隐私说明与本机随机标识</summary>
          <p style={{ margin: '6px 0 4px', lineHeight: 1.55 }}>
            仅发送随机标识、安装/运行事件、版本及系统类型（每日最多一次）；绝不上传健康档案、四诊记录、研析结果、API 密钥或硬件序列号。关闭后立即停止，不影响本地功能。
          </p>
          <p style={{ margin: 0 }}>
            本机随机 client_id：<code>{status?.client_id || '暂不可读'}</code>
            {status && !status.cloud_enabled ? '（云端连接已关闭，当前不发送统计）' : ''}
          </p>
        </details>
      </div>
    </section>
  );
}
import { Check, Layout, Moon, Sun, Type } from 'lucide-react';
import { useWorkbenchStore, type FontScale } from '../../store/useWorkbenchStore';

const FONT_LABEL: Record<FontScale, string> = { sm: '小', md: '标准', lg: '大' };

export default function TabPreferences() {
  const theme = useWorkbenchStore((s) => s.theme);
  const setTheme = useWorkbenchStore((s) => s.setTheme);
  const fontScale = useWorkbenchStore((s) => s.fontScale);
  const setFontScale = useWorkbenchStore((s) => s.setFontScale);
  const [layoutReset, setLayoutReset] = useState(false);

  const handleResetLayout = () => {
    try {
      localStorage.removeItem('tcm-next.railCollapsed');
      const store = useWorkbenchStore.getState();
      store.setRailCollapsed(false);
      store.setFoldedSplit({ center: 6, artifact: 4 });
      store.convergeLayout();
      setLayoutReset(true);
      setTimeout(() => setLayoutReset(false), 2500);
    } catch {
      // 本地偏好不可写时保持当前布局，不假报已重置
    }
  };

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div className="settings-section-title"><span>工作台显示偏好</span></div>
        <div className="settings-card">
          <div className="settings-form-row">
            <span className="settings-label">界面主题</span>
            <div className="settings-radio-group" role="group" aria-label="界面主题">
              <button
                type="button"
                className={`settings-radio-pill${theme === 'light' ? ' active' : ''}`}
                aria-pressed={theme === 'light'}
                onClick={() => setTheme('light')}
              >
                <Sun size={13} /> 浅色宣纸
              </button>
              <button
                type="button"
                className={`settings-radio-pill${theme === 'dark' ? ' active' : ''}`}
                aria-pressed={theme === 'dark'}
                onClick={() => setTheme('dark')}
              >
                <Moon size={13} /> 深色墨阶
              </button>
            </div>
          </div>

          <div className="settings-form-row settings-detail-33">
            <span className="settings-label"><Type size={13} /> 全局字号</span>
            <div className="settings-radio-group" role="group" aria-label="全局字号">
              {(['sm', 'md', 'lg'] as FontScale[]).map((scale) => (
                <button
                  key={scale}
                  type="button"
                  className={`settings-radio-pill${fontScale === scale ? ' active' : ''}`}
                  aria-pressed={fontScale === scale}
                  onClick={() => setFontScale(scale)}
                >
                  {FONT_LABEL[scale]}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-input-hint">
            这些偏好只改变显示方式，不改变健康档案、四诊事实、AI 建议或归档记录。
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>信息层级约定</span></div>
        <div className="settings-card">
          <div className="settings-label-sub">
            中栏只承载当前任务；右栏直接展示本次建议的药味与煎服说明，以及需要操作者确认的动作。
            安全提醒、审核异议与保存失败说明不会被折叠隐藏。
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>布局恢复</span></div>
        <div className="settings-card">
          <div className="settings-detail-7">
            <Layout size={14} color="var(--accent)" />
            <span>恢复三栏默认布局</span>
          </div>
          <div className="settings-label-sub">
            恢复为展开三栏，中栏与右栏回到默认 6:4 分割比例，不修改任何档案记录。
          </div>
          <div>
            <button
              type="button"
              className="btn btn-sm btn-ghost settings-detail-34"
              onClick={handleResetLayout}

            >
              {layoutReset ? <Check className="settings-detail-10" size={12} /> : null}
              <span>{layoutReset ? '布局已重置' : '重置为默认比例'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
