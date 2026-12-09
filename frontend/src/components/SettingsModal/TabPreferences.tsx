import React, { useState } from 'react';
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
