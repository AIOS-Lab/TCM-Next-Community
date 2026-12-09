// 服务端状态：档案、病程、健康探测、布局运行时参数，统一走 TanStack Query 做缓存与失效。
import { useQuery } from '@tanstack/react-query';
import { apiGet, apiGetChecked } from '../lib/client';
import { getEpisodeHistorySummary, sampleRequest } from './feedback';
import type { Episode, Health, Profile } from '../types/api';
import type { LayoutConfig } from '../features/workbench/types';

/** 布局配置的唯一事实源：config/clinical/genui-runtime.json（经后端下发） */
export const useClinicalRuntime = () =>
  useQuery({
    queryKey: ['clinical-runtime'],
    queryFn: () => apiGet<{ layout: Record<string, unknown> }>('/system/clinical-runtime'),
    staleTime: Infinity,
    retry: 1,
  });

/** 后端 layout 段 → 前端 LayoutConfig（缺字段即报错，不在前端静默补数） */
export function toLayoutConfig(raw: { layout?: Record<string, unknown> }): LayoutConfig {
  const l = raw?.layout ?? {};
  const byStep = (l.center_min_by_step ?? {}) as Record<string, number>;
  const narrow = (l.narrow_breakpoints ?? {}) as Record<string, unknown>;
  const folded = (l.folded_split ?? {}) as Record<string, unknown>;
  const center = Number(folded.center);
  const artifact = Number(folded.artifact);
  if (!Number.isFinite(center) || !Number.isFinite(artifact) || center <= 0 || artifact <= 0) {
    // 兼容既有配置 Schema；此字段不再驱动工作台几何布局。
    throw new Error('layout.folded_split 缺失或非法：需要 {center>0, artifact>0}');
  }
  const iconBar = Number(narrow.rail_icon_bar_px);
  if (!Number.isFinite(iconBar) || iconBar <= 0) {
    throw new Error('layout.narrow_breakpoints.rail_icon_bar_px 缺失或非法');
  }
  return {
    railDefaultPx: Number(l.rail_default_px),
    railMinPx: Number(l.rail_min_px),
    railMaxPx: Number(l.rail_max_px),
    artifactDefaultPx: Number(l.artifact_default_px),
    artifactMinPx: Number(l.artifact_min_px),
    artifactMaxPx: Number(l.artifact_max_px),
    handlePx: Number(l.handle_px ?? 4),
    centerMinByStep: {
      1: Number(byStep['1']),
      2: Number(byStep['2']),
      3: Number(byStep['3']),
    },
    totalWidthConstraint: l.total_width_constraint !== false,
    railIconBarPx: iconBar,
    foldedSplit: { center, artifact },
  };
}

export const useProfiles = () =>
  useQuery({
    queryKey: ['profiles'],
    queryFn: async () => {
      const res = await sampleRequest<Profile[]>('/profiles');
      if (!Array.isArray(res)) throw new Error('档案列表响应格式异常');
      return res;
    },
  });

export const useEpisodes = (profileId: string | null) =>
  useQuery({
    queryKey: ['episodes', profileId],
    enabled: !!profileId,
    queryFn: async () => {
      const res = await apiGetChecked<Episode[]>(`/profiles/${encodeURIComponent(profileId!)}/episodes`);
      if (!Array.isArray(res)) throw new Error('病程列表响应格式异常');
      return res;
    },
  });

export const useHealth = () =>
  useQuery({
    queryKey: ['health'],
    queryFn: () => apiGet<Health>('/system/health'),
    refetchInterval: 15000,
  });

/** 同一病程的已归档轮次摘要；轮次索引与归档状态由服务端提供。 */
export const useEpisodeHistorySummary = (profileId: string | null, episodeId: string | null) =>
  useQuery({ queryKey: ['episode-history-summary', profileId, episodeId], enabled: !!profileId && !!episodeId,
    queryFn: () => getEpisodeHistorySummary(profileId!, episodeId!) });
