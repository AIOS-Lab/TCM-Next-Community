import React, { useEffect, useState } from 'react';
import { BookOpen, Layers, RefreshCw } from 'lucide-react';
import { apiGet, apiPost } from '../../lib/client';

interface KnowledgeSummaryResponse {
  knowledge_base: {
    kb_version: string;
    total_entries: number;
    books: Array<{ name: string; entries: number }>;
    contraindications?: { eighteen_groups: number; nineteen_pairs: number };
  };
  prompt_pack: {
    id: string;
    version: string;
    templates_count: number;
    routes_count: number;
  };
}

const FALLBACK_SUMMARY: KnowledgeSummaryResponse = {
  knowledge_base: {
    kb_version: 'v0.1.0-classics-5',
    total_entries: 2061,
    books: [
      { name: '《金匮要略方论》', entries: 518 },
      { name: '《神农本草经》', entries: 411 },
      { name: '《伤寒论》', entries: 400 },
      { name: '《温病条辨》', entries: 359 },
      { name: '《黄帝内经·素问》', entries: 348 },
    ],
  },
  prompt_pack: {
    id: 'community-standard',
    version: '0.1.0',
    templates_count: 6,
    routes_count: 3,
  },
};

export default function TabKnowledge() {
  const [summary, setSummary] = useState<KnowledgeSummaryResponse>(FALLBACK_SUMMARY);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void apiGet<KnowledgeSummaryResponse>('/system/knowledge/summary', 10000)
      .then((data) => {
        if (active && data?.knowledge_base && data?.prompt_pack) {
          setSummary(data);
        }
      })
      .catch(() => {
        /* 静默保留默认摘要 */
      });
    return () => {
      active = false;
    };
  }, []);

  const { knowledge_base: kb, prompt_pack: pack } = summary;

  return (
    <div className="settings-tab-pane">
      {/* 1. 本地典籍知识库 */}
      <section className="settings-section">
        <div className="settings-section-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <BookOpen size={14} color="var(--accent)" />
            <span>内置公版中医典籍知识库</span>
          </span>
          <span style={{ fontSize: 12, color: 'var(--accent)' }}>
            版本：{kb.kb_version} · 共 {kb.total_entries} 条原文
          </span>
        </div>

        <div className="settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            已装载典籍名录（纯离线 SQLite FTS5 全文检索，含十八反 / 十九畏基础配伍禁忌校验）：
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {kb.books.map((book) => (
              <div
                key={book.name}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '5px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-sunken)',
                  fontSize: 13,
                }}
              >
                <strong>{book.name}</strong>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{book.entries} 条</span>
              </div>
            ))}
          </div>
          <details style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
            <summary style={{ cursor: 'pointer' }}>扩展自备典籍（可选）</summary>
            <p style={{ margin: '6px 0 0', lineHeight: 1.6 }}>
              可将自备合法资料按 JSONL 格式放入 <code>data/custom_kb/*.jsonl</code>，重启后自动纳入本地检索。
            </p>
          </details>
        </div>
      </section>

      {/* 2. 提示词包版本 */}
      <section className="settings-section">
        <div className="settings-section-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Layers size={14} color="var(--accent)" />
            <span>提示词包 (PromptPack)</span>
          </span>
          <span style={{ fontSize: 12, color: 'var(--accent)' }}>
            {pack.id} · v{pack.version}
          </span>
        </div>

        <div className="settings-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ fontSize: 13 }}>
            当前启用：<strong>{pack.id}</strong>（版本 <code>v{pack.version}</code>，{pack.templates_count} 份模板 / {pack.routes_count} 路协同）
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await apiPost('/system/cloud/refresh', {}, 10000);
                const manifest = await apiGet<{ schema_version?: string; latest_version?: string; updated_at?: string }>('/system/cloud/manifest', 10000);
                setStatus(
                  manifest?.schema_version === 'tcm_manifest.v1' && manifest.latest_version
                    ? `云端最新社区版：v${manifest.latest_version}（更新于 ${manifest.updated_at ?? '未知'}）`
                    : '云端暂不可用，继续使用本地版本',
                );
              } catch {
                setStatus('云端暂不可用，继续使用本地版本');
              } finally {
                setBusy(false);
              }
            }}
          >
            <RefreshCw size={12} className={busy ? 'spin' : ''} />
            <span>手动检查更新</span>
          </button>
          {status && <p role="status" style={{ width: '100%', margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>{status}</p>}
        </div>
      </section>
    </div>
  );
}
