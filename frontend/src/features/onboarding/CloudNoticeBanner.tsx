import { useEffect, useState } from 'react';

export const READ_NOTICES_KEY = 'tcm_community_read_notices_v1';
type Notice = { id: string; title: string; body?: string };
function readIds(): string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(READ_NOTICES_KEY) || '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []; } catch { return []; }
}
export default function CloudNoticeBanner() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [update, setUpdate] = useState(false);
  const [read, setRead] = useState(readIds);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10000);
    async function load(kind: 'notices' | 'manifest') {
      try {
        const response = await fetch(`/api/v1/system/cloud/${kind}`, { signal: controller.signal });
        if (!response.ok) return;
        const value = await response.json();
        if (controller.signal.aborted || !value || typeof value !== 'object') return;
        if (kind === 'manifest') setUpdate(value.has_update === true);
        else if (Array.isArray(value.notices)) setNotices(value.notices.filter((item: unknown): item is Notice => {
          if (!item || typeof item !== 'object') return false;
          const notice = item as Record<string, unknown>;
          return typeof notice.id === 'string' && typeof notice.title === 'string' && (notice.body === undefined || typeof notice.body === 'string');
        }));
      } catch { /* 云端为可选增强，网络与解析失败均静默忽略。 */ }
    }
    void Promise.all([load('notices'), load('manifest')]).finally(() => window.clearTimeout(timer));
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);
  const unread = notices.filter(notice => !read.includes(notice.id));
  if (!update && !unread.length) return null;
  return <aside className="tcm-cloud-banner" aria-label="社区公告">
    <div>{update && <span>社区版有可用更新。 </span>}{unread.map(notice => <span key={notice.id}><strong>{notice.title}</strong> {notice.body} </span>)}</div>
    <button type="button" className="btn btn-sm" aria-label="关闭社区公告" onClick={() => {
      const ids = [...new Set([...readIds(), ...read, ...unread.map(notice => notice.id)])];
      try { localStorage.setItem(READ_NOTICES_KEY, JSON.stringify(ids)); } catch { /* 本次关闭仍有效。 */ }
      setRead(ids); setUpdate(false);
    }}>关闭</button>
  </aside>;
}
