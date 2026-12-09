import React, { useState } from 'react';
import { apiGet, apiPost } from '../../lib/client';
export default function TabKnowledge() {
  const [status, setStatus] = useState('当前使用本地知识与提示词包');
  const [busy, setBusy] = useState(false);
  return <div className="settings-tab-pane"><section className="settings-section">
    <h3>本地知识底座</h3><p>单文件 SQLite：data/local.db。内置 data/demo_kb/ 含 25 条《伤寒金匮》公版样例。</p>
    <p>扩展方式：将自备资料按 JSONL 格式放入 data/custom_kb/*.jsonl，每行一个 JSON 对象；请确认资料授权与格式。</p>
    <p>当前 PromptPack：community-standard v0.1.0</p>
    <button type="button" disabled={busy} onClick={async () => {
      setBusy(true);
      try {
        await apiPost('/system/cloud/refresh', {}, 10000);
        const manifest = await apiGet<{ schema_version?: string; latest_version?: string; updated_at?: string }>('/system/cloud/manifest', 10000);
        setStatus(manifest?.schema_version === 'tcm_manifest.v1' && manifest.latest_version ? `云端版本：${manifest.latest_version}；缓存更新时间：${manifest.updated_at ?? '未知'}` : '云端暂不可用，继续使用本地缓存与内置版本');
      } catch { setStatus('云端暂不可用，继续使用本地缓存与内置版本'); }
      finally { setBusy(false); }
    }}>手动检查更新</button><p role="status">{status}</p>
  </section></div>;
}
