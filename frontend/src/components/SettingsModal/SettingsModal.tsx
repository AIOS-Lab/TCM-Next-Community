import { operatorMessage } from '../../lib/operatorMessage';
import React, { useEffect, useRef, useState } from 'react';
import { X, Cpu, Activity, Info, Settings, Loader2, Save, SlidersHorizontal, User, FolderOpen, GitBranch, BookOpen } from 'lucide-react';
import type { ConfigView, ConfigWriteError, ConfigWriteResponse, SettingsTabId, SystemConfig } from './types';
import TabSeats from './TabSeats';
import TabKnowledge from './TabKnowledge';
import TabProviders from './TabProviders';
import TabHealth from './TabHealth';
import TabAbout from './TabAbout';
import TabPreferences from './TabPreferences';
import TabOperator from './TabOperator';
import TabData from './TabData';
import TabDiagnostics from './TabDiagnostics';
import { buildConfigWrite, toEditableConfig } from './configContract';
import { apiGet, apiPost, apiPut } from '../../lib/client';
import './SettingsModal.css';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

function describeWriteError(resp: ConfigWriteError | null | undefined): string {
  if (!resp) return '服务端未返回可识别的配置响应';
  return operatorMessage(resp.message || resp.detail, '设置未被接受，请检查修改内容后重试。');
}

export default function SettingsModal({ isOpen, onClose }: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>('providers');
  const [config, setConfig] = useState<SystemConfig | null>(null);
  const [initialConfig, setInitialConfig] = useState<SystemConfig | null>(null);
  const [configView, setConfigView] = useState<ConfigView | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const model = () => setActiveTab('providers');
    window.addEventListener('tcm:settings-model', model);
    return () => window.removeEventListener('tcm:settings-model', model);
  }, []);

  // 打开时拉取系统配置视图（sample_config_view.v1）
  useEffect(() => {
    if (!isOpen) return;
    let isMounted = true;
    setLoading(true);
    setErrorMsg(null);
    setSaveSuccessMsg(null);

    apiGet<ConfigView>('/system/config')
      .then((data) => {
        if (!isMounted) return;
        if (!data || data.schema_version !== 'sample_config_view.v1' || !data.config_public) {
          setErrorMsg('系统设置暂时无法读取，请刷新后重试');
          setConfig(null);
          return;
        }
        const editable = toEditableConfig(data);
        setConfigView(data);
        setConfig(editable);
        setInitialConfig(editable);
      })
      .catch((err) => {
        if (!isMounted) return;
        setErrorMsg(`无法拉取系统配置: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen]);

  // 打开时保存触发点、聚焦关闭按钮并把 Tab 限制在弹窗内；关闭时把焦点还给原触发点。
  useEffect(() => {
    if (!isOpen) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => closeButtonRef.current?.focus(), 0);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getAttribute('aria-hidden') !== 'true' && el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      restoreFocusRef.current?.focus?.();
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const syncSeatsWithProvider = (cfg: SystemConfig, preferredProvider?: string): SystemConfig => {
    const providerKeys = Object.keys(cfg.providers || {});
    if (providerKeys.length === 0) return cfg;
    const fallbackKey =
      (preferredProvider && cfg.providers[preferredProvider] ? preferredProvider : undefined) ??
      providerKeys.find((k) => cfg.providers[k]?.enabled && cfg.providers[k]?.api_base) ??
      providerKeys[0];
    const resolveSeat = (current?: string) => (current && cfg.providers[current] ? current : fallbackKey);
    const nextAgents = {
      ...cfg.agents,
      ui_provider: resolveSeat(cfg.agents.ui_provider),
      reasoning_provider: resolveSeat(cfg.agents.reasoning_provider),
      review_provider: resolveSeat(cfg.agents.review_provider),
    };
    if (nextAgents.routes) {
      const p = cfg.providers[fallbackKey];
      const modelKeys = Object.keys(p?.models ?? {});
      const defaultChat = p?.models?.legacy_chat ? 'legacy_chat' : modelKeys[0] || '';
      const defaultReasoner = p?.models?.legacy_reasoner ? 'legacy_reasoner' : defaultChat;
      const fixRoute = (route: typeof nextAgents.routes.intake, defaultModel: string) => {
        const pid = resolveSeat(route.provider_id);
        const provModels = cfg.providers[pid]?.models ?? {};
        const mid = route.model_id && provModels[route.model_id] ? route.model_id : (pid === fallbackKey ? defaultModel : Object.keys(provModels)[0] || '');
        return { ...route, provider_id: pid, model_id: mid };
      };
      nextAgents.routes = {
        intake: fixRoute(nextAgents.routes.intake, defaultChat),
        reasoning: fixRoute(nextAgents.routes.reasoning, defaultReasoner),
        review: fixRoute(nextAgents.routes.review, defaultReasoner),
      };
    }
    return { ...cfg, agents: nextAgents };
  };

  const handleSave = async (autoApply = false, preferredProvider?: string) => {
    if (!config || !initialConfig || !configView) return;
    setSaving(true);
    setErrorMsg(null);
    setSaveSuccessMsg(null);
    try {
      const synced = syncSeatsWithProvider(config, preferredProvider);
      setConfig(synced);
      const payload = buildConfigWrite(initialConfig, synced, configView);
      const resp = await apiPut<ConfigWriteResponse & ConfigWriteError>('/system/config', payload);
      // 失败不假成功：只有拿到新 config_state 才算保存成功，其余一律如实报错。
      if (!resp || !resp.config_state) {
        setErrorMsg(`保存失败：${describeWriteError(resp)}`);
        return;
      }
      let finalState = resp.config_state;
      let finalResult = resp.result;
      if (autoApply && finalState.saved_revision) {
        const applyResp = await apiPost<ConfigWriteResponse & ConfigWriteError>('/system/config/apply', {
          target_revision: finalState.saved_revision,
        });
        if (applyResp?.config_state) {
          finalState = applyResp.config_state;
          finalResult = applyResp.result;
        }
      }
      const editable = toEditableConfig(finalState);
      setConfigView(finalState);
      setConfig(editable);
      setInitialConfig(editable);
      setSaveSuccessMsg(
        finalResult === 'pending_restart'
          ? '配置已保存；需受控重启后生效'
          : autoApply
            ? '配置已保存并生效，三席协同策略已自动完成绑定（可随时手动微调）'
            : '配置已保存，尚未应用',
      );
    } catch (err: unknown) {
      setErrorMsg(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleValidate = async () => {
    if (!config || !initialConfig || !configView) return;
    setSaving(true);
    setErrorMsg(null);
    setSaveSuccessMsg(null);
    try {
      const { config_patch, credential_updates } = buildConfigWrite(initialConfig, config, configView);
      const result = await apiPost<{ valid: boolean; errors: unknown[] }>('/system/config/validate', { config_patch, credential_updates });
      if (result?.valid) setSaveSuccessMsg('配置校验通过，可以保存');
      else setErrorMsg('配置校验未通过。请检查修改的设置后重试。');
    } catch (err: unknown) {
      setErrorMsg(`配置校验失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleApply = async () => {
    if (!configView?.saved_revision) return;
    setSaving(true);
    setErrorMsg(null);
    setSaveSuccessMsg(null);
    try {
      const resp = await apiPost<ConfigWriteResponse & ConfigWriteError>('/system/config/apply', {
        target_revision: configView.saved_revision,
      });
      if (!resp?.config_state) {
        setErrorMsg(`应用失败：${describeWriteError(resp)}`);
        return;
      }
      const editable = toEditableConfig(resp.config_state);
      setConfigView(resp.config_state);
      setConfig(editable);
      setInitialConfig(editable);
      setSaveSuccessMsg(resp.result === 'pending_restart' ? '已应用；需受控重启后生效' : '已应用当前保存代');
    } catch (err: unknown) {
      setErrorMsg(`应用失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const isModified = JSON.stringify(config) !== JSON.stringify(initialConfig);
  const isConfigTab = activeTab === 'providers' || activeTab === 'seats' || activeTab === 'diagnostics';

  return (
    <div
      className="settings-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div ref={dialogRef} className="settings-modal-container" role="dialog" aria-modal="true" data-testid="settings-dialog">
        {/* 标题栏 */}
        <div className="settings-modal-header">
          <div className="settings-modal-title">
            <Settings size={16} color="var(--accent)" />
            <span>设置与支持</span>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="settings-modal-close-btn"
            onClick={onClose}
            title="关闭设置 (Esc)"
            data-testid="settings-close"
          >
            <X size={16} />
          </button>
        </div>

        {/* 主体区 */}
        <div className="settings-modal-body">
          <nav className="settings-modal-nav" aria-label="设置分区">
            <button type="button" className={`settings-tab-btn ${activeTab === 'providers' ? 'active' : ''}`} onClick={() => setActiveTab('providers')}>
              <Cpu size={14} /><span>AI 模型接入</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'seats' ? 'active' : ''}`} onClick={() => setActiveTab('seats')}>
              <GitBranch size={14} /><span>三席协同策略</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'knowledge' ? 'active' : ''}`} onClick={() => setActiveTab('knowledge')}>
              <BookOpen size={14} /><span>知识库与提示词包</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'preferences' ? 'active' : ''}`} onClick={() => setActiveTab('preferences')}>
              <SlidersHorizontal size={14} /><span>工作台偏好</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'operator' ? 'active' : ''}`} onClick={() => setActiveTab('operator')}>
              <User size={14} /><span>当前操作者</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'data' ? 'active' : ''}`} onClick={() => setActiveTab('data')}>
              <FolderOpen size={14} /><span>数据与档案</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'diagnostics' ? 'active' : ''}`} onClick={() => setActiveTab('diagnostics')}>
              <Activity size={14} /><span>诊断与支持</span>
            </button>
            <button type="button" className={`settings-tab-btn ${activeTab === 'about' ? 'active' : ''}`} onClick={() => setActiveTab('about')}>
              <Info size={14} /><span>关于与免责</span>
            </button>
          </nav>

          {activeTab === 'preferences' ? (
            <TabPreferences />
          ) : activeTab === 'operator' ? (
            <TabOperator />
          ) : activeTab === 'data' ? (
            <TabData />
          ) : loading ? (
            <div className="settings-detail-1">
              <Loader2 size={16} className="spin" />
              <span>正在加载系统配置...</span>
            </div>
          ) : config ? (
            <>
              {activeTab === 'providers' && (
                <TabProviders
                  config={config}
                  onChange={setConfig}
                  saving={saving}
                  onSaveAndApply={(providerKey) => void handleSave(true, providerKey)}
                />
              )}
              {activeTab === 'seats' && <TabSeats config={config} onChange={setConfig} />}
              {activeTab === 'knowledge' && <TabKnowledge />}
              {activeTab === 'diagnostics' && (
                <div className="settings-tab-pane settings-combined-pane">
                  <TabHealth config={config} onChange={setConfig} savedConfig={initialConfig} runtimeRules={configView?.runtime_unit_rules} />
                  <TabDiagnostics config={config} />
                </div>
              )}
              {activeTab === 'about' && <TabAbout />}
            </>
          ) : (
            <div className="settings-detail-2">
              {errorMsg || '加载系统配置失败'}
            </div>
          )}
        </div>

        {/* 底部操作条 */}
        <div className="settings-modal-footer">
          <div className="settings-footer-tip">
            {errorMsg ? (
              <span className="settings-detail-3">{operatorMessage(errorMsg)}</span>
            ) : saveSuccessMsg ? (
              <span className="settings-detail-4">{saveSuccessMsg}</span>
            ) : null}
            {isConfigTab && configView ? (
              <span>保存代：{configView.saved_revision ?? '未知'} · 运行代：{configView.runtime_revision ?? '未知'}
                {configView.pending_prompt_error ? ' · 提示词切换失败，请检查运行配对' : configView.saved_config_not_effective ? ' · 已保存，但尚未完全生效' : ''}
              </span>
            ) : !isConfigTab && !errorMsg && !saveSuccessMsg ? (
              <span>当前分区只读或即时生效，无需统一保存</span>
            ) : isModified ? (
              <span className="settings-detail-5">配置已被修改，点击右侧保存以生效</span>
            ) : (
              <span>本地明文凭据已受 .gitignore 隔离保护</span>
            )}
          </div>

          <div className="settings-footer-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose} disabled={saving}>
              关闭
            </button>
            {isConfigTab && (
              <>
                <button type="button" className="btn btn-sm btn-ghost" onClick={handleValidate} disabled={saving || !isModified || loading}>校验</button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary settings-detail-6"
                  onClick={() => void handleSave(false)}
                  disabled={saving || !isModified || loading}

                >
                  {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                  <span>{saving ? '保存中...' : '保存'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={handleApply}
                  disabled={saving || !configView?.saved_revision || loading}
                >
                  应用已保存代
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
