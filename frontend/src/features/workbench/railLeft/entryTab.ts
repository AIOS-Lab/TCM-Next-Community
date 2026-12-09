import { Wind, Utensils, HeartPulse, Eye, Activity, Droplets, Layers, Sparkles, Baby, BatteryCharging, ShieldAlert, Moon, Terminal, type LucideIcon } from 'lucide-react';
import type { DraftReceipt } from '../../../api/drafts';

export type RestorableDraftEntry = {
  profileId: string;
  episodeId: string;
  receipt: DraftReceipt;
  chiefComplaint?: string;
  prescriptionName?: string;
  suggestedDoses?: number | null;
};

export type EntryTab = 'classic' | 'lifestyle';
export const TRACK_STORAGE_KEY = 'tcm-next.workbench.entryTab';

/** §6.4 错误续办表的操作者可见提示与 A2/A10 判定统一由 draftRestore 提供，避免两处漂移。 */

export function readInitialEntryTab(): EntryTab {
  try {
    const saved = localStorage.getItem(TRACK_STORAGE_KEY);
    if (saved === 'classic' || saved === 'lifestyle') return saved;
  } catch {
    // 读取异常或环境无存储回退经典模式
  }
  return 'classic';
}

export const ICON_MAP: Record<string, LucideIcon> = {
  wind: Wind,
  utensils: Utensils,
  'heart-pulse': HeartPulse,
  eye: Eye,
  bone: Activity,
  droplets: Droplets,
  layers: Layers,
  venus: Sparkles,
  baby: Baby,
  'battery-charging': BatteryCharging,
  siren: ShieldAlert,
  moon: Moon,
  sparkles: Sparkles,
  activity: Activity,
  terminal: Terminal,
};
