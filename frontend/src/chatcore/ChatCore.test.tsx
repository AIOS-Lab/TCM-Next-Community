import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import ChatCore from './ChatCore';
import { useChatCoreStore } from './store';
import { useWorkbenchStore } from '../store/useWorkbenchStore';
import { CHATCORE_RAIL_KEY, getChatCoreLayoutConfig } from './layout';

vi.mock('../api/queries', () => ({
  useClinicalRuntime: vi.fn(() => ({ data: null })),
  toLayoutConfig: vi.fn((raw) => raw),
}));

vi.mock('./api', () => ({
  getBootstrapApi: vi.fn(async (_limit = 50, _status = 'active', offset = 0) => ({
    sessions: offset > 0 ? [
      {
        session_id: 'sess-test-older-1',
        topic_id: null,
        title: '更早的历史会话',
        title_source: 'manual',
        status: 'active',
        created_at: 1788000000,
        updated_at: 1788000000,
        revision: 1,
        message_count: 3,
        turn_count: 2,
      },
    ] : [
      {
        session_id: 'sess-test-1',
        topic_id: null,
        title: '伤寒太阳病研讨',
        title_source: 'auto',
        status: 'active',
        created_at: 1790000000,
        updated_at: 1790000000,
        revision: 1,
        message_count: 2,
        turn_count: 1,
      },
      {
        session_id: 'sess-test-zero-1',
        topic_id: null,
        title: '历史零摘要会话',
        title_source: 'manual',
        status: 'active',
        created_at: 1789000000,
        updated_at: 1789000000,
        revision: 1,
        message_count: 0,
        turn_count: 0,
      },
    ],
    topics: [],
    counts: {
      active: 3,
      archived: 2,
      deleted: 1,
    },
  })),
  listSessionsApi: vi.fn(async (_limit?: number, sessionStatus?: string) => {
    if (sessionStatus === 'archived') {
      return [
        {
          session_id: 'sess-archived-1',
          topic_id: null,
          title: '已归档经典辨析',
          title_source: 'manual',
          status: 'archived',
          created_at: 1780000000,
          updated_at: 1780000000,
          revision: 2,
          message_count: 4,
        },
      ];
    }
    if (sessionStatus === 'deleted') {
      return [
        {
          session_id: 'sess-deleted-1',
          topic_id: null,
          title: '误删会话记录',
          title_source: 'default',
          status: 'deleted',
          created_at: 1780000000,
          updated_at: 1780000000,
          revision: 3,
          message_count: 1,
        },
      ];
    }
    return [
      {
        session_id: 'sess-test-1',
        topic_id: null,
        title: '伤寒太阳病研讨',
        title_source: 'auto',
        status: 'active',
        created_at: 1790000000,
        updated_at: 1790000000,
        revision: 1,
        message_count: 2,
        turn_count: 1,
      },
      {
        session_id: 'sess-test-zero-1',
        topic_id: null,
        title: '历史零摘要会话',
        title_source: 'manual',
        status: 'active',
        created_at: 1789000000,
        updated_at: 1789000000,
        revision: 1,
        message_count: 0,
        turn_count: 0,
      },
    ];
  }),
  listTopicsApi: vi.fn(async () => []),
  createTopicApi: vi.fn(),
  renameTopicApi: vi.fn(),
  moveSessionApi: vi.fn(),
  archiveSessionApi: vi.fn(),
  restoreSessionApi: vi.fn(),
  deleteSessionApi: vi.fn(),
  getMessagesApi: vi.fn(async (sessionId: string) => [
    {
      message_id: 'msg-1',
      session_id: sessionId,
      role: 'operator',
      content: '麻黄汤与桂枝汤如何鉴别？',
      sequence_no: 1,
      created_at: 1790000000,
    },
    {
      message_id: 'msg-2',
      session_id: sessionId,
      role: 'assistant',
      content: '麻黄汤用于太阳伤寒表实无汗，桂枝汤用于太阳中风表虚有汗。',
      sequence_no: 2,
      evidence_refs: ['ev-0001'],
      created_at: 1790000005,
    },
  ]),
  getArtifactsApi: vi.fn(async () => [
    {
      artifact_type: 'classic_reference',
      artifact_id: 'art-1',
      evidence_ref: 'ev-0001',
      title: '伤寒论',
      locator: {
        source_file: '457-伤寒论.txt',
        section: '辨太阳病脉证并治',
        start_offset: 100,
        end_offset: 220,
      },
      source_ref: 'catalog://classic/457-伤寒论.txt#offset=100:220',
      content: '太阳病，头痛发热，身疼腰痛，骨节疼痛，恶风，无汗而喘者，麻黄汤主之。',
      content_hash: 'a'.repeat(64),
      verification: 'verified',
    },
  ]),
  createSessionApi: vi.fn(async (title = '新对话', topicId = null) => ({
    session_id: 'sess-created-1',
    title,
    topic_id: topicId,
    status: 'active',
    revision: 1,
    created_at: 1790000000,
    updated_at: 1790000000,
  })),
  renameSessionApi: vi.fn(),
  sendCommandApi: vi.fn(async () => ({
    result: 'accepted',
    command_id: 'cmd-1',
    session_id: 'sess-test-1',
    operator_message: {
      message_id: 'msg-op-1',
      session_id: 'sess-test-1',
      role: 'operator',
      content: '测试提问',
      sequence_no: 3,
      created_at: 1790000010,
    },
    assistant_message: {
      message_id: 'msg-as-1',
      session_id: 'sess-test-1',
      role: 'assistant',
      content: '测试回答',
      sequence_no: 4,
      created_at: 1790000011,
    },
    retrieval_status: 'ok',
  })),
}));

describe('ChatCore 前端三栏与循证卡片测试', () => {
  beforeEach(() => {
    localStorage.clear();
    useChatCoreStore.setState({
      topics: [],
      sessions: [],
      activeSessionId: null,
      messages: [],
      artifacts: [],
      counts: { active: 0, archived: 0, deleted: 0 },
      draftSession: null,
      isLoadingSessions: false,
      isLoadingMessages: false,
      isSubmitting: false,
      isArchivedLoaded: false,
      isDeletedLoaded: false,
      errorMessage: null,
    });
  });

  it('正确渲染左中右三栏并加载会话消息与右栏典籍原文卡（非中栏复读）', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    render(<ChatCore />);

    expect(screen.getByTestId('chatcore-topbar')).toBeTruthy();
    expect(screen.getByTestId('chatcore-rail-left')).toBeTruthy();
    expect(screen.getByTestId('chatcore-rail-splitter')).toBeTruthy();
    expect(screen.getByTestId('chatcore-center-main')).toBeTruthy();
    expect(screen.getByTestId('chatcore-right-side')).toBeTruthy();
    expect(screen.getByTestId('chatcore-splitter')).toBeTruthy();
    expect(screen.getByTestId('chatcore-font-scale')).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText('伤寒太阳病研讨')).toBeTruthy();
    });

    await waitFor(() => {
      expect(screen.getByText('麻黄汤与桂枝汤如何鉴别？')).toBeTruthy();
      const markdownEl = screen.getByTestId('chatcore-markdown');
      expect(markdownEl.textContent).toContain('麻黄汤用于太阳伤寒表实无汗');
      const formulaBadges = markdownEl.querySelectorAll('.tcm-entity-formula');
      expect(formulaBadges.length).toBeGreaterThanOrEqual(2);
      expect(Array.from(formulaBadges).map((el) => el.textContent)).toContain('麻黄汤');
      expect(Array.from(formulaBadges).map((el) => el.textContent)).toContain('桂枝汤');
    });

    const classicCard = await screen.findByTestId('artifact-card-classic');
    expect(classicCard.textContent).toContain('《伤寒论》原文条文');
    expect(classicCard.textContent).toContain('无汗而喘者，麻黄汤主之');
  });

  it('持久化历史会话即使 message_count 为 0 亦完全可见且可选中 (FIX-01)', async () => {
    render(<ChatCore />);
    await waitFor(() => {
      // 历史会话 message_count=0 绝不被前端隐藏
      expect(screen.getByText('历史零摘要会话')).toBeTruthy();
    });

    // 点击该会话可以正常选中
    fireEvent.click(screen.getByText('历史零摘要会话'));
    expect(useChatCoreStore.getState().activeSessionId).toBe('sess-test-zero-1');
  });

  it('历史会话首屏之外仍可通过继续加载恢复可达 (FIX-01 分页)', async () => {
    render(<ChatCore />);
    await waitFor(() => expect(screen.getByTestId('load-more-sessions')).toBeTruthy());
    expect(screen.queryByText('更早的历史会话')).toBeNull();

    fireEvent.click(screen.getByTestId('load-more-sessions'));
    await waitFor(() => expect(screen.getByText('更早的历史会话')).toBeTruthy());
    expect(screen.queryByTestId('load-more-sessions')).toBeNull();
  });

  it('左栏与右栏共享通用 SplitterHandle，支持暂存、Enter提交、Escape取消与双击复位 (FIX-03 / FIX-04)', () => {
    render(<ChatCore />);
    const railSplitter = screen.getByTestId('chatcore-rail-splitter');
    expect(railSplitter).toBeTruthy();
    expect(railSplitter.getAttribute('role')).toBe('separator');
    expect(railSplitter.getAttribute('aria-label')).toBe('调整左侧栏宽度');

    const cfg = getChatCoreLayoutConfig();
    expect(Number(railSplitter.getAttribute('aria-valuemin'))).toBe(cfg.railMinPx);
    expect(Number(railSplitter.getAttribute('aria-valuemax'))).toBe(cfg.railMaxPx);

    // 1. 键盘 ArrowRight 步进微调：仅更新内存草稿，不写盘！(FIX-04)
    fireEvent.keyDown(railSplitter, { key: 'ArrowRight' });
    expect(localStorage.getItem(CHATCORE_RAIL_KEY)).toBeNull();
    expect(Number(railSplitter.getAttribute('aria-valuenow'))).toBe(cfg.railDefaultPx + cfg.keyboardStepPx);

    // 2. Escape 取消微调：恢复已提交基线，不写盘！
    fireEvent.keyDown(railSplitter, { key: 'Escape' });
    expect(localStorage.getItem(CHATCORE_RAIL_KEY)).toBeNull();
    expect(Number(railSplitter.getAttribute('aria-valuenow'))).toBe(cfg.railDefaultPx);

    // 3. ArrowRight 调宽后按 Enter 提交：此时才持久化写盘！
    fireEvent.keyDown(railSplitter, { key: 'ArrowRight' });
    fireEvent.keyDown(railSplitter, { key: 'Enter' });
    const stored = JSON.parse(localStorage.getItem(CHATCORE_RAIL_KEY) || '{}');
    expect(stored.rail_px).toBe(cfg.railDefaultPx + cfg.keyboardStepPx);

    // 4. 双击复位默认值并立即持久化
    fireEvent.doubleClick(railSplitter);
    const resetStored = JSON.parse(localStorage.getItem(CHATCORE_RAIL_KEY) || '{}');
    expect(resetStored.rail_px).toBe(cfg.railDefaultPx);
  });

  it('新建对话创建本地草稿，移动/归档/删除不产生 POST /sessions (FIX-08)', async () => {
    const { createSessionApi } = await import('./api');
    render(<ChatCore />);

    await waitFor(() => {
      expect(screen.getByText('伤寒太阳病研讨')).toBeTruthy();
    });

    const newBtn = screen.getByRole('button', { name: /新建对话/i });
    fireEvent.click(newBtn);

    // 新建草稿不调用后端 POST /sessions
    expect(createSessionApi).not.toHaveBeenCalled();

    const state = useChatCoreStore.getState();
    const draftId = state.activeSessionId!;
    expect(draftId.startsWith('draft-')).toBe(true);

    // 移动草稿只在本地更新 topic_id，零网络请求
    await useChatCoreStore.getState().moveSession(draftId, 'some-topic-id');
    expect(createSessionApi).not.toHaveBeenCalled();
    expect(useChatCoreStore.getState().draftSession?.topic_id).toBe('some-topic-id');

    // 归档草稿只在本地移除，零网络请求
    await useChatCoreStore.getState().archiveSession(draftId);
    expect(createSessionApi).not.toHaveBeenCalled();
    expect(useChatCoreStore.getState().draftSession).toBeNull();
  });

  it('草稿重命名在首次发送时保留手工标题 (FIX-09)', async () => {
    const { createSessionApi } = await import('./api');
    vi.clearAllMocks();

    render(<ChatCore />);
    const newBtn = screen.getByRole('button', { name: /新建对话/i });
    fireEvent.click(newBtn);

    const draftId = useChatCoreStore.getState().activeSessionId!;
    // 用户重命名本地草稿
    await useChatCoreStore.getState().renameSession(draftId, '手工命名的太阳病探讨');
    expect(useChatCoreStore.getState().draftSession?.title).toBe('手工命名的太阳病探讨');

    // 发送消息，首次落盘必须带上用户手工设置的标题
    await useChatCoreStore.getState().sendMessage('请问麻黄汤主治什么？');
    expect(createSessionApi).toHaveBeenCalledWith('手工命名的太阳病探讨', null);
  });

  it('加载归档/删除后发送消息，已归档与删除列表不被冲空 (FIX-10)', async () => {
    const { listSessionsApi } = await import('./api');
    render(<ChatCore />);

    await waitFor(() => {
      expect(screen.getByText('伤寒太阳病研讨')).toBeTruthy();
    });

    // 展开已归档，按需加载
    const archivedToggle = screen.getByTestId('archived-sessions-toggle');
    fireEvent.click(archivedToggle);
    await waitFor(() => {
      expect(listSessionsApi).toHaveBeenCalledWith(50, 'archived');
      expect(screen.getByText('已归档经典辨析')).toBeTruthy();
    });

    // 在活动会话中发送新消息
    await useChatCoreStore.getState().sendMessage('追问一条消息');

    // 验证已归档会话仍留在 state.sessions 中，未被 Bootstrap active 列表冲洗为空！
    expect(useChatCoreStore.getState().sessions.some((s) => s.title === '已归档经典辨析')).toBe(true);
  });

  it('极窄视口下顶栏提供会话与话题抽屉入口，支持打开与关闭 (FIX-05)', () => {
    Object.defineProperty(window, 'innerWidth', { value: 600, configurable: true });
    render(<ChatCore />);

    // 极窄视口下左栏折叠，顶栏出现“会话与话题”恢复入口
    const drawerTrigger = screen.getByTestId('chatcore-rail-drawer-trigger');
    expect(drawerTrigger).toBeTruthy();

    // 点击打开抽屉
    fireEvent.click(drawerTrigger);
    expect(screen.getByTestId('chatcore-rail-drawer-backdrop')).toBeTruthy();

    // 点击背景遮罩关闭抽屉
    fireEvent.click(screen.getByTestId('chatcore-rail-drawer-backdrop'));
    expect(screen.queryByTestId('chatcore-rail-drawer-backdrop')).toBeNull();
  });

  it('支持深色与浅色（墨阶/宣纸阶）双主题切换并持久化至 localStorage', () => {
    render(<ChatCore />);
    const themeBtn = screen.getByTestId('chatcore-theme-toggle-btn');
    expect(themeBtn).toBeTruthy();

    fireEvent.click(themeBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('tcm-next.theme')).toBe('light');

    fireEvent.click(themeBtn);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('tcm-next.theme')).toBe('dark');
  });

  it('自由对话顶栏包含设置按钮，点击后将 isSettingsOpen 设为 true', () => {
    useWorkbenchStore.setState({ isSettingsOpen: false });
    render(<ChatCore />);
    const settingsBtn = screen.getByTestId('chatcore-settings-btn');
    expect(settingsBtn).toBeTruthy();
    fireEvent.click(settingsBtn);
    expect(useWorkbenchStore.getState().isSettingsOpen).toBe(true);
  });
});
