import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { withIntentNavigationLock } from '../../lib/intentNavigationLock';
import { markProfileDeletionPending } from '../../lib/profileDeletionLocal';
import {
  clearDeletionBlocker,
  cleanDeletedProfile,
  discardRejectedProfileDeletion,
  enqueueProfileDeletion,
  pendingProfileDeletes,
  readDeletionBlocker,
  readProfileDeletionIntent,
  startProfileDeletionInBackground,
  type DeletionBlocker as Blocker,
  type DeletionIntent as Intent,
  type DeletionTarget as Target,
} from './profileDeletionRun';
import { sampleRequest } from '../../api/feedback';
import { loadDeletionProfileSummary, summaryFromTarget, type DeletionProfileSummary } from './profileDeleteSummary';
export { pendingProfileDeletes } from './profileDeletionRun';

interface Outcome { profile_id: string; command_id: string; state: string; result: string }

/**
 * 删除确认。确认卡只回答“删的是谁、这份记录是什么”：打开即用列表行已有字段渲染，
 * 病程与复诊在后台补齐，核验不在展示路径上。点击“确认删除”即入队，
 * 后续核验、落盘完整命令、逐项删除与本机清理全部由串行队列在后台完成。
 */
export default function ProfileDeleteDialog({ target, onClose, onDeleted, onAccepted }: {
  target: Target;
  onClose: () => void;
  onDeleted: () => void | Promise<void>;
  onAccepted?: () => void;
}) {
  const [intent, setIntent] = useState<Intent | null>(null);
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const [summary, setSummary] = useState<DeletionProfileSummary | null>(() => (
    summaryFromTarget(target)
  ));
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  useEffect(() => {
    let live = true;
    setError(''); setBlocker(null);
    setSummary(summaryFromTarget(target));

    let old: Intent | null = null;
    try { old = readProfileDeletionIntent(target.profile_id); }
    catch (e) { setError(e instanceof Error ? e.message : '删除原命令损坏，保留供核验'); }

    if (old) {
      setIntent(old);
      if (!old.server_deleted) {
        // 刷新跨窗口门禁用的本机标记；标记刷新失败不阻断续办，真正失败由删除请求回报。
        void withIntentNavigationLock(
          () => markProfileDeletionPending(old!.profile_id, old!.request.command_id),
          { wait: true },
        ).catch(() => undefined);
      }
      return;
    }

    // 阻塞只在真正删除失败时才会得知，记在本标签存储里；这里直接取出来给恢复入口，
    // 不在打开确认卡时触发全库核验。摘要只补全病程与复诊，不影响确认。
    const remembered = readDeletionBlocker(target.profile_id);
    if (remembered) setBlocker(remembered);
    void loadDeletionProfileSummary(target.profile_id, target.name)
      .then(value => { if (live) setSummary(value); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [target.profile_id, target.version]);

  /** 未被受理的旧命令：丢弃其证明后回到可确认状态，不生成新命令。 */
  async function discardRejection() {
    if (!intent) return;
    setSubmitting(true); setError('');
    try {
      await discardRejectedProfileDeletion(target.profile_id, intent.request.command_id);
      setIntent(null);
    } catch (e) { setError(e instanceof Error ? e.message : '未受理记录清除失败'); }
    finally { setSubmitting(false); }
  }

  async function execute() {
    setSubmitting(true); setError('');
    try {
      if (intent) {
        // 续办：原命令已落盘，直接交后台按原清单继续，不重新核验。
        if (onAccepted) { onAccepted(); void startProfileDeletionInBackground(intent); return; }
        const result = await startProfileDeletionInBackground(intent);
        if (result.status === 'cleanup_failed') throw result.error || new Error('服务端已删除，但本标签清理未完成');
        if (result.status === 'failed') throw result.error || new Error('删除未完成，原命令保留');
        await onDeleted(); return;
      }
      // 新删除：写入本机屏障后立即入队，档案此刻已从列表撤下，核验与删除在后台串行完成。
      enqueueProfileDeletion(target);
      onAccepted?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除未受理，档案仍在列表中');
    }
    finally { setSubmitting(false); }
  }

  /** 未完成命令的唯一出口：零删除才允许释放；已有进度只能继续完成原冻结清单。 */
  async function recoverBlocked(action: 'release' | 'resume') {
    if (!blocker) return;
    setSubmitting(true); setError('');
    try {
      const path = `/profiles/${encodeURIComponent(target.profile_id)}/delete-recovery`;
      const result = await sampleRequest<Outcome>(path, { command_id: blocker.command_id, action, confirm: true }, 'POST', true);
      if (result.profile_id !== target.profile_id || result.command_id !== blocker.command_id) throw new Error('恢复回执身份不一致');
      if (action === 'release') {
        if (result.result !== 'released' || result.state !== 'released') throw new Error('服务端未确认释放未完成命令');
        clearDeletionBlocker(target.profile_id);
        setBlocker(null); setIntent(null);
        const rows = await sampleRequest<Array<{ profile_id: string }>>('/profiles');
        const selected = rows.filter(p => p.profile_id === target.profile_id);
        if (selected.length !== 1) throw new Error('目标档案当前不可核验，请刷新档案列表');
        void loadDeletionProfileSummary(target.profile_id, target.name).then(setSummary).catch(() => undefined);
        return;
      }
      if (!['deleted', 'idempotent_replay'].includes(result.result) || result.state !== 'deleted') throw new Error('服务端未确认完整删除，原命令保留');
      clearDeletionBlocker(target.profile_id);
      await cleanDeletedProfile({ profile_id: target.profile_id, request: { command_id: blocker.command_id } });
      window.dispatchEvent(new Event('tcm-profile-list-changed'));
      await onDeleted();
    } catch (e) { setError(e instanceof Error ? e.message : '未完成删除的处理未成功'); }
    finally { setSubmitting(false); }
  }

  return createPortal(<div className="sample-backdrop" style={{ zIndex: 1100 }} onClick={event => { if (event.target === event.currentTarget && !submitting) onClose(); }} onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); if (!submitting) onClose(); }
    if (event.key === 'Tab') {
      const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]') || []);
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) { event.preventDefault(); first?.focus(); }
    }
  }}><section ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-busy={submitting} aria-label={intent || summary ? '删除档案确认' : blocker ? '删除档案恢复' : '删除档案影响核验'} className="sample-panel">
    <h3 className="sample-dialog-title">删除档案「{summary?.name || intent?.name || target.name}」</h3>
    {error && <p role="alert" className="sample-error">{error}</p>}
    {blocker && <>
      <p role="status">该档案有一条上次未完成的删除。</p>
      {blocker.can_release
        ? <p>上次操作没有删除任何内容，可以放弃后重新确认。</p>
        : <p>上次删除已处理了一部分，只能继续完成，不能放弃。</p>}
    </>}
    {summary && !intent && <div className="profile-delete-summary" data-testid="profile-delete-summary">
      <dl>
        <div><dt>姓名</dt><dd data-testid="delete-summary-name">{summary.name}</dd></div>
        <div><dt>性别</dt><dd data-testid="delete-summary-gender">{summary.gender}</dd></div>
        <div><dt>年龄</dt><dd data-testid="delete-summary-age">{summary.age}</dd></div>
        <div><dt>建档日期</dt><dd data-testid="delete-summary-created">{summary.createdDate}</dd></div>
        {summary.detailLoaded && <>
          <div><dt>病程记录</dt><dd>{summary.episodeCount} 条</dd></div>
          <div><dt>复诊情况</dt><dd data-testid="delete-summary-followup">{summary.degraded ? '未能完整读取' : summary.followUpCount > 0 ? `有（${summary.followUpCount} 次）` : '无'}</dd></div>
          <div className="profile-delete-summary-wide"><dt>病程诉求</dt><dd data-testid="delete-summary-complaint">{summary.latestComplaint}</dd></div>
        </>}
      </dl>
      {summary.degraded && <p role="status" className="profile-delete-summary-note">部分档案信息未能读取，请以姓名核对。</p>}
      <p className="profile-delete-summary-note">删除后不可恢复。</p>
    </div>}
    {intent && <p role="status">{intent.server_deleted ? '服务端已删除，本机记录尚待清理。' : '上次删除尚未完成，确认后将继续原来的删除。'}</p>}
    <div className="sample-row">{blocker
      ? <>
          {blocker.can_release && <button className="btn" disabled={submitting} onClick={() => void recoverBlocked('release')}>放弃未完成命令并重新核验</button>}
          {!blocker.can_release && blocker.can_resume && <button className="btn btn-danger" disabled={submitting} onClick={() => void recoverBlocked('resume')}>继续完成上次删除</button>}
        </>
      : <button className="btn btn-danger" disabled={submitting} onClick={() => void (intent?.rejection ? discardRejection() : execute())}>{intent?.rejection ? '重新确认删除' : intent ? '核验并续办' : '确认删除'}</button>}
      <button className="btn" disabled={submitting} onClick={onClose}>{intent ? '关闭（保留续办记录）' : '取消'}</button></div>
  </section></div>, document.body);
}
