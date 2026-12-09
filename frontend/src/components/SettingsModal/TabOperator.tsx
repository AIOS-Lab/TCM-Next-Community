import React from 'react';
import { ShieldCheck, User } from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

export default function TabOperator() {
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  const profileId = useWorkbenchStore((s) => s.profileId);
  const displayName = profileInput?.name?.trim() || '尚未选择健康档案';

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div className="settings-section-title"><span>当前操作者与共享设备</span></div>
        <div className="settings-card">
          <div className="settings-card-header">
            <div className="settings-detail-7">
              <User size={14} color="var(--accent)" /> 本机操作者
            </div>
            <span className="settings-badge primary">本地模式</span>
          </div>
          <div className="settings-label-sub">
            当前使用身份由本机运行环境确定，不在此处修改。分析、审核与归档的最终确认权始终属于操作者本人。
          </div>
        </div>

        <div className="settings-card">
          <div className="settings-card-header">
            <div className="settings-detail-7">
              <ShieldCheck size={14} color="var(--accent)" /> 当前健康档案
            </div>
            <span className="settings-badge">{profileId ? '已选择' : '未选择'}</span>
          </div>
          <div className="settings-detail-8">{displayName}</div>
          <div className="settings-label-sub">
            切换健康档案请使用顶栏档案胶囊。本设置页只展示当前上下文，不会切换档案，也不会改动任何健康记录。
          </div>
        </div>

        <div className="settings-card">
          <div className="settings-detail-17">共享设备提示</div>
          <div className="settings-label-sub">
            若多人共用本机，离开前应关闭健康档案内容并清理未完成分析。正式归档记录保存在本机知识底座中，不随浏览器缓存清除。
          </div>
        </div>
      </div>
    </div>
  );
}
