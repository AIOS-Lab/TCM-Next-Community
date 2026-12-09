import type { ConfirmedFactItem } from '../types';
import type { RoundDiscussionScope } from '../../../types/api';
import type { ConsultHistoryScope } from '../../../api/consult';

/**
 * 把界面已确认事实按三态归入研析上下文信封。
 *
 * 与后端 `_facts_envelope_from_layers` 同构；未采集项（unobserved）只传键名，
 * 严禁把未采集当成正常或阴性（ADR-006 信任边界）。
 */
export function buildFactLayers(items: Record<string, ConfirmedFactItem>): {
  observed: Record<string, string>;
  denied: Record<string, string>;
  unknown: Record<string, string>;
  unobserved: string[];
} {
  const observed: Record<string, string> = {};
  const denied: Record<string, string> = {};
  const unknown: Record<string, string> = {};
  const unobserved: string[] = [];
  for (const item of Object.values(items ?? {})) {
    if (!item?.factKey) continue;
    if (item.status === 'observed') observed[item.factKey] = item.factVal;
    else if (item.status === 'denied') denied[item.factKey] = item.factVal;
    else if (item.status === 'unknown') unknown[item.factKey] = item.factVal;
    else unobserved.push(item.factKey);
  }
  return { observed, denied, unknown, unobserved };
}

export type DiscussionProps = { mode: 'round-readonly'; scope: RoundDiscussionScope } | { mode: 'history'; target: ConsultHistoryScope };
export type DiscussionTurn = { commandId: string; question: string; reply: string; references: string[] };
