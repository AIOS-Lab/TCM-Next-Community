import { useEffect, useRef, useState } from 'react';
import { genCommandId } from '../../../lib/id';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';
import { consultRoundReadonly, readConsultHistory } from '../../../api/consult';
import { roundDiscussionScope } from '../../../store/analysisRun';
import { readableAnalysisText } from './formatting';
import type { DiscussionProps, DiscussionTurn } from './factLayers';

export function RoundReadonlyConsult(props: DiscussionProps) {
  const scope = props.mode === 'round-readonly' ? props.scope : null;
  const profileId = useWorkbenchStore(state => state.profileId);
  const episodeId = useWorkbenchStore(state => state.episodeId);
  const historyTarget = props.mode === 'history' ? props.target : null;
  const targetProfile = historyTarget?.profileId ?? profileId;
  const targetEpisode = historyTarget?.episodeId ?? episodeId;
  const targetWorkflow = historyTarget?.workflowId ?? scope?.workflowId;
  const runId = historyTarget?.runId ?? scope?.runId;
  const generation = historyTarget?.generation ?? scope?.generation;
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<DiscussionTurn[]>([]);
  const [historyStatus, setHistoryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    if (!targetProfile || !targetEpisode || !targetWorkflow) return;
    let current = true;
    const target = { profileId: targetProfile, episodeId: targetEpisode, workflowId: targetWorkflow };
    void readConsultHistory(runId !== undefined && generation !== undefined ? { ...target, runId, generation } : target).then(items => {
      if (!current) return;
      const restored = items.filter(item => !scope || (item.reasoning_version === scope.reasoningVersion && item.review_version === scope.reviewVersion))
        .map(item => ({ commandId: item.command_id, question: item.message, reply: item.reply, references: item.references }));
      setMessages(previous => [...new Map([...restored, ...previous].map(turn => [turn.commandId, turn])).values()]);
      setHistoryStatus('ready');
    }).catch(() => { if (current) setHistoryStatus('error'); });
    return () => { current = false; };
  }, [targetProfile, targetEpisode, targetWorkflow, runId, generation, scope?.key]);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<{ message: string; commandId: string } | null>(null);
  const inFlight = useRef(false);
  const messagesRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const region = messagesRef.current;
    if (region) region.scrollTop = region.scrollHeight;
  }, [messages, pending]);
  async function send() {
    if (!scope) return;
    const message = input.trim();
    const current = () => {
      const state = useWorkbenchStore.getState();
      return state.phase !== 'closed' && state.profileId === profileId && state.episodeId === episodeId && state.workflowId === scope.workflowId
        && state.viewStep === null && state.viewRoundIndex === null && !state.profileDeletionPending
        && roundDiscussionScope(state.analysisRun)?.key === scope.key;
    };
    if (!message || !profileId || !episodeId || inFlight.current || !current()) return;
    if (request.current?.message !== message) request.current = { message, commandId: genCommandId() };
    inFlight.current = true;
    setPending(true); setFailed(false);
    try {
      const { commandId } = request.current;
      const answer = await consultRoundReadonly({ scope, profileId, episodeId, message, commandId });
      if (!current()) return;
      setMessages(previous => previous.some(turn => turn.commandId === commandId) ? previous : [...previous, { commandId, question: message, reply: answer.reply, references: answer.references }]);
      setInput(''); request.current = null;
    } catch {
      if (current()) setFailed(true);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return <section className="p2-consult" data-testid="p2-consult">
    <p className="p2-consult-note">{scope ? '基于本轮研析上下文只读探讨，不直接改写方案' : '历史分析只读参考，不可继续发送'}</p>
    <div className="p2-consult-messages" ref={messagesRef} role="log" aria-label="本轮讨论消息">
      {historyStatus === 'loading' && <p>正在读取讨论记录…</p>}
      {historyStatus === 'error' && <p role="status">讨论记录暂不可读取</p>}
      {historyStatus === 'ready' && messages.length === 0 && <p>本轮暂无 AI 讨论记录</p>}
      {messages.map(entry => <div className="p2-consult-turn" key={entry.commandId}><p>{readableAnalysisText(entry.question)}</p><p>{readableAnalysisText(entry.reply) || '本次未提供可展示的答复'}</p>{[...new Set(entry.references.map(readableAnalysisText).filter(Boolean))].map(ref => <p key={ref}>{ref}</p>)}</div>)}
      {pending && <p className="is-ai-thinking">正在整理本轮答复…</p>}
      {failed && <p role="alert">暂未取得本轮讨论答复，可以重新发送。</p>}
    </div>
    {scope && <form className="p2-consult-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label className="t-meta" htmlFor="p2-consult-input">如需补充信息，请返回分析页面核对后重新推演</label>
      <textarea id="p2-consult-input" className="ctrl-textarea" aria-label="输入你想讨论的问题" placeholder="输入你想讨论的问题" value={input} disabled={pending} onChange={event => { setInput(event.target.value); setFailed(false); }} />
      <button type="submit" className="btn btn-primary" disabled={pending || !input.trim()}>{failed ? '重新发送' : '发送'}</button>
    </form>}
  </section>;
}
