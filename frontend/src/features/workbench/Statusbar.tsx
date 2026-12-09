import SampleEntry from './SampleEntry';
import { Database, Activity, ShieldCheck } from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import { useHealth } from '../../api/queries';

// 状态栏：只承载系统可用性、必要通知和危险操作反馈。
// 当前档案已在顶栏承担唯一定位职责，此处不再重复展示“档案本人”。
export default function Statusbar() {
  const connection = useWorkbenchStore((s) => s.connection);
  const deletionNotice = useWorkbenchStore((s) => s.profileDeletionNotice);
  const { data: health } = useHealth();

  const components = health?.components ?? {};
  const sidecarOk =
    components.sidecar?.status === 'ready' ||
    health?.sidecar?.status === 'online' ||
    health?.status === 'ready' ||
    health?.status === 'ok';
  const storage = components.sqlite ?? components.storage;
  const ovOk = storage?.status === 'ready';

  return (
    <footer className="statusbar">
      <span className="sb-item">
        <span className={`sb-dot ${ovOk ? 'live' : 'warn'}`} />
        <Database className="ic-14" style={{ marginLeft: 4 }} />
        SQLite 本地存储：{ovOk ? '已就绪' : '待检查'}
      </span>
      <span className="sb-item">
        <span className={`sb-dot ${sidecarOk ? 'live' : 'stop'}`} />
        <Activity className="ic-14" style={{ marginLeft: 4 }} />
        辨证引擎：{sidecarOk ? '在线' : '离线'}
      </span>
      <span className="sb-item">
        <span
          className={`sb-dot ${
            connection === 'live' ? 'live' : connection === 'connecting' ? 'warn' : 'stop'
          }`}
        />
        <ShieldCheck className="ic-14" style={{ marginLeft: 4 }} />
        实时通信：{connection === 'live' ? '已就绪' : connection === 'connecting' ? '正在连接' : '自动重连中'}
      </span>

      {deletionNotice ? <span role="status" className="sb-item sb-notice" title={deletionNotice}>{deletionNotice}</span> : <div className="spacer" />}

      <span className="sb-item sb-hint">服务状态实时监测</span>
      <SampleEntry />
    </footer>
  );
}
