import React, { useEffect, useState } from 'react';
import { Check, FolderOpen, Trash2 } from 'lucide-react';
import { sampleRequest } from '../../api/feedback';
import { clearLocalEncounterDraftsSafely, useWorkbenchStore } from '../../store/useWorkbenchStore';

interface ProfileSummary {
  profile_id?: string;
  name?: string;
}

export default function TabData() {
  const profileId = useWorkbenchStore((s) => s.profileId);
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  const [profiles, setProfiles] = useState<ProfileSummary[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [draftCleaned, setDraftCleaned] = useState(false);
  const [draftCleaning, setDraftCleaning] = useState(false);
  const [draftCleanError, setDraftCleanError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    void sampleRequest<ProfileSummary[]>('/profiles')
      .then((data) => {
        if (!active) return;
        setProfiles(Array.isArray(data) ? data : null);
        if (!Array.isArray(data)) setLoadError('档案列表响应格式异常');
      })
      .catch(() => {
        if (active) {
          setProfiles(null);
          setLoadError('档案列表暂时不可读，请稍后重试。');
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const handleCleanDrafts = async () => {
    setDraftCleaning(true);
    setDraftCleanError('');
    try {
      if (!await clearLocalEncounterDraftsSafely()) {
        setDraftCleanError('草稿清理未完成，原现场保留；请结束在途操作后重试。');
        return;
      }
      setDraftCleaned(true);
      setTimeout(() => setDraftCleaned(false), 2500);
    } finally {
      setDraftCleaning(false);
    }
  };

  return (
    <div className="settings-tab-pane">
      <div className="settings-section">
        <div className="settings-section-title"><span>健康档案概览</span></div>
        <div className="settings-card">
          <div className="settings-card-header">
            <div className="settings-detail-7">
              <FolderOpen size={14} color="var(--accent)" /> 本机健康档案
            </div>
            <span className="settings-badge primary">
              {loading ? '读取中' : loadError ? '暂不可读' : `${profiles?.length ?? 0} 份`}
            </span>
          </div>
          {loadError ? (
            <div className="settings-label-sub settings-detail-3">{loadError}</div>
          ) : (
            <>
              <div className="settings-detail-8">
                当前档案：{profileInput?.name?.trim() || '未选择'}
              </div>
              <div className="settings-label-sub">
                档案切换与整病程删除保留在左栏健康档案详情中处理；删除前会预览影响并二次确认。本设置页只做只读核对，不提供批量删除或未接线导出。
              </div>
              {profileId && (
                <div className="settings-label-sub">
                  当前上下文已绑定健康档案；离开共享设备前请确认是否需要收起档案内容。
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title"><span>未完成分析</span></div>
        <div className="settings-card">
          <div className="settings-detail-7">
            <Trash2 size={14} color="var(--danger)" /> 清理本机未完成分析
          </div>
          <div className="settings-label-sub">
            清理此浏览器暂存的分析资料。已归档的健康档案会保留。
            若当前有保存或归档正在进行，清理会被拒绝并保留现场。
          </div>
          <div>
            <button
              type="button"
              className="btn btn-sm btn-ghost settings-detail-9"
              onClick={handleCleanDrafts}
              disabled={draftCleaning}

            >
              {draftCleaned ? <Check className="settings-detail-10" size={12} /> : null}
              <span>{draftCleaning ? '正在清理…' : draftCleaned ? '未完成分析已清理' : '清理未完成分析'}</span>
            </button>
            {draftCleanError && <p role="status" className="settings-label-sub">{draftCleanError}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
