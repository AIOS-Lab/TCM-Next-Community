// SSE 订阅管理：消费 /workbench/stream。
// - 首次连接显式带 last_event_id=0，覆盖页面刷新后的历史事件恢复；
// - EventSource 在断线时会自动重连，并自动带上 Last-Event-ID 头；
//   后端据此补发原事件（不重新调用模型），满足 B-17。
// - onerror 时连接可能正处于重连中，必须显式上报「中断」，不得静默装作仍在推理。

import type { SseData } from '../types/api';

export type SseStatus = 'connecting' | 'live' | 'interrupted';
export type SseHandler = (data: SseData, id: string) => void;

const KNOWN = [
  'security_gate',
  'intake_question',
  'fact_projection',
  'thinking_token',
  'intermediate_result',
  'review_verdict',
  'review_challenge_requested',
  'review_challenge_replied',
  'final_prescription',
  'cpm_alternatives_ready',
  'fact_candidates_confirmed',
  'prescription_discarded',
  'state_changed',
  'error',
];

export class WorkbenchStream {
  private es: EventSource | null = null;
  private handlers: Record<string, SseHandler[]> = {};
  onStatus?: (s: SseStatus) => void;

  constructor(private workflowId: string, private base = '/api/v1') {}

  on(type: string, fn: SseHandler): void {
    (this.handlers[type] ||= []).push(fn);
  }

  connect(): void {
    this.onStatus?.('connecting');
    // 刷新后的 EventSource 是一条全新连接，浏览器不会自动带此前连接的 Last-Event-ID。
    // 首次从 0 回放当前工作流的缓存事件，才能恢复已完成但错过的 final/error/clarify；
    // 同一 EventSource 的断线重连仍会由浏览器携带最新 Last-Event-ID，服务端按该值补发。
    const url = `${this.base}/workbench/stream?workflow_id=${encodeURIComponent(this.workflowId)}&last_event_id=0`;
    const es = new EventSource(url);
    this.es = es;

    es.onopen = () => this.onStatus?.('live');
    es.onerror = () => {
      // EventSource 自身会按 Last-Event-ID 自动重连；此处明确上报中断态。
      this.onStatus?.('interrupted');
    };

    [...KNOWN, ...ANALYSIS_RUN_EVENTS].forEach((t) => {
      es.addEventListener(t, (ev) => {
        const e = ev as MessageEvent;
        let data: SseData = {};
        try {
          data = JSON.parse(e.data || '{}');
        } catch {
          data = {};
        }
        const id = e.lastEventId || '';
        (this.handlers[t] || []).forEach((fn) => fn(data, id));
      });
    });
  }

  close(): void {
    if (this.es) {
      this.es.close();
      this.es = null;
    }
  }
}

import { getBase } from './client';
import { getPrincipal } from '../api/feedback';
import { ANALYSIS_RUN_EVENTS, type AnalysisScope, type RunEvent } from '../types/api';

export async function streamAnalysisRun(options: {
  scope: AnalysisScope; runId: string; cursor: () => number; signal: AbortSignal;
  onEvent: (event: RunEvent) => void; onStatus?: (status: SseStatus) => void;
}) {
  const { scope, runId, signal, cursor, onEvent, onStatus } = options;
  const params = new URLSearchParams({ ...scope, run_id: runId });
  onStatus?.('connecting');
  while (!signal.aborted) {
    const connection = new AbortController();
    const stop = () => connection.abort();
    signal.addEventListener('abort', stop, { once: true });
    let watchdog = setTimeout(stop, 35_000);
    try {
      const token = (await getPrincipal()).token;
      if (signal.aborted) break;
      const response = await fetch(`${await getBase()}/workbench/stream?${params}`, {
        headers: { Accept: 'text/event-stream', 'X-TCM-Principal-Token': token,
          ...(cursor() > 0 ? { 'Last-Event-ID': `${runId}:${cursor()}` } : {}) }, signal: connection.signal,
      });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      onStatus?.('live');
      let buffer = '';
      try {
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          clearTimeout(watchdog);
          watchdog = setTimeout(stop, 35_000);
          buffer += value;
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index).split(/\r?\n/);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const id = frame.find(line => line.startsWith('id:'))?.slice(3).trim();
            const type = frame.find(line => line.startsWith('event:'))?.slice(6).trim();
            if (!ANALYSIS_RUN_EVENTS.some(name => name === type)) continue;
            try {
              const event = JSON.parse(frame.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')) as RunEvent;
              if (!signal.aborted && event.event === type && event.run_id === runId && id === `${runId}:${event.seq}`) onEvent(event);
            } catch { /* 下一个可信序号会触发精确回查 */ }
          }
        }
      } finally { reader.releaseLock(); }
    } catch { /* 连接失效时保持已知状态并按已应用序号重连 */ }
    finally {
      clearTimeout(watchdog);
      signal.removeEventListener('abort', stop);
      connection.abort();
    }
    if (!signal.aborted) {
      onStatus?.('interrupted');
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
}
