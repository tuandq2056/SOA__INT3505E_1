import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, apiBaseUrl, errorMessage, isAbortError } from '../lib/api';
import type { Conversation, Message, ReadState, UnreadSummary } from '../lib/api';
import { ChatConnection } from './realtime';
import type { ConnectionState, PendingMessage } from './realtime';
import { mergeConversationMessages } from './messageState';

export interface ConversationData {
  messages: Message[];
  initialized: boolean;
  historyLoading: boolean;
  historyError: string;
  hasMore: boolean;
  paging: boolean;
  readState: ReadState | null;
  readSnapshotSeq: number;
  readLoading: boolean;
  readError: string;
  markingRead: boolean;
  summary: UnreadSummary | null;
  summaryLoading: boolean;
  summaryError: string;
}

const initialData: ConversationData = {
  messages: [], initialized: false, historyLoading: true, historyError: '', hasMore: false, paging: false,
  readState: null, readSnapshotSeq: 0, readLoading: true, readError: '', markingRead: false,
  summary: null, summaryLoading: false, summaryError: '',
};

const initialConnection: ConnectionState = { status: 'connecting', conversationId: null, latestSeq: 0 };
type RequestKind = 'history' | 'older' | 'read' | 'mark' | 'summary';

function socketUrl(): string {
  const configured = import.meta.env.VITE_WS_URL?.trim();
  const url = configured ? new URL(configured) : new URL('/ws/v1/chat', apiBaseUrl || window.location.origin);
  if (!configured) url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (!['ws:', 'wss:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
    throw new Error('Địa chỉ WebSocket cần dùng ws:// hoặc wss://, không chứa token hay tham số truy vấn.');
  }
  return url.toString();
}

export interface ChatRuntime {
  conversations: Record<string, ConversationData>;
  connection: ConnectionState;
  pending: PendingMessage[];
  ensureConversations: (ids: string[]) => void;
  activate: (id: string) => void;
  deactivate: (id: string) => void;
  reload: (id: string) => void;
  loadOlder: (id: string) => void;
  sendText: (id: string, text: string) => boolean;
  retryMessage: (id: string) => void;
  reconnect: () => void;
  markRead: (id: string) => void;
  summarizeUnread: (id: string) => void;
}

const ChatContext = createContext<ChatRuntime | null>(null);

export function ChatRuntimeProvider({ children }: { children: ReactNode }) {
  const { user, accessToken, logout } = useAuth();
  const [conversations, setConversations] = useState<Record<string, ConversationData>>({});
  const dataRef = useRef(conversations);
  const [connection, setConnection] = useState<ConnectionState>(initialConnection);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [protocolError, setProtocolError] = useState('');
  const engine = useRef<ChatConnection | null>(null);
  const activeId = useRef<string | null>(null);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const generation = useRef(0);
  const requests = useRef(new Map<string, AbortController>());

  const update = useCallback((id: string, transform: (previous: ConversationData) => ConversationData) => {
    const previous = dataRef.current[id] ?? initialData;
    dataRef.current = { ...dataRef.current, [id]: transform(previous) };
    setConversations(dataRef.current);
  }, []);

  const startRequest = useCallback((kind: RequestKind, id: string) => {
    const key = `${kind}:${id}`;
    requests.current.get(key)?.abort();
    const controller = new AbortController();
    requests.current.set(key, controller);
    return { controller, key, version: generation.current };
  }, []);

  const updateReadState = useCallback((id: string, result: ReadState) => {
    update(id, previous => {
      // A delayed response must not move this tab's confirmed read marker backwards.
      if (previous.readState && result.last_read_seq < previous.readState.last_read_seq) {
        return { ...previous, readLoading: false, readError: '' };
      }
      const extra = previous.messages.filter(message => message.content.type === 'text' && message.seq > result.latest_seq && message.seq > result.last_read_seq && message.sender.id !== user?.id).length;
      return {
        ...previous, readLoading: false, readError: '', readSnapshotSeq: result.latest_seq,
        readState: {
          ...result,
          latest_seq: Math.max(result.latest_seq, ...previous.messages.map(message => message.seq), 0),
          unread_text_count: result.unread_text_count + extra,
        },
      };
    });
  }, [update, user?.id]);

  const loadReadState = useCallback(async (id: string) => {
    if (!accessToken) return;
    const { controller, key, version } = startRequest('read', id);
    update(id, previous => ({ ...previous, readLoading: true, readError: '' }));
    try {
      const result = await api.getReadState(accessToken, id, controller.signal);
      if (!controller.signal.aborted && generation.current === version) updateReadState(id, result);
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, readLoading: false, readError: errorMessage(cause) }));
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, updateReadState]);

  const loadHistory = useCallback(async (id: string) => {
    if (!accessToken) return;
    const { controller, key, version } = startRequest('history', id);
    requests.current.get(`older:${id}`)?.abort();
    update(id, previous => ({ ...previous, historyLoading: true, historyError: '', paging: false }));
    try {
      const page = await api.listMessages(accessToken, id, { limit: 30, signal: controller.signal });
      if (controller.signal.aborted || generation.current !== version) return;
      update(id, previous => ({ ...previous, ...mergeConversationMessages(previous, page.items, user?.id ?? ''), initialized: true, historyLoading: false, hasMore: page.has_more }));
      const maxSeq = Math.max(0, ...dataRef.current[id].messages.map(message => message.seq));
      engine.current?.subscribe(id, maxSeq, { active: activeId.current === id });
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, historyLoading: false, historyError: errorMessage(cause) }));
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  useEffect(() => {
    if (!user || !accessToken) return;
    const version = generation.current;
    let current: ChatConnection | undefined;
    try {
      current = new ChatConnection({
        accessToken, userId: user.id, url: socketUrl(),
        fetchMessages: (id, options) => api.listMessages(accessToken, id, options),
        onMessages: batch => {
          if (generation.current !== version || batch.length === 0) return;
          const byConversation = new Map<string, Message[]>();
          for (const message of batch) {
            const list = byConversation.get(message.conversation_id) ?? [];
            list.push(message);
            byConversation.set(message.conversation_id, list);
          }
          for (const [conversationId, messages] of byConversation) {
            update(conversationId, previous => ({ ...previous, ...mergeConversationMessages(previous, messages, user.id) }));
          }
        },
        onState: next => { if (generation.current === version) setConnection(next); },
        onPending: next => { if (generation.current === version) setPending(next); },
        onError: error => { if (generation.current === version) setProtocolError(error.message); },
        onUnauthorized: logout,
      });
      engine.current = current;
      current.connect();
      if (activeId.current) current.setActiveConversation(activeId.current);
      for (const [id, record] of Object.entries(dataRef.current)) {
        if (record.initialized) {
          current.subscribe(id, Math.max(0, ...record.messages.map(message => message.seq)), { active: id === activeId.current });
        }
      }
      if (activeId.current) current.setActiveConversation(activeId.current);
    } catch (cause) {
      setConnection({ status: 'error', conversationId: activeId.current, latestSeq: 0, error: cause instanceof Error ? cause.message : 'Không thể mở kết nối trò chuyện.' });
    }
    return () => {
      generation.current += 1;
      current?.close();
      engine.current = null;
      for (const controller of requests.current.values()) controller.abort();
      requests.current.clear();
    };
  }, [accessToken, user, logout, update]);

  const ensureConversations = useCallback((ids: string[]) => {
    for (const id of ids) {
      if (!id) continue;
      const record = dataRef.current[id];
      if (!record?.initialized && !requests.current.has(`history:${id}`)) void loadHistory(id);
      if (!record?.readState && !requests.current.has(`read:${id}`)) void loadReadState(id);
    }
  }, [loadHistory, loadReadState]);

  const activate = useCallback((id: string) => {
    if (activeId.current !== id) setProtocolError('');
    activeId.current = id;
    setActiveConversationId(id);
    engine.current?.setActiveConversation(id);
    const record = dataRef.current[id];
    if (!record?.initialized) {
      if (!requests.current.has(`history:${id}`)) void loadHistory(id);
    } else {
      engine.current?.subscribe(id, Math.max(0, ...record.messages.map(message => message.seq)), { active: true });
    }
    if (!record?.readState && !requests.current.has(`read:${id}`)) void loadReadState(id);
  }, [loadHistory, loadReadState]);

  const deactivate = useCallback((id: string) => {
    if (activeId.current !== id) return;
    activeId.current = null;
    setActiveConversationId(null);
    engine.current?.setActiveConversation(null);
  }, []);

  const reload = useCallback((id: string) => {
    setProtocolError('');
    void loadHistory(id);
    void loadReadState(id);
  }, [loadHistory, loadReadState]);

  const loadOlder = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    if (!accessToken || !record?.messages.length || record.paging || record.historyLoading || !record.hasMore) return;
    const before = Math.min(...record.messages.map(message => message.seq));
    const { controller, key, version } = startRequest('older', id);
    update(id, previous => ({ ...previous, paging: true, historyError: '' }));
    try {
      const page = await api.listMessages(accessToken, id, { before_seq: before, limit: 30, signal: controller.signal });
      if (controller.signal.aborted || generation.current !== version) return;
      const older = page.items.filter(message => message.seq < before);
      update(id, previous => ({ ...previous, ...mergeConversationMessages(previous, older, user?.id ?? ''), hasMore: page.has_more && older.length > 0 }));
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, historyError: errorMessage(cause) }));
    } finally {
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, paging: false }));
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const sendText = useCallback((id: string, text: string) => {
    if (!text.trim() || [...text].length > 4000 || !engine.current || !dataRef.current[id]?.initialized || connection.status !== 'connected' || connection.conversationId !== id) return false;
    try {
      engine.current.send(id, text);
      setProtocolError('');
      return true;
    } catch (cause) {
      setProtocolError(cause instanceof Error ? cause.message : 'Chưa gửi được tin nhắn.');
      return false;
    }
  }, [connection.status, connection.conversationId]);

  const retryMessage = useCallback((id: string) => { setProtocolError(''); engine.current?.retry(id); }, []);
  const reconnect = useCallback(() => { setProtocolError(''); engine.current?.reconnect(); }, []);

  const markRead = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    if (!accessToken || !record?.readState || record.markingRead || record.readLoading || !record.messages.length || record.readState.unread_text_count === 0) return;
    const through = Math.min(Math.max(...record.messages.map(message => message.seq)), record.readState.latest_seq);
    if (through <= record.readState.last_read_seq) return;
    const { controller, key, version } = startRequest('mark', id);
    requests.current.get(`read:${id}`)?.abort();
    requests.current.get(`summary:${id}`)?.abort();
    update(id, previous => ({ ...previous, markingRead: true, readLoading: false, readError: '', summaryLoading: false, summaryError: '' }));
    try {
      const result = await api.putReadState(accessToken, id, through, controller.signal);
      if (!controller.signal.aborted && generation.current === version) updateReadState(id, result);
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, readError: errorMessage(cause) }));
    } finally {
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, markingRead: false }));
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, updateReadState]);

  const summarizeUnread = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    if (!accessToken || !record?.readState?.unread_text_count || record.summaryLoading || record.markingRead || record.readLoading) return;
    const { controller, key, version } = startRequest('summary', id);
    update(id, previous => ({ ...previous, summary: null, summaryLoading: true, summaryError: '' }));
    try {
      const summary = await api.createUnreadSummary(accessToken, id, controller.signal);
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, summary }));
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, summaryError: errorMessage(cause) }));
    } finally {
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, summaryLoading: false }));
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update]);

  const activeRecord = activeConversationId ? conversations[activeConversationId] : undefined;
  useEffect(() => {
    const id = activeConversationId;
    if (!id || !activeRecord) return;
    if (
      !activeRecord.initialized ||
      activeRecord.historyLoading ||
      !activeRecord.readState ||
      activeRecord.readState.unread_text_count <= 0 ||
      activeRecord.markingRead ||
      activeRecord.readLoading ||
      activeRecord.readError ||
      activeRecord.summaryLoading ||
      activeRecord.summary ||
      activeRecord.summaryError ||
      activeRecord.messages.length === 0
    ) {
      return;
    }
    const through = Math.min(Math.max(...activeRecord.messages.map(message => message.seq)), activeRecord.readState.latest_seq);
    if (through <= activeRecord.readState.last_read_seq) return;

    const timer = window.setTimeout(() => {
      if (activeId.current === id) void markRead(id);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [activeConversationId, activeRecord, markRead]);

  const value = useMemo<ChatRuntime>(() => ({
    conversations, connection: { ...connection, error: protocolError || connection.error }, pending,
    ensureConversations, activate, deactivate, reload, loadOlder, sendText, retryMessage, reconnect, markRead, summarizeUnread,
  }), [conversations, connection, protocolError, pending, ensureConversations, activate, deactivate, reload, loadOlder, sendText, retryMessage, reconnect, markRead, summarizeUnread]);

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChatRuntime(): ChatRuntime {
  const runtime = useContext(ChatContext);
  if (!runtime) throw new Error('useChatRuntime requires ChatRuntimeProvider');
  return runtime;
}

export function useConversationChat(conversation: Conversation) {
  const { user } = useAuth();
  const runtime = useContext(ChatContext);
  if (!runtime) throw new Error('useConversationChat requires ChatRuntimeProvider');
  const { activate, deactivate } = runtime;
  const id = conversation.id;
  useEffect(() => {
    activate(id);
    return () => deactivate(id);
  }, [id, activate, deactivate]);
  const data = runtime.conversations[id] ?? initialData;
  return {
    ...data, connection: runtime.connection,
    pending: runtime.pending.filter(message => message.conversationId === id && !data.messages.some(committed => committed.sender.id === user?.id && committed.client_message_id === message.clientMessageId)),
    loadOlder: () => { void runtime.loadOlder(id); }, reloadHistory: () => runtime.reload(id),
    sendText: (text: string) => runtime.sendText(id, text), retryMessage: runtime.retryMessage, reconnect: runtime.reconnect,
    markRead: () => { void runtime.markRead(id); }, summarizeUnread: () => { void runtime.summarizeUnread(id); },
  };
}
