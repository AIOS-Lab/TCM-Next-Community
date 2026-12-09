import { operatorMessage } from '../../lib/operatorMessage';
import { UiInput } from '../ui';
import React, { useEffect, useState } from 'react';
import { Key, ShieldCheck, Sparkles, RefreshCw } from 'lucide-react';
import type { CapabilitiesView } from './types';
import { apiGet, apiPost } from '../../lib/client';

const FEATURE_LABELS: Record<string, string> = {
  analysis: '辨证推演与审验',
  knowledge: '古籍与方剂检索',
  cpm: '中成药伴生推演',
  longitudinal: '纵向健康档案',
};

const REASON_LABELS: Record<string, string> = {
  feature_not_entitled: '未授权',
  feature_dependency_unready: '依赖未就绪',
  feature_preference_disabled: '已被偏好关闭',
};

export default function TabLicense() {
  const [caps, setCaps] = useState<CapabilitiesView | null>(null);
  const [couponCode, setCouponCode] = useState<string>('');
  const [redeemNotice, setRedeemNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);

  const refresh = async () => {
    setLoading(true);
    try {
      const data = await apiGet<CapabilitiesView>('/system/capabilities');
      setCaps(data && data.schema_version === 'sample_capabilities.v1' ? data : null);
    } catch {
      setCaps(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = couponCode.trim();
    if (!code) {
      setRedeemNotice('请输入授权码');
      return;
    }
    setBusy(true);
    setRedeemNotice(null);
    try {
      const resp = await apiPost<{ result?: string; code?: string; message?: string }>(
        '/system/authorization/test-fixture',
        { code },
      );
      if (resp && resp.result === 'registered') {
        await refresh();
        setCouponCode('');
        setRedeemNotice('授权已登记并生效（本地测试通道）');
      } else {
        setRedeemNotice(`激活失败：${resp?.message || resp?.code || '无效或已过期的授权码'}`);
      }
    } catch (err) {
      setRedeemNotice(`激活失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const auth = caps?.authorization;
  const stateLabel =
    !auth
      ? '授权状态不可读'
      : auth.state === 'test_loaded'
        ? '已授权'
        : auth.state === 'expired'
          ? '授权已过期'
          : auth.state === 'invalid'
            ? '授权码无效'
            : '未授权';
  const stateBadgeClass = auth?.state === 'test_loaded' ? 'healthy' : 'degraded';
  const validUntil = auth?.valid_until_ms
    ? new Date(auth.valid_until_ms).toLocaleDateString('zh-CN')
    : null;
  const features = caps?.features ?? [];

  return (
    <div className="settings-tab-pane">
      {/* 1. 当前版本权益状态（真实读取 /system/capabilities） */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>当前授权与版本权益</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost settings-detail-14"

            onClick={refresh}
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            <span>{loading ? '读取中' : '刷新状态'}</span>
          </button>
        </div>

        <div className="settings-card settings-detail-20">
          <div className="settings-card-header">
            <div className="settings-detail-21">
              <Sparkles size={16} color="var(--accent)" />
              <span className="settings-detail-22">{stateLabel}</span>
            </div>
            <span className={`settings-badge ${stateBadgeClass}`}>
              {auth?.source === 'test_fixture' ? '本地测试授权' : '未登记授权'}
              {validUntil ? ` · 有效期至 ${validUntil}` : ''}
            </span>
          </div>
          <div className="settings-detail-23">
            授权与功能依赖分四层判定：权益、运行依赖、用户偏好与安全不变量。安全门（急症红旗、十八反十九畏、事实确认）
            始终强制开启，不受授权或偏好影响。
          </div>
          <div className="settings-detail-24">
            {features.length === 0 ? (
              <span className="settings-detail-15">尚未取得能力清单</span>
            ) : (
              features.map((feature) => (
                <div className="settings-detail-25" key={feature.feature_id}>
                  <span className="settings-detail-26">{FEATURE_LABELS[feature.feature_id] ?? feature.feature_id}</span>
                  <span style={{ color: feature.available ? 'var(--success)' : 'var(--text-muted)' }}>
                    {feature.available
                      ? '可用'
                      : REASON_LABELS[feature.reason_code ?? ''] ?? feature.reason_code ?? '不可用'}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* 2. 授权码登记通道（本地测试授权，真实调用后端） */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>商业专业版卡密激活通道</span>
        </div>

        <form onSubmit={handleRedeem} className="settings-card">
          <div className="settings-form-row">
            <label className="settings-label" htmlFor="settings-license-code">卡密激活码 (Activation Key)</label>
            <div className="settings-detail-27">
              <UiInput
                id="settings-license-code"
                type="text"
                className="settings-input settings-detail-28"

                placeholder="例如 TCM-B800-DF61-2026"
                value={couponCode}
                onChange={(e) => {
                  setCouponCode(e.target.value);
                  setRedeemNotice(null);
                }}
              />
              <button type="submit" className="btn btn-primary settings-detail-29" disabled={busy}>
                <Key className="settings-detail-30" size={13} />
                <span>{busy ? '登记中' : '激活兑换'}</span>
              </button>
            </div>
          </div>

          {redeemNotice && (
            <div
 className="settings-detail-31"
            >
              {operatorMessage(redeemNotice)}
            </div>
          )}

          <div className="settings-input-hint">
            当前为本地测试授权通道：授权码只在本机校验并落地，不联网签发。真实商业授权服务接入前，
            该通道用于验证四层门控链路，不代表已具备生产授权能力。
          </div>
        </form>
      </div>

      {/* 3. 隐私与数据安全守护 */}
      <div className="settings-section">
        <div className="settings-section-title">
          <span>隐私与合规守护承诺</span>
        </div>

        <div className="settings-card">
          <div className="settings-detail-32">
            <ShieldCheck size={15} color="var(--accent)" />
            <span className="settings-detail-17">档案数据零上传与物理隔离</span>
          </div>
          <div className="settings-detail-23">
            <div>• 档案姓名与手机号码已由前门输入白名单 100% 物理隔离，绝对不进入任何大模型上下文或日志；</div>
            <div>• 分析草稿与正式健康档案仅保存在您本地的 OpenViking 存储空间中，不与任何外部第三方服务器同步；</div>
            <div>• 大模型调用直接通过您配置的本地或私有 API 网关通信，无中间商转接。</div>
          </div>
        </div>
      </div>
    </div>
  );
}
