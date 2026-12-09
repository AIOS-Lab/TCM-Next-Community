// 自由对话前端 API 客户端 (/api/v1/chatcore/*)

import type { ChatArtifact, ChatCommandResponse, ChatMessage, ChatSession, ChatTopic } from './types';

import { getBase } from '../lib/client';

async function requestJson<T>(url: string, init?: RequestInit, timeoutMs = 30_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const detail = data.detail || data.message;
      const message = typeof detail === 'object' ? detail?.message : detail;
      const readable = typeof message === 'string' && /[\u4e00-\u9fff]/.test(message)
        && !/[a-z]+_[a-z_]+|HTTP\s*\d+/i.test(message)
        ? message : '请求未完成，请稍后重试';
      const failure = new Error(readable) as Error & { detail?: unknown };
      if (detail && typeof detail === 'object') failure.detail = { ...detail, message: readable };
      throw failure;
    }
    return await res.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`请求超时：服务在 ${timeoutMs / 1000} 秒内未响应，请重试`);
    if (error instanceof TypeError) throw new Error('暂时无法连接服务，请检查连接后重试');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface ChatBootstrapResponse {
  sessions: ChatSession[];
  topics: ChatTopic[];
  counts: {
    active: number;
    archived: number;
    deleted: number;
  };
}

export async function getBootstrapApi(
  limit = 50,
  sessionStatus: 'active' | 'archived' | 'deleted' | 'all' = 'active',
  offset = 0
): Promise<ChatBootstrapResponse> {
  const query = new URLSearchParams({
    session_status: sessionStatus,
    limit: String(limit),
    offset: String(offset),
  });
  return requestJson<ChatBootstrapResponse>(`${await getBase()}/chatcore/bootstrap?${query.toString()}`);
}

export async function createTopicApi(title: string): Promise<ChatTopic> {
  const data = await requestJson<{ result: string; topic: ChatTopic }>(`${await getBase()}/chatcore/topics`, {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  return data.topic;
}

export async function listTopicsApi(): Promise<ChatTopic[]> {
  const data = await requestJson<{ topics: ChatTopic[] }>(`${await getBase()}/chatcore/topics`);
  return data.topics || [];
}

export async function renameTopicApi(topicId: string, title: string, expectedRevision?: number): Promise<ChatTopic | null> {
  const data = await requestJson<{ result: string; topic: ChatTopic | null }>(`${await getBase()}/chatcore/topics/${encodeURIComponent(topicId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title, expected_revision: expectedRevision }),
  });
  return data.topic;
}

export async function createSessionApi(title: string = '新对话', topicId?: string | null): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions`, {
    method: 'POST',
    body: JSON.stringify({ title, topic_id: topicId ?? null }),
  });
  return data.session;
}

export async function listSessionsApi(limit?: number, sessionStatus: 'active' | 'archived' | 'deleted' | 'all' = 'active'): Promise<ChatSession[]> {
  const query = new URLSearchParams({ session_status: sessionStatus });
  if (limit !== undefined) query.set('limit', String(limit));
  const data = await requestJson<{ sessions: ChatSession[] }>(`${await getBase()}/chatcore/sessions?${query.toString()}`);
  return data.sessions || [];
}

export async function renameSessionApi(sessionId: string, title: string, expectedRevision?: number): Promise<ChatSession | null> {
  const data = await requestJson<{ result: string; session: ChatSession | null }>(
    `${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ title, expected_revision: expectedRevision }),
    }
  );
  return data.session;
}

export async function moveSessionApi(sessionId: string, topicId: string | null, expectedRevision?: number): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/topic`, {
    method: 'PATCH',
    body: JSON.stringify({ topic_id: topicId, expected_revision: expectedRevision }),
  });
  return data.session;
}

export async function archiveSessionApi(sessionId: string, expectedRevision?: number): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/archive`, {
    method: 'POST',
    body: JSON.stringify({ expected_revision: expectedRevision }),
  });
  return data.session;
}

export async function restoreSessionApi(sessionId: string, expectedRevision?: number): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/restore`, {
    method: 'POST',
    body: JSON.stringify({ expected_revision: expectedRevision }),
  });
  return data.session;
}

export async function deleteSessionApi(sessionId: string, expectedRevision?: number): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    headers: { 'X-Delete-Confirmation': 'DELETE-SESSION' },
    body: JSON.stringify({ expected_revision: expectedRevision }),
  });
  return data.session;
}

export async function undeleteSessionApi(sessionId: string, expectedRevision?: number): Promise<ChatSession> {
  const data = await requestJson<{ result: string; session: ChatSession }>(`${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/undelete`, {
    method: 'POST',
    body: JSON.stringify({ expected_revision: expectedRevision }),
  });
  return data.session;
}

export async function getMessagesApi(sessionId: string): Promise<ChatMessage[]> {
  const data = await requestJson<{ messages: ChatMessage[] }>(
    `${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/messages`
  );
  return data.messages || [];
}

export async function getArtifactsApi(sessionId: string): Promise<ChatArtifact[]> {
  const data = await requestJson<{ artifacts: ChatArtifact[] }>(
    `${await getBase()}/chatcore/sessions/${encodeURIComponent(sessionId)}/artifacts`
  );
  return data.artifacts || [];
}

export async function suggestMentionsApi(q = '', kind = 'all', limit = 10): Promise<{ query: string; items: Array<{ kind: string; target_id: string; label: string; subtitle?: string }> }> {
  return requestJson(`${await getBase()}/chatcore/mentions/suggest?q=${encodeURIComponent(q)}&kind=${encodeURIComponent(kind)}&limit=${limit}`);
}

export async function sendCommandApi(params: {
  command_id: string;
  session_id: string;
  message: string;
  mentions?: Array<{ kind: string; target_id: string; label: string; subtitle?: string }>;
}): Promise<ChatCommandResponse> {
  return requestJson<ChatCommandResponse>(`${await getBase()}/chatcore/command`, {
    method: 'POST',
    body: JSON.stringify(params),
  }, 90_000);
}
