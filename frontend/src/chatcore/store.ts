// 自由对话 Zustand 状态管理（大纲 §8.7 / WP-CORE-2 / WP-CORE-3）

import { create } from 'zustand';
import {
  archiveSessionApi,
  createSessionApi,
  createTopicApi,
  deleteSessionApi,
  undeleteSessionApi,
  getArtifactsApi,
  getBootstrapApi,
  getMessagesApi,
  listSessionsApi,
  moveSessionApi,
  renameSessionApi,
  renameTopicApi,
  restoreSessionApi,
  sendCommandApi,
} from './api';
import type { ChatArtifact, ChatMessage, ChatMentionRef, ChatSession, ChatTopic } from './types';

interface ChatCoreCounts {
  active: number;
  archived: number;
  deleted: number;
}

interface ChatCoreState {
  topics: ChatTopic[];
  sessions: ChatSession[];
  counts: ChatCoreCounts;
  draftSession: ChatSession | null;
  activeSessionId: string | null;
  messages: ChatMessage[];
  artifacts: ChatArtifact[];
  isLoadingSessions: boolean;
  isLoadingMessages: boolean;
  isSubmitting: boolean;
  isArchivedLoaded: boolean;
  isDeletedLoaded: boolean;
  activeOffset: number;
  hasMoreActive: boolean;
  errorMessage: string | null;

  // 动作
  fetchSessions: () => Promise<void>;
  loadMoreSessions: () => Promise<void>;
  fetchArchivedSessions: () => Promise<void>;
  fetchDeletedSessions: () => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  createNewSession: (title?: string, topicId?: string | null) => Promise<string>;
  createTopic: (title: string) => Promise<ChatTopic | null>;
  renameTopic: (topicId: string, title: string) => Promise<void>;
  renameSession: (sessionId: string, newTitle: string) => Promise<void>;
  moveSession: (sessionId: string, topicId: string | null) => Promise<void>;
  archiveSession: (sessionId: string) => Promise<void>;
  restoreSession: (sessionId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  undeleteSession: (sessionId: string) => Promise<void>;
  sendMessage: (text: string, mentions?: ChatMentionRef[]) => Promise<boolean>;
  retryFailedMessage: (commandId: string) => Promise<boolean>;
  editFailedMessage: (commandId: string) => string;
  clearError: () => void;
}

const inFlightBySession = new Map<string, ChatMessage>();

async function deliverMessage(
  message: ChatMessage, sid: string,
  set: (update: Partial<ChatCoreState> | ((state: ChatCoreState) => Partial<ChatCoreState>)) => void,
  get: () => ChatCoreState,
): Promise<boolean> {
  inFlightBySession.set(sid, { ...message, isPending: true, errorState: undefined });
  let accepted = Boolean(message.awaitingRefresh);
  try {
    if (!accepted) {
      await sendCommandApi({ command_id: message.command_id!, session_id: sid, message: message.content, mentions: message.mentions });
      accepted = true;
    }
    const [messages, artifacts, boot] = await Promise.all([getMessagesApi(sid), getArtifactsApi(sid), getBootstrapApi(50, 'active')]);
    set((state) => {
      const active = boot.sessions || [];
      const counts = boot.counts || state.counts;
      return {
        ...(state.activeSessionId === sid ? { messages, artifacts, isSubmitting: false } : {}),
        counts, activeOffset: active.length,
        hasMoreActive: active.length < counts.active, topics: boot.topics || [],
        sessions: [...(state.draftSession ? [state.draftSession] : []), ...active, ...state.sessions.filter((item) => item.status !== 'active')],
      };
    });
  } catch (error) {
    const detail = (error as { detail?: { error_code?: string; retryable?: boolean; editable?: boolean } })?.detail;
    if (get().activeSessionId === sid) set((state) => ({
      isSubmitting: false,
      messages: state.messages.map((item) => item.command_id !== message.command_id ? item : {
        ...item, isPending: false, awaitingRefresh: accepted,
        errorState: {
          error_code: accepted ? 'refresh_pending' : detail?.error_code || 'model_failed',
          message: accepted ? '消息已提交，回复暂未刷新，可点击刷新重试。' : '发送未完成，输入已保留，请重试。',
          retryable: accepted || detail?.retryable !== false,
          editable: !accepted && detail?.editable !== false,
        },
      }),
    }));
  } finally {
    inFlightBySession.delete(sid);
  }
  return accepted;
}

export const useChatCoreStore = create<ChatCoreState>((set, get) => ({
  topics: [],
  sessions: [],
  counts: { active: 0, archived: 0, deleted: 0 },
  draftSession: null,
  activeSessionId: null,
  messages: [],
  artifacts: [],
  isLoadingSessions: false,
  isLoadingMessages: false,
  isSubmitting: false,
  isArchivedLoaded: false,
  isDeletedLoaded: false,
  activeOffset: 0,
  hasMoreActive: false,
  errorMessage: null,

  clearError: () => set({ errorMessage: null }),

  fetchSessions: async () => {
    const requestSessionId = get().activeSessionId;
    set({ isLoadingSessions: true, errorMessage: null });
    try {
      // 首屏使用 Bootstrap API 聚合加载活动会话与话题计数，不扫描消息文件 (WP-CORE-2)
      const boot = await getBootstrapApi(50, 'active');
      const activeSessions = boot.sessions || [];

      // 若已加载归档/删除分组，保留内存状态，避免分组被清空 (FIX-10)
      const currentArchived = get().isArchivedLoaded ? get().sessions.filter((s) => s.status === 'archived') : [];
      const currentDeleted = get().isDeletedLoaded ? get().sessions.filter((s) => s.status === 'deleted') : [];

      // 若当前存在正在编辑的本地草稿，保留在会话首位 (WP-CORE-3)
      const draft = get().draftSession;
      let combinedActive = activeSessions;
      if (draft && !activeSessions.some((s) => s.session_id === draft.session_id)) {
        combinedActive = [draft, ...activeSessions];
      }

      const counts = boot.counts || { active: 0, archived: 0, deleted: 0 };
      set({
        sessions: [...combinedActive, ...currentArchived, ...currentDeleted],
        topics: boot.topics || [],
        counts,
        activeOffset: activeSessions.length,
        hasMoreActive: activeSessions.length < counts.active,
        isLoadingSessions: false,
      });

      const validActive = combinedActive.filter((s) => s.status === 'active');
      if (get().activeSessionId === requestSessionId && !validActive.some((session) => session.session_id === get().activeSessionId)) {
        if (validActive.length > 0) {
          await get().selectSession(validActive[0].session_id);
        } else {
          set({ activeSessionId: null, messages: [], artifacts: [] });
        }
      }
    } catch (err: any) {
      set({ isLoadingSessions: false, ...(get().activeSessionId === requestSessionId ? { errorMessage: '获取会话列表失败' } : {}) });
    }
  },

  loadMoreSessions: async () => {
    const { isLoadingSessions, hasMoreActive, activeOffset } = get();
    if (isLoadingSessions || !hasMoreActive) return;

    set({ isLoadingSessions: true, errorMessage: null });
    try {
      const boot = await getBootstrapApi(50, 'active', activeOffset);
      const incoming = boot.sessions || [];
      const incomingIds = new Set(incoming.map((s) => s.session_id));
      const draft = get().draftSession;
      const currentActive = get().sessions.filter(
        (s) => s.status === 'active' && !s.isDraft && !incomingIds.has(s.session_id)
      );
      const archived = get().isArchivedLoaded ? get().sessions.filter((s) => s.status === 'archived') : [];
      const deleted = get().isDeletedLoaded ? get().sessions.filter((s) => s.status === 'deleted') : [];
      const counts = boot.counts || get().counts;
      const nextOffset = activeOffset + incoming.length;
      const merged = [
        ...(draft ? [draft] : []),
        ...currentActive,
        ...incoming,
        ...archived,
        ...deleted,
      ];

      set({
        sessions: merged,
        topics: boot.topics?.length ? boot.topics : get().topics,
        counts,
        activeOffset: nextOffset,
        hasMoreActive: incoming.length > 0 && nextOffset < counts.active,
        isLoadingSessions: false,
      });
    } catch (err: any) {
      set({ errorMessage: err.message || '加载更多会话失败', isLoadingSessions: false });
    }
  },

  fetchArchivedSessions: async () => {
    if (get().isArchivedLoaded) return;
    try {
      const archived = await listSessionsApi(50, 'archived');
      set((state) => ({
        sessions: [...state.sessions.filter((s) => s.status !== 'archived'), ...archived],
        isArchivedLoaded: true,
      }));
    } catch (err: any) {
      set({ errorMessage: err.message || '加载已归档会话失败' });
    }
  },

  fetchDeletedSessions: async () => {
    if (get().isDeletedLoaded) return;
    try {
      const deleted = await listSessionsApi(50, 'deleted');
      set((state) => ({
        sessions: [...state.sessions.filter((s) => s.status !== 'deleted'), ...deleted],
        isDeletedLoaded: true,
      }));
    } catch (err: any) {
      set({ errorMessage: err.message || '加载最近删除会话失败' });
    }
  },

  selectSession: async (sessionId: string) => {
    const requestSessionId = sessionId;
    const changed = get().activeSessionId !== sessionId;
    const current = get().sessions.find((s) => s.session_id === sessionId);

    // 本地草稿无需请求后端详情
    if (current?.isDraft || sessionId.startsWith('draft-')) {
      set({
        activeSessionId: sessionId,
        messages: [],
        artifacts: [],
        isLoadingMessages: false,
        ...(changed ? { isSubmitting: false } : {}),
        errorMessage: null,
      });
      return;
    }

    set({ activeSessionId: requestSessionId, isLoadingMessages: true, errorMessage: null,
      ...(changed ? { messages: [], artifacts: [], isSubmitting: false } : {}) });
    try {
      const [msgs, arts] = await Promise.all([
        getMessagesApi(sessionId),
        getArtifactsApi(sessionId),
      ]);
      if (get().activeSessionId === requestSessionId) {
        const inFlight = inFlightBySession.get(requestSessionId);
        set({
          messages: inFlight && !msgs.some((msg) => msg.command_id === inFlight.command_id) ? [...msgs, inFlight] : msgs,
          artifacts: arts,
          isLoadingMessages: false,
          isSubmitting: Boolean(inFlight),
        });
      }
    } catch (err: any) {
      if (get().activeSessionId === requestSessionId) {
        set({ errorMessage: '加载消息失败，请重试。', isLoadingMessages: false });
      }
    }
  },

  createNewSession: async (title: string = '新对话', topicId: string | null = null) => {
    set({ errorMessage: null });
    // WP-CORE-3: 产生本地草稿，不立即向后端 POST，首次发送消息才落盘
    const draftId = `draft-${crypto.randomUUID()}`;
    const draft: ChatSession = {
      session_id: draftId,
      topic_id: topicId,
      title: title || '新对话',
      title_source: 'default',
      status: 'active',
      created_at: Math.floor(Date.now() / 1000),
      updated_at: Math.floor(Date.now() / 1000),
      revision: 1,
      message_count: 0,
      turn_count: 0,
      first_message_excerpt: '',
      last_focus_summary: '',
      isDraft: true,
    };

    set((state) => ({
      draftSession: draft,
      sessions: [draft, ...state.sessions.filter((s) => !s.isDraft)],
      activeSessionId: draftId,
      messages: [],
      artifacts: [],
      isSubmitting: false,
      isLoadingMessages: false,
    }));

    return draftId;
  },

  createTopic: async (title: string) => {
    if (!title.trim()) return null;
    try {
      const topic = await createTopicApi(title.trim());
      set((state) => ({ topics: [topic, ...state.topics] }));
      return topic;
    } catch (err: any) {
      set({ errorMessage: err.message || '新建话题失败' });
      return null;
    }
  },

  renameTopic: async (topicId: string, title: string) => {
    const topic = get().topics.find((item) => item.topic_id === topicId);
    try {
      const updated = await renameTopicApi(topicId, title.trim(), topic?.revision);
      if (updated) set((state) => ({ topics: state.topics.map((item) => item.topic_id === topicId ? updated : item) }));
    } catch (err: any) {
      set({ errorMessage: err.message || '话题重命名失败' });
    }
  },

  renameSession: async (sessionId: string, newTitle: string) => {
    if (!newTitle.trim()) return;
    const current = get().sessions.find((s) => s.session_id === sessionId);
    if (current?.isDraft) {
      const trimmed = newTitle.trim();
      set((state) => ({
        sessions: state.sessions.map((s) => (s.session_id === sessionId ? { ...s, title: trimmed, title_source: 'manual' } : s)),
        draftSession: state.draftSession ? { ...state.draftSession, title: trimmed, title_source: 'manual' } : null,
      }));
      return;
    }
    try {
      const updated = await renameSessionApi(sessionId, newTitle.trim(), current?.revision);
      if (updated) {
        set((state) => ({ sessions: state.sessions.map((s) => (s.session_id === sessionId ? updated : s)) }));
      }
    } catch (err: any) {
      set({ errorMessage: err.message || '重命名失败' });
    }
  },

  moveSession: async (sessionId: string, topicId: string | null) => {
    const current = get().sessions.find((s) => s.session_id === sessionId);
    if (current?.isDraft) {
      // FIX-08: 仅修改本地草稿的 topic_id，零网络请求，不落盘空会话
      set((state) => ({
        sessions: state.sessions.map((s) => (s.session_id === sessionId ? { ...s, topic_id: topicId } : s)),
        draftSession: state.draftSession ? { ...state.draftSession, topic_id: topicId } : null,
      }));
      return;
    }
    try {
      const updated = await moveSessionApi(sessionId, topicId, current?.revision);
      set((state) => ({ sessions: state.sessions.map((s) => (s.session_id === sessionId ? updated : s)) }));
      await get().fetchSessions();
    } catch (err: any) {
      set({ errorMessage: err.message || '移动会话失败' });
    }
  },

  archiveSession: async (sessionId: string) => {
    const current = get().sessions.find((s) => s.session_id === sessionId);
    if (current?.isDraft) {
      // FIX-08: 仅移除本地未发送草稿，零网络请求，不创建服务端会话
      const remaining = get().sessions.filter((s) => s.session_id !== sessionId);
      const nextActive = remaining.find((s) => s.status === 'active')?.session_id || null;
      set({
        sessions: remaining,
        draftSession: null,
        activeSessionId: nextActive,
        messages: [],
        artifacts: [],
      });
      if (nextActive) await get().selectSession(nextActive);
      return;
    }
    try {
      await archiveSessionApi(sessionId, current?.revision);
      await get().fetchSessions();
      set({ isArchivedLoaded: false });
    } catch (err: any) {
      set({ errorMessage: err.message || '归档会话失败' });
    }
  },

  restoreSession: async (sessionId: string) => {
    const current = get().sessions.find((s) => s.session_id === sessionId);
    try {
      await restoreSessionApi(sessionId, current?.revision);
      await get().fetchSessions();
      set({ isArchivedLoaded: false });
    } catch (err: any) {
      set({ errorMessage: err.message || '恢复会话失败' });
    }
  },

  deleteSession: async (sessionId: string) => {
    const current = get().sessions.find((s) => s.session_id === sessionId);
    if (current?.isDraft) {
      // FIX-08: 仅移除本地未发送草稿，零网络请求，不创建服务端会话
      const remaining = get().sessions.filter((s) => s.session_id !== sessionId);
      const nextActive = remaining.find((s) => s.status === 'active')?.session_id || null;
      set({
        sessions: remaining,
        draftSession: null,
        activeSessionId: nextActive,
        messages: [],
        artifacts: [],
      });
      if (nextActive) await get().selectSession(nextActive);
      return;
    }
    try {
      await deleteSessionApi(sessionId, current?.revision);
      await get().fetchSessions();
      set({ isDeletedLoaded: false });
      const next = get().sessions.find((s) => s.status === 'active')?.session_id || null;
      if (get().activeSessionId === sessionId) {
        set({ activeSessionId: next, messages: [], artifacts: [] });
        if (next) await get().selectSession(next);
      }
    } catch (err: any) {
      set({ errorMessage: err.message || '移入最近删除失败' });
    }
  },

  undeleteSession: async (sessionId: string) => {
    const current = get().sessions.find((s) => s.session_id === sessionId);
    try {
      await undeleteSessionApi(sessionId, current?.revision);
      await get().fetchSessions();
      set({ isDeletedLoaded: false });
    } catch (err: any) {
      set({ errorMessage: err.message || '恢复已删除会话失败' });
    }
  },

  sendMessage: async (text: string, mentions: ChatMentionRef[] = []) => {
    const trimmed = text.trim();
    if (!trimmed || get().isSubmitting || get().isLoadingMessages) return false;

    const failed = get().messages.find(m => m.session_id === get().activeSessionId && m.content === trimmed && m.errorState?.retryable);
    if (failed?.command_id && (mentions.length === 0 || JSON.stringify(mentions) === JSON.stringify(failed.mentions))) {
      return get().retryFailedMessage(failed.command_id);
    }
    const origin = get().activeSessionId;
    const draft = get().sessions.find((session) => session.session_id === origin && session.isDraft);
    let sid = origin;
    const commandId = `cmd-${crypto.randomUUID()}`;
    let pending: ChatMessage = {
      message_id: `pending-${commandId}`, session_id: sid ?? '', command_id: commandId,
      role: 'operator', content: trimmed, mentions: mentions.map((ref) => ({ ...ref })),
      sequence_no: (get().messages.slice(-1)[0]?.sequence_no ?? 0) + 1,
      created_at: Math.floor(Date.now() / 1000), isPending: true,
    };
    set((state) => ({ messages: [...state.messages, pending], isSubmitting: true, errorMessage: null }));
    if (!sid || sid.startsWith('draft-')) {
      try {
        const created = await createSessionApi(draft?.title || '新对话', draft?.topic_id ?? null);
        sid = created.session_id;
        pending = { ...pending, session_id: sid };
        set((state) => ({
          sessions: [created, ...state.sessions.filter((item) => item.session_id !== origin && item.session_id !== sid)],
          ...(state.draftSession?.session_id === origin ? { draftSession: null } : {}),
          ...(state.activeSessionId === origin ? { activeSessionId: sid, messages: [pending] } : {}),
        }));
      } catch {
        if (get().activeSessionId === origin) set((state) => ({
          messages: state.messages.filter((item) => item !== pending), isSubmitting: false,
          errorMessage: '对话创建未完成，输入已保留，请直接重试。',
        }));
        return false;
      }
    }
    return deliverMessage(pending, sid, set, get);
  },

  retryFailedMessage: async (commandId: string) => {
    const { activeSessionId, isSubmitting, messages } = get();
    const failed = messages.find((item) => item.command_id === commandId && item.errorState?.retryable);
    if (!activeSessionId || isSubmitting || failed?.session_id !== activeSessionId) return false;
    set({ isSubmitting: true, messages: messages.map((item) => item === failed ? { ...item, isPending: true, errorState: undefined } : item) });
    return deliverMessage(failed, activeSessionId, set, get);
  },

  editFailedMessage: (commandId: string) => {
    const failed = get().messages.find((m) => m.command_id === commandId && m.errorState);
    if (!failed) return '';
    set((state) => ({ messages: state.messages.filter((m) => m.command_id !== commandId) }));
    return failed.content;
  },
}));
