import { useState } from 'react';
import { useEpisodes } from '../../../api/queries';
import { deleteEpisodeRecord } from '../../../api/records';
import { genId } from '../../../lib/id';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import type { Episode } from '../../../types/api';

export function useEpisodeDeletion(viewedProfileId: string | null, refetchProfiles: () => unknown) {
  const { data: episodes, refetch: refetchEpisodes, isLoading: episodesLoading, isError: episodesError } = useEpisodes(viewedProfileId);
  const episodeList: Episode[] = Array.isArray(episodes) ? episodes : [];
  const [deleteTarget, setDeleteTarget] = useState<{ profile_id: string; episode_id: string; label: string } | null>(null);
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);

  /**
   * 整病程删除确认（§6.5）：确认短语逐字校验；expected_version 取当前分析状态版本，
   * 拿不到就不发请求并提示先打开该病程。失败一律保留条目并如实提示。
   */
  const handleConfirmDelete = async () => {
    if (!deleteTarget || !deleteConfirmed || deleteBusy) return;
    const st = useWorkbenchStore.getState();
    if (st.profileId !== deleteTarget.profile_id || st.episodeId !== deleteTarget.episode_id) {
      setDeleteNotice('正在查看的记录不是当前活动分析，未发送删除；请先载入该分析后再操作。');
      return;
    }
    const isLoadedArchived =
      (st.viewRoundIndex !== null && st.roundViewStatus === 'ready' && st.viewedRoundData?.sealed === true) ||
      st.phase === 'closed';
    const version = st.confirmMeta?.version ?? st.backendDraft?.stateVersion ?? (isLoadedArchived ? 1 : null);
    if (version === null || !Number.isInteger(version)) {
      setDeleteNotice('无法获取该分析的当前状态版本：请先在左侧打开该分析后再删除。');
      return;
    }
    setDeleteBusy(true);
    setDeleteNotice(null);
    try {
      const resp = await deleteEpisodeRecord({
        command_id: genId('del'),
        workflow_id: st.workflowId,
        profile_id: deleteTarget.profile_id,
        episode_id: deleteTarget.episode_id,
        expected_version: version,
      });
      if (resp.result === 'deleted' || resp.result === 'idempotent_replay') {
        setDeleteTarget(null);
        setDeleteConfirmed(false);
        void refetchEpisodes();
        // 删除的是当前打开的病程：本地草稿与分析临时态一并作废，防止旧状态复活
        if (st.profileId === deleteTarget.profile_id && st.episodeId === deleteTarget.episode_id) {
          const cur = useWorkbenchStore.getState();
          cur.dropPendingDraft(cur.workflowId);
          cur.applyDiscardSuccess();
          cur.returnToActiveRound();
          useWorkbenchStore.setState({ episodeId: null, episodeRounds: [] });
        }
        void refetchProfiles();
      } else if (resp.result === 'deleting') {
        setDeleteNotice('该分析删除正在进行中，请稍后刷新查看。');
      } else if (resp.result === 'state_conflict') {
        setDeleteNotice('版本或归属冲突：页面数据已过期，请刷新后重试。');
      } else {
        setDeleteNotice(
          `删除失败（${resp.error?.message || resp.message || '服务暂不可用'}），条目已保留，可稍后重试。`,
        );
      }
    } catch (err) {
      setDeleteNotice(
        `删除请求失败：${err instanceof Error ? err.message : String(err)}。条目已保留，可稍后重试。`,
      );
    } finally {
      setDeleteBusy(false);
    }
  };

  return { episodeList, refetchEpisodes, episodesLoading, episodesError, deleteTarget, setDeleteTarget, deleteConfirmed, setDeleteConfirmed, deleteBusy, deleteNotice, setDeleteNotice, handleConfirmDelete };
}
