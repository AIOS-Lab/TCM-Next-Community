import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, History, RefreshCw, X } from 'lucide-react';
import { useEpisodes } from '../../api/queries';
import {
  captureAsyncScope,
  isCurrentNavScope,
  useWorkbenchStore,
} from '../../store/useWorkbenchStore';
import {
  EPISODE_ID_LABEL,
  FOLLOWUP_KIND,
  LIST_INCOMPLETE_HINT,
  NO_SOURCE_LABEL,
  episodeIdOf,
  currentFollowupSelection,
  verifyFollowupSource,
} from './followupSource';

import type { PatientProfileInput } from './types';

interface Props {
  profileId: string;
  profileInputOverride?: Partial<PatientProfileInput>;
  recordSelectionId?: number;
  /** 病程行入口预填其明确 ID；快捷入口为 null（不默认选择列表首项）。 */
  preselectedEid: string | null;
  onClose: () => void;
}

/**
 * P5 统一来源选择器（合同 §3.1 / §6）：
 * 顶栏快捷、左栏快捷、病程行三个入口共用同一事务。
 * - 候选列表可能不完整，读取失败显示错误 + 重试 + 手工 ID，绝不冒充空列表；
 * - 无论候选是否为空，均提供「本次不关联既有病程（不代表没有历史）」；
 * - 确认前零导航、零请求；确认时对明确来源逐 ID 严格核验后才 requestEncounter；
 * - 异步核验期间持有 navigationEpoch 守卫，A→B→A 迟到结果不得回填。
 */
export default function FollowupSourceDialog({ profileId, preselectedEid, onClose, profileInputOverride, recordSelectionId }: Props) {
  const { data, isError, isLoading, refetch } = useEpisodes(profileId);
  const requestEncounter = useWorkbenchStore((s) => s.requestEncounter);
  const profileInput = useWorkbenchStore((s) => s.profileInput);
  const [sourceId, setSourceId] = useState<string | null | undefined>(preselectedEid ?? undefined);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const tokenRef = useRef(0);
  const mountedRef = useRef(false);
  const busyRef = useRef(false);
  const selectionEpoch = useRef(currentFollowupSelection());
  useEffect(() => {
    mountedRef.current = true;
    const replaced = () => { tokenRef.current++; busyRef.current = false; onClose(); };
    window.addEventListener('followup-selection-replaced', replaced);
    return () => { mountedRef.current = false; tokenRef.current++; window.removeEventListener('followup-selection-replaced', replaced); };
  }, []);
  const invalidate = () => {
    tokenRef.current++;
    busyRef.current = false;
    const target = useWorkbenchStore.getState().lastNavTarget;
    if (target?.kind === 'follow_up' || target?.kind === 'start_follow_up') {
      useWorkbenchStore.setState({ lastNavTarget: null });
    }
  };
  const chooseSource = (id: string | null | undefined) => {
    invalidate();
    setVerifyError(null);
    setSourceId(id);
  };
  const close = () => { invalidate(); onClose(); };

  const episodes = Array.isArray(data) ? data : [];

  const handleConfirm = async () => {
    if (busyRef.current) return;
    if (sourceId === undefined || (typeof sourceId === 'string' && !sourceId.trim())) {
      setVerifyError('请选择来源或明确选择本次不关联既有病程。');
      return;
    }
    busyRef.current = true;
    const token = ++tokenRef.current;
    setVerifyError(null);
    const scope = captureAsyncScope();
    const current = () => mountedRef.current && tokenRef.current === token && selectionEpoch.current === currentFollowupSelection() && isCurrentNavScope(scope) &&
      (recordSelectionId === undefined || useWorkbenchStore.getState().recordSelection?.selectionId === recordSelectionId);
    const eid = sourceId?.trim() || null;
    try {
      // 有明确来源才核验；无来源直接以 null 表达操作者的明确选择。
      if (eid) {
        await verifyFollowupSource(profileId, eid);
      }
      // 每个 await 后与最终提交前都必须复核现场身份与导航代次。
      if (!current()) return;
      const result = await requestEncounter({
        kind: FOLLOWUP_KIND,
        profileId,
        sourceEpisodeId: eid || null,
        profileInput: profileInputOverride ?? (profileInput.name ? profileInput : undefined),
      });
      if (!mountedRef.current || tokenRef.current !== token || selectionEpoch.current !== currentFollowupSelection()) return;
      if (result.status !== 'opened') {
        setVerifyError(useWorkbenchStore.getState().encounterNavError?.detail || '未能发起复诊：当前分析现场未可靠保存或任务仍在进行；已有记录可以查看，原现场已保留。');
        return;
      }
      // 复诊已创建新的未完成分析，档案状态应由后端切换为未存档；失效列表查询刷新行首图标。
      window.dispatchEvent(new Event('tcm-profile-list-changed'));
      onClose();
    } catch (err) {
      if (!current()) return;
      setVerifyError(
        `来源核验失败：${err instanceof Error ? err.message : String(err)}。可重试或输入其它精确病程 ID。`,
      );
    } finally {
      if (tokenRef.current === token) busyRef.current = false;
    }
  };

  return (
    <div
      data-testid="followup-source-dialog"
      role="dialog"
      aria-label="复诊来源选择"
      className="sample-backdrop followup-source-backdrop"
    >
      <div className="sample-panel followup-source-panel">
        <div className="review-section-head">
          <h2 className="sample-dialog-title"><History size={18} aria-hidden="true" /> 选择复诊来源</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={close}
            className="btn btn-icon review-icon-btn"
          >
            <X size={18} />
          </button>
        </div>

        <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-muted)', lineHeight: 1.6 }}>
          档案 {profileId} · {LIST_INCOMPLETE_HINT}
        </div>

        {isError && (
          <div
            role="alert"
            data-testid="followup-source-list-error"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--s-2)',
              padding: 'var(--s-2) var(--s-3)',
              borderRadius: 'var(--r-sm)',
              backgroundColor: 'var(--warning-soft)',
              border: '0.5px solid var(--warning-border)',
              color: 'var(--warning)',
              fontSize: 'var(--fs-12)',
              lineHeight: 1.6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)' }}>
              <AlertTriangle size={14} /> 来源列表读取失败，显示的候选可能不完整；请重试读取或手工输入精确病程 ID 核验。
            </div>
            <button
              type="button"
              onClick={() => {
                void refetch();
              }}
              style={{
                alignSelf: 'flex-start',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '3px 10px',
                borderRadius: 'var(--r-sm)',
                border: '0.5px solid var(--border)',
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text)',
                cursor: 'pointer',
                fontSize: 'var(--fs-11)',
              }}
            >
              <RefreshCw size={12} /> 重试读取
            </button>
          </div>
        )}

        {/* 候选列表：需显式点选，绝不按数组位置自动选择首条 */}
        {!isError && episodes.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)', fontWeight: 600 }}>
              候选病程（点选后仍需确认）
            </div>
            {episodes.map((ep) => {
              const eid = episodeIdOf(ep);
              if (!eid) return null;
              const selected = sourceId === eid;
              return (
                <button
                  key={eid}
                  type="button"
                  onClick={() => chooseSource(eid)}
                  className="btn followup-source-choice"
                  aria-pressed={selected}
                >
                  {ep.chief_complaint || eid} · {eid}
                </button>
              );
            })}
          </div>
        )}
        {isLoading && <div>候选病程加载中…</div>}
        {!isLoading && !isError && episodes.length === 0 && (
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-muted)', lineHeight: 1.6 }}>
            当前未读取到候选病程；仍可手工输入精确病程 ID 核验。
          </div>
        )}

        {/* 手工输入精确 ID：既是预选来源的展示位，也是列表失败时的核验入口 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-secondary)' }}>
            {EPISODE_ID_LABEL}（点选上方候选，或手工输入精确 ID 核验）
          </span>
          <input
            aria-label={EPISODE_ID_LABEL}
            data-testid="followup-source-id-input"
            type="text"
            value={sourceId ?? ''}
            onChange={(e) => chooseSource(e.target.value || undefined)}
            placeholder="输入精确病程 ID"
            className="ui-input followup-source-id"
          />
        </div>

        {/* 无论候选是否为空都提供无来源选项，且明确不代表没有历史 */}
        <button
          type="button"
          onClick={() => chooseSource(null)}
          className="btn followup-source-choice"
          aria-pressed={sourceId === null}
        >
          {NO_SOURCE_LABEL}
        </button>

        {verifyError && (
          <div
            data-testid="followup-source-verify-error"
            style={{
              padding: 'var(--s-2) var(--s-3)',
              borderRadius: 'var(--r-sm)',
              backgroundColor: 'var(--warning-soft)',
              border: '0.5px solid var(--warning-border)',
              color: 'var(--warning)',
              fontSize: 'var(--fs-12)',
              lineHeight: 1.6,
            }}
          >
            {verifyError}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 'var(--s-3)' }}>
          <button type="button" className="btn" onClick={close}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              void handleConfirm();
            }}
          >
            确认并发起复诊
          </button>
        </div>
      </div>
    </div>
  );
}
