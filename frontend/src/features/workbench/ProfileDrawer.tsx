import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export interface ProfileDrawerDraft {
  id: string;
  status: '待确认建议' | '录入中';
  summary: string;
  time: string;
  onContinue: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
  disabled?: boolean;
  continueTestId?: string;
  deleteTestId?: string;
}
export interface ProfileDrawerHistory {
  id: string;
  label: string;
  summary: string;
  time: string;
  onOpen: () => void | Promise<void>;
}
interface Props {
  mode: 'profile' | 'unfiled';
  anchorRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  profile?: { name: string; meta: string; created: string; updated: string };
  drafts: ProfileDrawerDraft[];
  draftsLoading?: boolean;
  history?: ProfileDrawerHistory[];
  onNew?: () => void | Promise<void>;
  onFollowup?: () => void;
  onDeleteProfile?: () => void;
  details?: ReactNode;
  busy?: boolean;
  notice?: string;
  historyLoading?: boolean;
}

/** Viewport portal, using the same anchoring and dismissal contract as SecondaryDrawer. */
export default function ProfileDrawer({ mode, anchorRef, onClose, profile, drafts, draftsLoading, history = [], onNew, onFollowup, onDeleteProfile, details, busy, notice, historyLoading }: Props) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState({ left: 6, top: 0, width: 400, height: 600 });
  const [showDetails, setShowDetails] = useState(false);
  useLayoutEffect(() => {
    const update = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      const viewportHeight = window.innerHeight || 900;
      const width = 400;
      setGeometry({ left: (rect?.right ?? 0) + 6, top: Math.max(0, rect?.top ?? 0), width,
        height: Math.max(240, Math.min(rect?.height ?? viewportHeight - 70, viewportHeight - (rect?.top ?? 0) - 6)) });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); };
  }, [anchorRef]);
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      // Profile details may open their own portal; do not dismiss its owner underneath it.
      if ((event.target as Element).closest?.('[role="dialog"]') && !drawerRef.current?.contains(event.target as Node)) return;
      if (drawerRef.current && !drawerRef.current.contains(event.target as Node)) onClose();
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', outside); window.removeEventListener('keydown', key); };
  }, [onClose]);
  const renderDrafts = () => drafts.length ? drafts.map(entry => (
    <article className="profile-drawer-record" key={entry.id}>
      <div className="profile-drawer-record-body"><span className="profile-drawer-badge">{entry.status}</span><strong>{entry.summary || '未填写诉求'}</strong><time>{entry.time}</time></div>
      <div className="profile-drawer-record-actions">
        <button type="button" className="btn btn-sm" data-testid={entry.continueTestId} disabled={busy || entry.disabled} onClick={async () => { await entry.onContinue(); onClose(); }}>{mode === 'unfiled' ? '继续录入' : '继续研析'}</button>
        <button type="button" className="btn btn-sm btn-ghost" data-testid={entry.deleteTestId} disabled={busy} aria-label={`删除此条草稿：${entry.summary}`} onClick={() => { if (window.confirm('确定删除此条草稿？此操作不影响其他分析。')) void entry.onDelete(); }}><X size={14} /></button>
      </div>
    </article>
  )) : <p className="profile-drawer-empty">{draftsLoading ? '正在读取进行中的分析…' : '暂无进行中的分析'}</p>;
  return createPortal(<div ref={drawerRef} role="dialog" aria-label={mode === 'unfiled' ? '未建档暂存' : '健康档案详情'} data-testid="profile-drawer" className="drawer wb-secondary-drawer profile-drawer" style={geometry}>
    <div className="profile-drawer-title"><strong>{mode === 'unfiled' ? `未建档暂存 (${drafts.length})` : '健康档案'}</strong><button type="button" className="btn btn-sm btn-ghost" aria-label="关闭档案抽屉" onClick={onClose}><X size={16} /></button></div>
    <div className="profile-drawer-content">
      {mode === 'profile' ? <>
        <section className="profile-drawer-section" aria-label="档案头与管理">
          <h2>{profile?.name}</h2><p>{profile?.meta}</p><p className="profile-drawer-time">建立时间：{profile?.created}<br />最近更新时间：{profile?.updated}</p>
          <div className="profile-drawer-actions"><button className="btn btn-sm" type="button" onClick={() => setShowDetails(value => !value)}>编辑档案资料</button><button className="btn btn-sm btn-ghost profile-drawer-danger" type="button" onClick={onDeleteProfile}>删除整份档案</button></div>
          {showDetails && details}
        </section>
        <section className="profile-drawer-section profile-drawer-actions" aria-label="主动作栏"><button type="button" className="btn btn-sm btn-accent" disabled={busy} onClick={async () => { await onNew?.(); onClose(); }}>+ 开始新一轮分析</button>{history.length > 0 && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => { onFollowup?.(); onClose(); }}>发起复诊</button>}</section>
        <section className="profile-drawer-section" aria-label="进行中 / 待确认分析"><h3>进行中 / 待确认分析</h3>{renderDrafts()}</section>
        <section className="profile-drawer-section" aria-label="历史归档记录"><h3>历史归档记录</h3>{historyLoading ? <p role="status">历史归档记录加载中…</p> : history.length ? history.map(entry => <button type="button" className="profile-drawer-history" key={entry.id} onClick={async () => { await entry.onOpen(); onClose(); }}><strong>{entry.label}</strong><span>{entry.summary}</span><time>{entry.time}</time></button>) : <p className="profile-drawer-empty">暂无历史归档记录</p>}</section>
      </> : <section className="profile-drawer-section" aria-label="未建档暂存列表">{renderDrafts()}</section>}
      {notice && <p role="status" className="profile-drawer-notice">{notice}</p>}
    </div>
  </div>, document.body);
}
