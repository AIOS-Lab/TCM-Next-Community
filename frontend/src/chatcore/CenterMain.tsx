import { operatorMessage } from '../lib/operatorMessage';
import React, { useEffect, useRef, useState } from 'react';
import { suggestMentionsApi } from './api';
import type { ChatMentionRef } from './types';
import { Send, Bookmark, AlertCircle, Sparkles, RotateCcw, Edit2 } from 'lucide-react';
import { useChatCoreStore } from './store';
import ChatMarkdownRenderer from './ChatMarkdownRenderer';

export default function CenterMain() {
  const activeSessionId = useChatCoreStore((s) => s.activeSessionId);
  const messages = useChatCoreStore((s) => s.messages);
  const isSubmitting = useChatCoreStore((s) => s.isSubmitting);
  const errorMessage = useChatCoreStore((s) => s.errorMessage);
  const sendMessage = useChatCoreStore((s) => s.sendMessage);
  const retryFailedMessage = useChatCoreStore((s) => s.retryFailedMessage);
  const editFailedMessage = useChatCoreStore((s) => s.editFailedMessage);
  const clearError = useChatCoreStore((s) => s.clearError);

  const [inputText, setInputText] = useState('');
  const [selectedMentions, setSelectedMentions] = useState<ChatMentionRef[]>([]);
  const [mentionItems, setMentionItems] = useState<ChatMentionRef[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const previousSession = useRef(activeSessionId);
  const composerEpoch = useRef(0);
  useEffect(() => {
    const previous = previousSession.current;
    if (previous === activeSessionId) return;
    previousSession.current = activeSessionId;
    if ((!previous || previous.startsWith('draft-')) && isSubmitting && messages.some((message) => message.isPending)) return;
    composerEpoch.current += 1;
    setInputText('');
    setSelectedMentions([]);
    setMentionItems([]);
    setMentionOpen(false);
  }, [activeSessionId, isSubmitting, messages]);

  // 新建或切换到空白会话时，自动聚焦中栏输入框，支持直接打字交流
  useEffect(() => {
    if (activeSessionId && messages.length === 0 && !isSubmitting) {
      inputRef.current?.focus();
    }
  }, [activeSessionId, messages.length, isSubmitting]);

  // 输入框随输入内容自动往上扩充（最大约 320px，精准对应 Master 截图红框上限），超出后由内部滚动条接管
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxHeight = Math.min(320, Math.floor(window.innerHeight * 0.42));
    const nextHeight = Math.min(Math.max(el.scrollHeight, 56), maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [inputText]);

  useEffect(() => {
    if (!mentionOpen) return;
    const match = inputText.match(/@([^\s@]*)$/);
    let cancelled = false;
    void suggestMentionsApi(match?.[1] || '').then((response) => {
      if (!cancelled) setMentionItems(response.items as ChatMentionRef[]);
    }).catch(() => { if (!cancelled) setMentionItems([]); });
    return () => { cancelled = true; };
  }, [inputText, mentionOpen]);

  const handleSend = async () => {
    const text = inputText.trim();
    if (!text || isSubmitting) return;
    setMentionOpen(false);
    const epoch = composerEpoch.current;
    if (await sendMessage(text, selectedMentions) && composerEpoch.current === epoch) {
      setInputText('');
      setSelectedMentions([]);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && e.key === 'Escape') { setMentionOpen(false); return; }
    if (mentionOpen && e.key === 'Enter' && mentionItems.length > 0) {
      e.preventDefault();
      const item = mentionItems[0];
      setSelectedMentions((prev) => prev.some((m) => m.kind === item.kind && m.target_id === item.target_id) ? prev : [...prev, item]);
      setInputText((prev) => prev.replace(/@[^\s@]*$/, ''));
      setMentionOpen(false);
      return;
    }
    if (e.key === 'Backspace' && !inputText && selectedMentions.length > 0) {
      setSelectedMentions((prev) => prev.slice(0, -1));
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <main className="chatcore-center-main" data-testid="chatcore-center-main">
      <div className="chatcore-message-stream" data-testid="message-stream">
        {messages.length === 0 ? (
          <div
            data-testid="empty-dialogue-guide"
            style={{
              margin: 'auto',
              textAlign: 'center',
              maxWidth: 460,
              padding: 'var(--s-6)',
              color: 'var(--text-secondary)',
            }}
          >
            <Sparkles size={28} color="var(--accent)" style={{ marginBottom: 'var(--s-2)' }} />
            <div style={{ fontWeight: 700, fontSize: 'var(--fs-15)', color: 'var(--text)', marginBottom: 'var(--s-2)' }}>
              中医经典研读与开放辨析空间
            </div>
            <div style={{ fontSize: 'var(--fs-12)', lineHeight: 1.6 }}>
              支持探讨《伤寒论》《金匮要略》等经典条文、病机源流、经方化裁与日常亚健康调理思路。检索到的古籍条文与标准方剂将独立展示于右侧栏。
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div
              key={m.message_id}
              data-testid={`message-row-${m.role}`}
              data-sequence-no={m.sequence_no}
              className={`chatcore-msg-row ${m.role}`}
            >
              <div
                className={`chatcore-msg-bubble ${m.role} ${m.isPending ? 'pending' : ''}`}
                data-testid={`message-bubble-${m.role}`}
              >
                {m.role === 'assistant' ? (
                  <ChatMarkdownRenderer content={m.content} />
                ) : (
                  <div className="chatcore-plain-content">{m.content}</div>
                )}
                {m.role === 'assistant' && m.evidence_refs && m.evidence_refs.length > 0 && (
                  <div className="chatcore-msg-refs" data-testid="message-evidence-refs">
                    {m.evidence_refs.map((refId) => (
                      <span key={refId} className="chatcore-ref-tag">
                        <Bookmark size={10} />
                        <span>已核验参考资料</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="chatcore-msg-meta">
                <span>#{m.sequence_no}</span>
                <span>{m.role === 'operator' ? '提问者' : '中医推理席'}</span>
                {m.isPending && <span data-testid="pending-indicator">发送与循证推演中...</span>}
              </div>
              {m.role === 'operator' && m.errorState && m.command_id && (
                <div className="chatcore-message-recovery" data-testid="message-error-recovery">
                  <AlertCircle size={14} />
                  <span>{operatorMessage(m.errorState.message)}</span>
                  {m.errorState.retryable && (
                    <button type="button" data-testid="retry-message-btn" disabled={isSubmitting} onClick={() => void retryFailedMessage(m.command_id!)}>
                      <RotateCcw size={13} />{m.awaitingRefresh ? '刷新重试' : '重新生成'}
                    </button>
                  )}
                  {m.errorState.editable && (
                    <button type="button" data-testid="edit-message-btn" disabled={isSubmitting} onClick={() => {
                      setInputText(editFailedMessage(m.command_id!));
                      inputRef.current?.focus();
                    }}>
                      <Edit2 size={13} />修改问题
                    </button>
                  )}
                </div>
              )}
            </div>
          ))
        )}

        {errorMessage && (
          <div
            data-testid="chatcore-error-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: 'var(--s-2) var(--s-3)',
              backgroundColor: 'var(--bg-panel)',
              border: '1px solid var(--danger)',
              borderRadius: 'var(--r-sm)',
              color: 'var(--danger)',
              fontSize: 'var(--fs-12)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <AlertCircle size={14} />
              <span>{operatorMessage(errorMessage)}</span>
            </div>
            <button
              type="button"
              onClick={clearError}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-muted)',
                cursor: 'pointer',
                fontSize: 'var(--fs-11)',
              }}
            >
              关闭
            </button>
          </div>
        )}
      </div>

      <div className="chatcore-input-area">
        <div className="chatcore-input-box">
          {selectedMentions.length > 0 && (
            <div className="selected-mentions-bar" data-testid="selected-mentions-bar">
              {selectedMentions.map((mention) => <span className="mention-pill" key={`${mention.kind}:${mention.target_id}`}>@{mention.label}<button type="button" onClick={() => setSelectedMentions((prev) => prev.filter((m) => m !== mention))}>×</button></span>)}
            </div>
          )}
          {mentionOpen && (
            <div className="mention-suggest-popover" data-testid="mention-suggest-popover">
              <div className="mention-popover-header">
                <span>选择中医资产或会话</span>
                <button type="button" onClick={() => setMentionOpen(false)} style={{ border: 0, background: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>×</button>
              </div>
              {mentionItems.length === 0 ? (
                <div className="mention-popover-empty">未匹配到资产，可输入方名、书名或会话关键词</div>
              ) : (
                mentionItems.map((item) => (
                  <button
                    type="button"
                    key={`${item.kind}:${item.target_id}`}
                    onClick={() => {
                      setSelectedMentions((prev) => [...prev, item]);
                      setInputText((prev) => prev.replace(/@[^\s@]*$/, ''));
                      setMentionOpen(false);
                      setTimeout(() => inputRef.current?.focus(), 0);
                    }}
                  >
                    <div style={{ fontWeight: 600 }}>{item.label}</div>
                    {item.subtitle && <small>{item.subtitle}</small>}
                  </button>
                ))
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            className="chatcore-textarea"
            data-testid="chatcore-input"
            placeholder="输入中医经典、病机、方剂或调理问题（Enter 发送，Shift+Enter 换行）..."
            value={inputText}
            onChange={(e) => {
              const val = e.target.value;
              setInputText(val);
              setMentionOpen(/@[^\s@]*$/.test(val));
            }}
            onKeyDown={handleKeyDown}
            disabled={isSubmitting}
          />
          <div className="chatcore-input-actions">
            <button
              type="button"
              className="chatcore-mention-trigger-btn"
              data-testid="mention-trigger-btn"
              onClick={() => {
                if (!inputText.endsWith('@')) {
                  setInputText((prev) => (prev ? `${prev} @` : '@'));
                }
                setMentionOpen(true);
                setTimeout(() => inputRef.current?.focus(), 0);
              }}
            >
              @ 引用资产
            </button>
            <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)' }}>
              支持本地古籍与标准方剂资料检索
            </span>
            <button
              type="button"
              className="chatcore-send-btn"
              data-testid="chatcore-send-btn"
              onClick={handleSend}
              disabled={isSubmitting || !inputText.trim()}
            >
              <Send size={13} />
              <span>{isSubmitting ? '推演中...' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
