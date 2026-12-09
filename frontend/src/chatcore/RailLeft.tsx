import React, { useEffect, useRef, useState } from 'react';
import {
  Plus,
  MessageSquare,
  Edit2,
  Check,
  FolderPlus,
  ChevronDown,
  ChevronRight,
  Archive,
  Trash2,
  RotateCcw,
  GripVertical,
  MoreHorizontal,
} from 'lucide-react';
import { useChatCoreStore } from './store';
import type { ChatSession } from './types';

const TREE_STORAGE_KEY = 'tcm-next.chatcore.topic-tree.v1';

interface RailLeftProps {
  onSessionSelected?: (sessionId: string) => void;
}

export default function RailLeft({ onSessionSelected }: RailLeftProps = {}) {
  const topics = useChatCoreStore((s) => s.topics);
  const sessions = useChatCoreStore((s) => s.sessions);
  const counts = useChatCoreStore((s) => s.counts);
  const isLoadingSessions = useChatCoreStore((s) => s.isLoadingSessions);
  const hasMoreActive = useChatCoreStore((s) => s.hasMoreActive);
  const loadMoreSessions = useChatCoreStore((s) => s.loadMoreSessions);
  const fetchArchivedSessions = useChatCoreStore((s) => s.fetchArchivedSessions);
  const fetchDeletedSessions = useChatCoreStore((s) => s.fetchDeletedSessions);
  const activeSessionId = useChatCoreStore((s) => s.activeSessionId);
  const selectSession = useChatCoreStore((s) => s.selectSession);
  const createNewSession = useChatCoreStore((s) => s.createNewSession);
  const createTopic = useChatCoreStore((s) => s.createTopic);
  const renameTopic = useChatCoreStore((s) => s.renameTopic);
  const renameSession = useChatCoreStore((s) => s.renameSession);
  const moveSession = useChatCoreStore((s) => s.moveSession);
  const archiveSession = useChatCoreStore((s) => s.archiveSession);
  const restoreSession = useChatCoreStore((s) => s.restoreSession);
  const deleteSession = useChatCoreStore((s) => s.deleteSession);
  const undeleteSession = useChatCoreStore((s) => s.undeleteSession);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [topicEditValue, setTopicEditValue] = useState('');
  const [unassignedExpanded, setUnassignedExpanded] = useState(true);
  const [expandedTopicIds, setExpandedTopicIds] = useState<string[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(TREE_STORAGE_KEY) || '{"schema_version":1,"expanded_topic_ids":[]}');
      return Array.isArray(parsed.expanded_topic_ids) ? parsed.expanded_topic_ids : [];
    } catch {
      return [];
    }
  });
  const [openMenuSessionId, setOpenMenuSessionId] = useState<string | null>(null);
  const [isCreatingChat, setIsCreatingChat] = useState(false);
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);

  const lastAutoExpandedSessionRef = useRef<string | null>(null);

  // 仅当切换当前选中会话时，自动展开其所属话题；允许用户随后手动点击收回该话题容器
  useEffect(() => {
    if (!activeSessionId || lastAutoExpandedSessionRef.current === activeSessionId) return;
    lastAutoExpandedSessionRef.current = activeSessionId;
    const currentSession = sessions.find((s) => s.session_id === activeSessionId);
    const tid = currentSession?.topic_id;
    if (tid) {
      setExpandedTopicIds((current) => {
        if (current.includes(tid)) return current;
        const next = [...current, tid];
        try {
          localStorage.setItem(TREE_STORAGE_KEY, JSON.stringify({ schema_version: 1, expanded_topic_ids: next }));
        } catch {
          /* memory fallback */
        }
        return next;
      });
    }
  }, [activeSessionId, sessions]);

  // 点击外部或按 Escape 自动关闭三个点操作菜单
  useEffect(() => {
    if (!openMenuSessionId) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-session-menu-root="true"]')) return;
      setOpenMenuSessionId(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenuSessionId(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuSessionId]);

  const activeTopics = topics.filter((t) => t.status === 'active');
  // 恢复历史会话可见性：已持久化 active 会话无论摘要是否为零均可见；本地草稿仅展示当前编辑项 (FIX-01)
  const activeSessions = sessions.filter(
    (s) => s.status === 'active' && (!s.isDraft || s.session_id === activeSessionId)
  );
  const archivedSessions = sessions.filter((s) => s.status === 'archived');
  const deletedSessions = sessions.filter((s) => s.status === 'deleted');
  const unassignedSessions = activeSessions.filter(
    (s) => !s.topic_id || !activeTopics.some((t) => t.topic_id === s.topic_id)
  );

  const sessionsForTopic = (topicId: string) => activeSessions.filter((s) => s.topic_id === topicId);

  const handleStartEdit = (e: React.MouseEvent, session: ChatSession) => {
    e.stopPropagation();
    setOpenMenuSessionId(null);
    setEditingId(session.session_id);
    setEditValue(session.title);
  };

  const handleConfirmEdit = async (e: React.MouseEvent | React.FormEvent, sessionId: string) => {
    e.stopPropagation();
    if (editValue.trim()) await renameSession(sessionId, editValue.trim());
    setEditingId(null);
  };

  const setTopicExpandedState = (updater: (current: string[]) => string[]) => {
    setExpandedTopicIds((current) => {
      const next = updater(current);
      try {
        localStorage.setItem(TREE_STORAGE_KEY, JSON.stringify({ schema_version: 1, expanded_topic_ids: next }));
      } catch {
        /* memory fallback */
      }
      return next;
    });
  };

  const toggleTopic = (topicId: string) => {
    setTopicExpandedState((current) =>
      current.includes(topicId) ? current.filter((id) => id !== topicId) : [...current, topicId]
    );
  };

  const ensureTopicExpanded = (topicId: string) => {
    setTopicExpandedState((current) => (current.includes(topicId) ? current : [...current, topicId]));
  };

  const handleStartNewChat = async () => {
    if (isCreatingChat) return;
    setIsCreatingChat(true);
    try {
      // 业界通用标准：新建对话默认不属于任何话题容器，直接进入空白界面，一二轮后自动生成标题
      await createNewSession('新对话', null);
      setUnassignedExpanded(true);
    } finally {
      setIsCreatingChat(false);
    }
  };

  const handleCreateTopic = async () => {
    // 零弹窗阻塞：直接创建话题容器并开启行内编辑，用户可按回车重命名或保留默认名称
    const topic = await createTopic('新话题');
    if (topic) {
      ensureTopicExpanded(topic.topic_id);
      setEditingTopicId(topic.topic_id);
      setTopicEditValue('新话题');
    }
  };

  const handleCreateSession = async (topicId: string | null) => {
    await createNewSession('新对话', topicId);
    if (topicId) ensureTopicExpanded(topicId);
    else setUnassignedExpanded(true);
  };

  const handleDeleteSession = async (session: ChatSession) => {
    setOpenMenuSessionId(null);
    const confirmed = window.confirm(`确定删除会话“${session.title}”？删除后该会话将进入“最近删除”，可恢复。`);
    if (confirmed) await deleteSession(session.session_id);
  };

  const handleUndeleteSession = async (session: ChatSession) => {
    await undeleteSession(session.session_id);
  };

  const isSessionInUnassigned = (sessionId: string) =>
    unassignedSessions.some((session) => session.session_id === sessionId);

  const moveViaDragFallback = async (sessionId: string, topicId: string | null) => {
    await moveSession(sessionId, topicId);
  };

  const formatRelativeTime = (timestamp: number) => {
    const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
    if (elapsed < 60) return '刚刚';
    if (elapsed < 3600) return `${Math.floor(elapsed / 60)} 分钟前`;
    if (elapsed < 86400) return `${Math.floor(elapsed / 3600)} 小时前`;
    return new Date(timestamp * 1000).toLocaleDateString('zh-CN');
  };

  const renderSession = (session: ChatSession) => {
    const isActive = session.session_id === activeSessionId;
    const isEditing = editingId === session.session_id;
    const isMenuOpen = openMenuSessionId === session.session_id;

    return (
      <div
        key={session.session_id}
        data-session-id={session.session_id}
        data-testid={`session-${session.session_id}`}
        aria-current={isActive ? 'page' : undefined}
        className={`chatcore-session-item list-item ${isActive ? 'active' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
        draggable={!isEditing}
        onDragStart={(event) => {
          setOpenMenuSessionId(null);
          setDraggingSessionId(session.session_id);
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', session.session_id);
          event.dataTransfer.setData('application/x-tcm-session-id', session.session_id);
        }}
        onDragEnd={() => {
          if (dropTargetId === 'unassigned' && session.topic_id) void moveViaDragFallback(session.session_id, null);
          else if (dropTargetId && dropTargetId !== 'unassigned' && dropTargetId !== session.topic_id)
            void moveViaDragFallback(session.session_id, dropTargetId);
          setDraggingSessionId(null);
          setDropTargetId(null);
        }}
        onClick={() => {
          selectSession(session.session_id);
          onSessionSelected?.(session.session_id);
        }}
        tabIndex={0}
      >
        {isEditing ? (
          <form
            style={{ display: 'flex', alignItems: 'center', gap: 4, width: '100%' }}
            onSubmit={(event) => {
              event.preventDefault();
              void handleConfirmEdit(event, session.session_id);
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <input
              type="text"
              value={editValue}
              onChange={(event) => setEditValue(event.target.value)}
              data-testid="rename-session-input"
              autoFocus
              maxLength={80}
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 'var(--fs-12)',
                padding: '2px 4px',
                borderRadius: 4,
                border: '1px solid var(--accent)',
                backgroundColor: 'var(--bg-canvas)',
                color: 'var(--text)',
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setEditingId(null);
              }}
            />
            <button
              type="submit"
              data-testid="confirm-rename-btn"
              className="chatcore-session-action"
              title="保存重命名"
            >
              <Check size={14} />
            </button>
          </form>
        ) : (
          <>
            <div className="chatcore-session-main" title={session.title}>
              <GripVertical size={12} className="chatcore-session-grip" />
              <MessageSquare size={13} style={{ flexShrink: 0 }} />
              <div className="chatcore-session-title-stack">
                <span className="li-title chatcore-session-title-text">{session.title}</span>
                <span className="chatcore-session-meta-subline" data-testid="session-meta-subline">
                  {session.turn_count || 0} 轮 ({session.message_count || 0} 条) · {formatRelativeTime(session.updated_at)}
                </span>
              </div>
            </div>
            <div className="chatcore-session-hover-tooltip" data-testid="session-hover-tooltip" role="tooltip">
              <strong>完整标题：{session.title}</strong>
              <span>对话记录</span>
              <span>起因：{session.first_message_excerpt || '暂无消息'}</span>
              <span>最新：{session.last_focus_summary || '暂无消息'}</span>
            </div>

            <div
              className="chatcore-session-menu-wrap"
              data-session-menu-root="true"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                title="更多会话操作"
                aria-label={`会话 ${session.title} 更多操作`}
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                data-testid={`session-more-btn-${session.session_id}`}
                className={`chatcore-session-more-btn ${isMenuOpen ? 'open' : ''}`}
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenMenuSessionId((prev) => (prev === session.session_id ? null : session.session_id));
                }}
              >
                <MoreHorizontal size={14} />
              </button>

              {isMenuOpen && (
                <div
                  className="chatcore-session-dropdown"
                  role="menu"
                  data-testid={`session-menu-${session.session_id}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`edit-session-${session.session_id}`}
                    className="chatcore-dropdown-item"
                    onClick={(event) => handleStartEdit(event, session)}
                  >
                    <Edit2 size={12} />
                    <span>重命名会话</span>
                  </button>

                  <div className="chatcore-dropdown-move-row">
                    <span className="chatcore-dropdown-label">归入话题</span>
                    <select
                      className="chatcore-session-move-select"
                      title="移动会话到话题"
                      aria-label={`移动会话 ${session.title} 到话题`}
                      data-testid={`move-session-${session.session_id}`}
                      value={session.topic_id || ''}
                      onChange={(event) => {
                        const targetTopicId = event.target.value || null;
                        setOpenMenuSessionId(null);
                        void moveSession(session.session_id, targetTopicId);
                      }}
                    >
                      <option value="">未归入话题</option>
                      {activeTopics.map((topic) => (
                        <option key={topic.topic_id} value={topic.topic_id}>
                          {topic.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  {session.status === 'archived' ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid={`restore-session-${session.session_id}`}
                      className="chatcore-dropdown-item"
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        void restoreSession(session.session_id);
                      }}
                    >
                      <RotateCcw size={12} />
                      <span>恢复到主列表</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid={`archive-session-${session.session_id}`}
                      className="chatcore-dropdown-item"
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        void archiveSession(session.session_id);
                      }}
                    >
                      <Archive size={12} />
                      <span>归档会话</span>
                    </button>
                  )}

                  <div className="chatcore-dropdown-divider" />

                  <button
                    type="button"
                    role="menuitem"
                    data-testid={`delete-session-${session.session_id}`}
                    className="chatcore-dropdown-item danger"
                    onClick={() => void handleDeleteSession(session)}
                  >
                    <Trash2 size={12} />
                    <span>删除会话</span>
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <aside id="chatcore-rail-left" className="chatcore-rail-left" data-testid="chatcore-rail-left" tabIndex={-1}>
      <div className="chatcore-rail-header">
        <button
          type="button"
          className="chatcore-new-btn chatcore-new-chat-main-btn"
          data-testid="new-session-btn"
          title="新建对话（直接进入空白对话，一二轮后自动生成标题）"
          disabled={isCreatingChat}
          onClick={() => void handleStartNewChat()}
        >
          <Plus size={15} />
          <span>新建对话</span>
        </button>
        <button
          type="button"
          className="chatcore-new-topic-icon-btn"
          data-testid="new-topic-btn"
          title="新建话题容器"
          onClick={() => void handleCreateTopic()}
        >
          <FolderPlus size={15} />
        </button>
      </div>

      <div
        className={`chatcore-session-list ${dropTargetId === 'unassigned' ? 'chatcore-drop-target' : ''}`}
        data-testid="session-list"
        onDragOver={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            setDropTargetId('unassigned');
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const draggedId =
            event.dataTransfer.getData('application/x-tcm-session-id') ||
            event.dataTransfer.getData('text/plain') ||
            draggingSessionId;
          if (draggedId && !isSessionInUnassigned(draggedId)) void moveSession(draggedId, null);
          setDraggingSessionId(null);
          setDropTargetId(null);
        }}
      >
        {/* 未归入话题分组：支持点击展开/收回，并支持拖入会话 */}
        <section
          className={`chatcore-topic-group ${dropTargetId === 'unassigned' ? 'chatcore-drop-target' : ''}`}
          data-testid="drop-group-unassigned"
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setDropTargetId('unassigned');
            event.dataTransfer.dropEffect = 'move';
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTargetId(null);
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const draggedId =
              event.dataTransfer.getData('application/x-tcm-session-id') ||
              event.dataTransfer.getData('text/plain') ||
              draggingSessionId;
            if (draggedId && !isSessionInUnassigned(draggedId)) void moveSession(draggedId, null);
            setDraggingSessionId(null);
            setDropTargetId(null);
          }}
        >
          <button
            type="button"
            className="chatcore-unassigned-header"
            data-testid="drop-zone-unassigned"
            aria-expanded={unassignedExpanded}
            onClick={() => setUnassignedExpanded((v) => !v)}
            onDragOver={(event) => {
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = 'move';
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const draggedId = event.dataTransfer.getData('application/x-tcm-session-id') || draggingSessionId;
              if (draggedId && !isSessionInUnassigned(draggedId)) void moveSession(draggedId, null);
              setDraggingSessionId(null);
              setDropTargetId(null);
            }}
          >
            {unassignedExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span style={{ flex: 1 }}>未归入话题</span>
            <span className="chatcore-topic-count">{unassignedSessions.length}</span>
          </button>
          {unassignedExpanded && (
            <div className="chatcore-topic-sessions">
              {unassignedSessions.map(renderSession)}
              {unassignedSessions.length === 0 && <div className="chatcore-topic-empty">暂无未归类会话</div>}
            </div>
          )}
        </section>

        {/* 手动话题分组列表：点击标题或折叠箭头均可自由展开/收回 */}
        {activeTopics.map((topic) => {
          const topicSessions = sessionsForTopic(topic.topic_id);
          const expanded = expandedTopicIds.includes(topic.topic_id);
          const isEditingTopic = editingTopicId === topic.topic_id;
          return (
            <section
              key={topic.topic_id}
              className={`chatcore-topic-group ${dropTargetId === topic.topic_id ? 'chatcore-drop-target' : ''}`}
              data-testid={`topic-group-${topic.topic_id}`}
              onDragOver={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDropTargetId(topic.topic_id);
                event.dataTransfer.dropEffect = 'move';
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTargetId(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const draggedId =
                  event.dataTransfer.getData('application/x-tcm-session-id') ||
                  event.dataTransfer.getData('text/plain') ||
                  draggingSessionId;
                if (draggedId) void moveSession(draggedId, topic.topic_id);
                setDraggingSessionId(null);
                setDropTargetId(null);
              }}
            >
              <div
                className="chatcore-topic-header"
                data-testid={`drop-zone-topic-${topic.topic_id}`}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = 'move';
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const draggedId = event.dataTransfer.getData('application/x-tcm-session-id') || draggingSessionId;
                  if (draggedId) void moveSession(draggedId, topic.topic_id);
                  setDraggingSessionId(null);
                  setDropTargetId(null);
                }}
              >
                <button
                  type="button"
                  className="chatcore-topic-toggle"
                  data-testid={`toggle-topic-${topic.topic_id}`}
                  aria-expanded={expanded}
                  onClick={() => toggleTopic(topic.topic_id)}
                >
                  {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
                {isEditingTopic ? (
                  <form
                    style={{ display: 'flex', gap: 4, flex: 1, minWidth: 0 }}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (topicEditValue.trim()) void renameTopic(topic.topic_id, topicEditValue.trim());
                      setEditingTopicId(null);
                    }}
                  >
                    <input
                      value={topicEditValue}
                      onChange={(event) => setTopicEditValue(event.target.value)}
                      autoFocus
                      maxLength={80}
                      data-testid="rename-topic-input"
                      onBlur={() => {
                        if (topicEditValue.trim() && topicEditValue.trim() !== topic.title) {
                          void renameTopic(topic.topic_id, topicEditValue.trim());
                        }
                        setEditingTopicId(null);
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 'var(--fs-12)',
                        padding: '2px 4px',
                        borderRadius: 4,
                        border: '1px solid var(--accent)',
                        backgroundColor: 'var(--bg-canvas)',
                        color: 'var(--text)',
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setEditingTopicId(null);
                      }}
                    />
                    <button type="submit" className="chatcore-session-action" title="保存话题名称">
                      <Check size={13} />
                    </button>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className="chatcore-topic-title-button"
                      title={topic.title}
                      onClick={() => toggleTopic(topic.topic_id)}
                    >
                      <span className="chatcore-topic-title">{topic.title}</span>
                      <span className="chatcore-topic-count">{topic.session_count ?? topicSessions.length}</span>
                    </button>
                    <div className="chatcore-topic-header-actions">
                      <button
                        type="button"
                        className="chatcore-session-action"
                        title="在此话题中新建会话"
                        data-testid={`new-session-in-${topic.topic_id}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleCreateSession(topic.topic_id);
                        }}
                      >
                        <Plus size={13} />
                      </button>
                      <button
                        type="button"
                        className="chatcore-session-action"
                        title="重命名话题"
                        data-testid={`edit-topic-${topic.topic_id}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setEditingTopicId(topic.topic_id);
                          setTopicEditValue(topic.title);
                        }}
                      >
                        <Edit2 size={12} />
                      </button>
                    </div>
                  </>
                )}
              </div>
              {expanded && (
                <div className="chatcore-topic-sessions">
                  {topicSessions.map(renderSession)}
                  {topicSessions.length === 0 && <div className="chatcore-topic-empty">暂无会话</div>}
                </div>
              )}
            </section>
          );
        })}

        {/* 历史会话分页：首屏只取第一页，但其余历史必须可达 (FIX-01) */}
        {hasMoreActive && (
          <button
            type="button"
            className="chatcore-load-more"
            data-testid="load-more-sessions"
            disabled={isLoadingSessions}
            onClick={() => void loadMoreSessions()}
          >
            {isLoadingSessions ? '正在加载…' : `加载更早会话（已显示 ${activeSessions.length} / ${counts.active}）`}
          </button>
        )}

        {/* 已归档分组：按需加载已归档列表 */}
        <section className="chatcore-topic-group">
          <button
            type="button"
            className="chatcore-unassigned-header"
            data-testid="archived-sessions-toggle"
            aria-expanded={showArchived}
            onClick={() => {
              setShowArchived((v) => {
                const next = !v;
                if (next) void fetchArchivedSessions();
                return next;
              });
            }}
          >
            {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span style={{ flex: 1 }}>已归档</span>
            <span className="chatcore-topic-count">{counts.archived || archivedSessions.length}</span>
          </button>
          {showArchived && (
            <div className="chatcore-topic-sessions">
              {archivedSessions.map(renderSession)}
              {archivedSessions.length === 0 && <div className="chatcore-topic-empty">暂无已归档会话</div>}
            </div>
          )}
        </section>

        {/* 最近删除分组：按需加载最近删除列表 */}
        <section className="chatcore-topic-group">
          <button
            type="button"
            className="chatcore-unassigned-header"
            data-testid="deleted-sessions-toggle"
            aria-expanded={showDeleted}
            onClick={() => {
              setShowDeleted((v) => {
                const next = !v;
                if (next) void fetchDeletedSessions();
                return next;
              });
            }}
          >
            {showDeleted ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span style={{ flex: 1 }}>最近删除</span>
            <span className="chatcore-topic-count">{counts.deleted || deletedSessions.length}</span>
          </button>
          {showDeleted && (
            <div className="chatcore-topic-sessions">
              {deletedSessions.map((session) => (
                <div
                  key={session.session_id}
                  className="chatcore-session-item"
                  data-testid={`deleted-session-${session.session_id}`}
                >
                  <div className="chatcore-session-main" title={session.title}>
                    <MessageSquare size={13} style={{ flexShrink: 0 }} />
                    <span className="li-title chatcore-session-title-text">{session.title}</span>
                  </div>
                  <button
                    type="button"
                    className="chatcore-session-action"
                    title="恢复会话"
                    onClick={() => void handleUndeleteSession(session)}
                  >
                    <RotateCcw size={12} />
                  </button>
                </div>
              ))}
              {deletedSessions.length === 0 && <div className="chatcore-topic-empty">暂无最近删除会话</div>}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
