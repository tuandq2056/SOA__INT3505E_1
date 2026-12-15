import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, apiBaseUrl, errorMessage, isAbortError } from '../lib/api';
import type {
  AttachmentKind,
  Conversation,
  Message,
  MessageSummary,
  ReadState,
  SummaryRange,
  UnreadSummary,
} from '../lib/api';
import { ChatConnection } from './realtime';
import type { ConnectionState, PendingMessage } from './realtime';
import { countUnreadMessages, isUnreadEligibleMessage, mergeConversationMessages } from './messageState';
import { getTtsPreference, LivePlaybackController, saveTtsPreference } from './ttsQueue';

export interface ConversationData {
  messages: Message[];
  initialized: boolean;
  historyLoading: boolean;
  historyError: string;
  hasMore: boolean;
  paging: boolean;
  uploading: boolean;
  uploadError: string;
  ttsEnabled: boolean;
  readState: ReadState | null;
  peerLastReadSeq: number;
  readSnapshotSeq: number;
  readLoading: boolean;
  readError: string;
  markingRead: boolean;
  visitId: string | null;
  openedUnreadCount: number;
  unreadBoundarySeq: number | null;
  unreadSnapshotSeq: number | null;
  summary: UnreadSummary | null;
  summaryLoading: boolean;
  summaryError: string;
  rangeSummary: MessageSummary | null;
  rangeSummaryLoading: boolean;
  rangeSummaryError: string;
}

const initialData: ConversationData = {
  messages: [], initialized: false, historyLoading: true, historyError: '', hasMore: false, paging: false,
  uploading: false, uploadError: '', ttsEnabled: false,
  readState: null, peerLastReadSeq: 0, readSnapshotSeq: 0, readLoading: true, readError: '', markingRead: false,
  visitId: null, openedUnreadCount: 0, unreadBoundarySeq: null, unreadSnapshotSeq: null,
  summary: null, summaryLoading: false, summaryError: '',
  rangeSummary: null, rangeSummaryLoading: false, rangeSummaryError: '',
};

const initialConnection: ConnectionState = { status: 'connecting', conversationId: null, latestSeq: 0 };
type RequestKind = 'history' | 'older' | 'read' | 'receipt' | 'mark' | 'summary' | 'rangeSummary' | 'upload';

function inferUnreadBoundarySeq(
  messages: readonly Message[],
  unreadTextCount: number,
  latestSeq: number,
  userId: string,
): number | null {
  if (unreadTextCount <= 0 || !userId || messages.length === 0) return null;
  const eligible = [...messages]
    .filter(
      message =>
        message.seq <= latestSeq &&
        message.sender.id !== userId &&
        isUnreadEligibleMessage(message),
    )
    .sort((a, b) => b.seq - a.seq);
  if (eligible.length === 0) return null;
  const slice = eligible.slice(0, unreadTextCount);
  const earliestUnread = slice[slice.length - 1];
  return Math.max(0, earliestUnread.seq - 1);
}

function collectUnreadPeerMessages(
  record: ConversationData,
  userId: string,
): { replayKey: string; messages: Message[] } | null {
  const liveUnreadCount = countUnreadMessages(record, userId);
  if (record.openedUnreadCount <= 0 && liveUnreadCount <= 0) return null;
  const snapshotMax = record.unreadSnapshotSeq ?? record.readState?.latest_seq ?? Number.MAX_SAFE_INTEGER;
  const boundarySeq =
    record.unreadBoundarySeq ??
    (liveUnreadCount > 0 && record.readState ? record.readState.last_read_seq : null) ??
    inferUnreadBoundarySeq(record.messages, record.openedUnreadCount, snapshotMax, userId);
  if (boundarySeq === null) return null;
  const messages = record.messages
    .filter(message => message.seq > boundarySeq && message.sender.id !== userId)
    .sort((a, b) => a.seq - b.seq);
  if (messages.length === 0) return null;
  const lastSeq = messages[messages.length - 1].seq;
  const replayKey = record.visitId ? `${record.visitId}:${lastSeq}` : `${boundarySeq}:${lastSeq}`;
  return { replayKey, messages };
}

function createVisitId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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
  loadUntilMessage: (
    id: string,
    targetMessageId: string,
    targetSeq: number,
  ) => Promise<'found' | 'not_found' | 'aborted' | 'error'>;
  cancelOlder: (id: string) => void;
  sendText: (id: string, text: string) => boolean;
  sendAttachment: (id: string, kind: AttachmentKind, file: Blob, fileName?: string) => Promise<boolean>;
  clearUploadError: (id: string) => void;
  toggleTts: (id: string) => void;
  stopAllPlayback: () => void;
  registerAudioElement: (audio: HTMLAudioElement) => () => void;
  retryMessage: (id: string) => void;
  reconnect: () => void;
  markRead: (id: string) => void;
  dismissUnread: (id: string) => void;
  summarizeUnread: (id: string) => void;
  summarizeRange: (id: string, range: SummaryRange) => Promise<void>;
  cancelRangeSummary: (id: string) => void;
  clearRangeSummary: (id: string) => void;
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
  const playback = useRef<LivePlaybackController | null>(null);
  const manualAudios = useRef(new Set<HTMLAudioElement>());
  const manualAudioCleanups = useRef(new Map<HTMLAudioElement, () => void>());
  const activeId = useRef<string | null>(null);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const generation = useRef(0);
  const requests = useRef(new Map<string, AbortController>());
  const leaveTimers = useRef(new Map<string, number>());
  const autoReplayedVisits = useRef(new Set<string>());
  const autoSpokenMessages = useRef(new Set<string>());

  useEffect(() => {
    const timers = leaveTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const update = useCallback((id: string, transform: (previous: ConversationData) => ConversationData) => {
    const previous = dataRef.current[id] ?? {
      ...initialData,
      ttsEnabled: user?.id ? getTtsPreference(user.id, id) : false,
    };
    dataRef.current = { ...dataRef.current, [id]: transform(previous) };
    setConversations(dataRef.current);
  }, [user?.id]);

  const clearUnreadVisit = useCallback((id: string, options?: { clearSummary?: boolean }) => {
    update(id, previous => {
      const clearSummary = Boolean(options?.clearSummary);
      const stillUnread = countUnreadMessages(previous, user?.id ?? '') > 0;
      const nextBoundarySeq = stillUnread ? previous.readState!.last_read_seq : null;
      const summaryUnchanged = !clearSummary || (previous.summary === null && previous.summaryError === '');
      if (
        previous.visitId === null &&
        previous.openedUnreadCount === 0 &&
        previous.unreadSnapshotSeq === null &&
        previous.unreadBoundarySeq === nextBoundarySeq &&
        summaryUnchanged
      ) {
        return previous;
      }
      return {
        ...previous,
        visitId: null,
        openedUnreadCount: 0,
        unreadBoundarySeq: nextBoundarySeq,
        unreadSnapshotSeq: null,
        ...(clearSummary ? { summary: null, summaryError: '' } : {}),
      };
    });
  }, [update, user?.id]);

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
      const nextUnreadCount = result.unread_text_count + extra;
      const nextReadState = {
        ...result,
        latest_seq: Math.max(result.latest_seq, ...previous.messages.map(message => message.seq), 0),
        unread_text_count: nextUnreadCount,
      };
      const hasUnread = countUnreadMessages({ messages: previous.messages, readState: nextReadState }, user?.id ?? '') > 0;
      const nextBoundarySeq =
        hasUnread
          ? (previous.unreadBoundarySeq ?? result.last_read_seq)
          : previous.openedUnreadCount > 0
            ? previous.unreadBoundarySeq
            : null;
      return {
        ...previous, readLoading: false, readError: '', readSnapshotSeq: result.latest_seq,
        unreadBoundarySeq: nextBoundarySeq,
        readState: nextReadState,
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

  const openConversation = useCallback(async (id: string) => {
    if (!accessToken) return;
    const record = dataRef.current[id];
    const visitId = record?.visitId ?? createVisitId();
    const { controller, key, version } = startRequest('read', id);
    update(id, previous => ({
      ...previous,
      visitId: previous.visitId ?? visitId,
      readLoading: true,
      readError: '',
    }));
    try {
      const result = await api.openConversationReadState(accessToken, id, visitId, controller.signal);
      if (!controller.signal.aborted && generation.current === version) {
        update(id, previous => {
          if (activeId.current !== id) {
            return {
              ...previous,
              visitId: null,
              openedUnreadCount: 0,
              unreadBoundarySeq:
                countUnreadMessages(
                  { messages: previous.messages, readState: result },
                  user?.id ?? '',
                ) > 0
                  ? result.last_read_seq
                  : null,
              unreadSnapshotSeq: null,
            };
          }
          const openedCount = result.opened_unread_count;
          let boundarySeq: number | null = null;
          let snapshotSeq: number | null = null;
          if (openedCount > 0) {
            snapshotSeq = result.latest_seq;
            boundarySeq =
              previous.unreadBoundarySeq ??
              (previous.readState && previous.readState.last_read_seq < result.latest_seq
                ? previous.readState.last_read_seq
                : inferUnreadBoundarySeq(previous.messages, openedCount, result.latest_seq, user?.id ?? ''));
          } else if (
            countUnreadMessages(
              { messages: previous.messages, readState: previous.readState },
              user?.id ?? '',
            ) > 0 &&
            previous.readState
          ) {
            boundarySeq = previous.unreadBoundarySeq ?? previous.readState.last_read_seq;
            snapshotSeq = previous.unreadSnapshotSeq;
          }
          return {
            ...previous,
            visitId: previous.visitId ?? visitId,
            openedUnreadCount: openedCount,
            unreadBoundarySeq: boundarySeq,
            unreadSnapshotSeq: snapshotSeq,
          };
        });
        updateReadState(id, {
          last_read_seq: result.last_read_seq,
          latest_seq: result.latest_seq,
          unread_text_count: result.unread_text_count,
        });
      }
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) {
        update(id, previous => ({ ...previous, readLoading: false, readError: errorMessage(cause) }));
      }
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, updateReadState, user?.id]);

  const loadPeerReceipt = useCallback(async (id: string) => {
    if (!accessToken) return;
    const { controller, key, version } = startRequest('receipt', id);
    try {
      const result = await api.getPeerReadReceipt(accessToken, id, controller.signal);
      if (!controller.signal.aborted && generation.current === version) {
        update(id, previous =>
          result.peer_last_read_seq > previous.peerLastReadSeq
            ? { ...previous, peerLastReadSeq: result.peer_last_read_seq }
            : previous,
        );
      }
    } catch {
      // Optional receipt probe: ignore errors cleanly so read-state flow stays resilient.
    } finally {
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const loadHistory = useCallback(async (id: string) => {
    if (!accessToken) return;
    const { controller, key, version } = startRequest('history', id);
    requests.current.get(`older:${id}`)?.abort();
    update(id, previous => ({ ...previous, historyLoading: true, historyError: '', paging: false }));
    try {
      const page = await api.listMessages(accessToken, id, { limit: 30, signal: controller.signal });
      if (controller.signal.aborted || generation.current !== version) return;
      const loadedIds = page.items.map(message => message.id);
      engine.current?.markSeen(loadedIds);
      playback.current?.markKnownMessages(loadedIds);
      const currentUserId = user?.id ?? '';
      const ttsEnabled = currentUserId ? getTtsPreference(currentUserId, id) : false;
      update(id, previous => {
        const merged = mergeConversationMessages(previous, page.items, currentUserId);
        let nextBoundarySeq = previous.unreadBoundarySeq;
        if (nextBoundarySeq === null) {
          if (previous.openedUnreadCount > 0) {
            nextBoundarySeq = inferUnreadBoundarySeq(
              merged.messages,
              previous.openedUnreadCount,
              previous.unreadSnapshotSeq ?? merged.readState?.latest_seq ?? Number.MAX_SAFE_INTEGER,
              currentUserId,
            );
          } else if (
            countUnreadMessages(
              { messages: merged.messages, readState: merged.readState },
              currentUserId,
            ) > 0 &&
            merged.readState
          ) {
            nextBoundarySeq = merged.readState.last_read_seq;
          }
        }
        return {
          ...previous,
          ...merged,
          unreadBoundarySeq: nextBoundarySeq,
          initialized: true,
          historyLoading: false,
          hasMore: page.has_more,
          ttsEnabled,
        };
      });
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
    const playbackController = new LivePlaybackController({
      currentUserId: user.id,
      downloadAudio: (conversationId, attachmentId, signal) =>
        api.downloadAttachment(accessToken, conversationId, attachmentId, signal),
      synthesizeSpeech: (text, signal) => api.synthesizeSpeech(accessToken, text, signal),
    });
    playback.current = playbackController;
    for (const audio of manualAudios.current) {
      manualAudioCleanups.current.set(audio, playbackController.registerManualAudio(audio));
    }
    if (activeId.current) {
      playbackController.setActiveConversation(activeId.current, getTtsPreference(user.id, activeId.current));
    }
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
            update(conversationId, previous => {
              const merged = mergeConversationMessages(previous, messages, user.id);
              const unreadGrew =
                conversationId !== activeId.current &&
                Boolean(
                  merged.readState &&
                  previous.readState &&
                  (merged.readState.unread_text_count > previous.readState.unread_text_count ||
                    (merged.readState.latest_seq > previous.readState.latest_seq &&
                      messages.some(item => item.sender.id !== user.id))),
                );
              const hasUnreadNow =
                countUnreadMessages({ messages: merged.messages, readState: merged.readState }, user.id) > 0;
              const nextBoundarySeq =
                previous.unreadBoundarySeq ??
                (hasUnreadNow ? (merged.readState?.last_read_seq ?? null) : null);
              return {
                ...previous,
                ...merged,
                unreadBoundarySeq: nextBoundarySeq,
                ...(unreadGrew ? { visitId: null, openedUnreadCount: 0, unreadSnapshotSeq: null } : {}),
              };
            });
          }
        },
        onBackfill: batch => {
          if (generation.current !== version || batch.length === 0) return;
          playbackController.markKnownMessages(batch.map(message => message.id));
        },
        onLiveMessage: message => {
          if (generation.current !== version) return;
          if (playbackController.enqueueMessage(message)) {
            autoSpokenMessages.current.add(message.id);
          }
        },
        onReadUpdate: event => {
          if (generation.current !== version || event.readerId === user.id) return;
          update(event.conversationId, previous =>
            event.lastReadSeq > previous.peerLastReadSeq
              ? { ...previous, peerLastReadSeq: event.lastReadSeq }
              : previous,
          );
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
          const ids = record.messages.map(message => message.id);
          playbackController.markKnownMessages(ids);
          current.markSeen(ids);
          current.subscribe(id, Math.max(0, ...record.messages.map(message => message.seq)), { active: id === activeId.current });
        }
      }
      if (activeId.current) current.setActiveConversation(activeId.current);
    } catch (cause) {
      setConnection({ status: 'error', conversationId: activeId.current, latestSeq: 0, error: cause instanceof Error ? cause.message : 'Không thể mở kết nối trò chuyện.' });
    }
    return () => {
      generation.current += 1;
      for (const unregister of manualAudioCleanups.current.values()) {
        unregister();
      }
      manualAudioCleanups.current.clear();
      playbackController.dispose();
      if (playback.current === playbackController) playback.current = null;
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
      if (id !== activeId.current && !record?.readState && !requests.current.has(`read:${id}`)) void loadReadState(id);
    }
  }, [loadHistory, loadReadState]);

  const activate = useCallback((id: string) => {
    const pendingLeave = leaveTimers.current.get(id);
    if (pendingLeave !== undefined) {
      window.clearTimeout(pendingLeave);
      leaveTimers.current.delete(id);
    }
    const switched = activeId.current !== id;
    if (switched) {
      setProtocolError('');
      playback.current?.stopAll();
    }
    activeId.current = id;
    setActiveConversationId(id);
    const ttsEnabled = user ? getTtsPreference(user.id, id) : false;
    update(id, previous => (previous.ttsEnabled === ttsEnabled ? previous : { ...previous, ttsEnabled }));
    playback.current?.setActiveConversation(id, ttsEnabled);
    engine.current?.setActiveConversation(id);
    const record = dataRef.current[id];
    if (!record?.initialized) {
      if (!requests.current.has(`history:${id}`)) void loadHistory(id);
    } else {
      engine.current?.subscribe(id, Math.max(0, ...record.messages.map(message => message.seq)), { active: true });
    }
    if (switched || !record?.visitId) {
      void openConversation(id);
      void loadPeerReceipt(id);
    }
  }, [loadHistory, loadPeerReceipt, openConversation, update, user]);

  const deactivate = useCallback((id: string) => {
    if (activeId.current !== id) return;
    activeId.current = null;
    setActiveConversationId(null);
    playback.current?.setActiveConversation(null, false);
    playback.current?.stopAll();
    engine.current?.setActiveConversation(null);
    const existing = leaveTimers.current.get(id);
    if (existing !== undefined) window.clearTimeout(existing);
    // Defer clearing so React StrictMode cleanup/remount keeps the active visit intact while real room switches clear it.
    const timer = window.setTimeout(() => {
      leaveTimers.current.delete(id);
      if (activeId.current !== id) {
        clearUnreadVisit(id, { clearSummary: true });
      }
    }, 0);
    leaveTimers.current.set(id, timer);
  }, [clearUnreadVisit]);

  const reload = useCallback((id: string) => {
    setProtocolError('');
    void loadHistory(id);
    if (activeId.current === id) {
      void openConversation(id);
      void loadPeerReceipt(id);
    } else {
      void loadReadState(id);
    }
  }, [loadHistory, loadPeerReceipt, loadReadState, openConversation]);

  const loadOlder = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    if (!accessToken || !record?.messages.length || record.paging || record.historyLoading || !record.hasMore) return;
    const before = Math.min(...record.messages.map(message => message.seq));
    const { controller, key, version } = startRequest('older', id);
    update(id, previous => ({ ...previous, paging: true, historyError: '' }));
    try {
      const page = await api.listMessages(accessToken, id, { before_seq: before, limit: 30, signal: controller.signal });
      if (controller.signal.aborted || generation.current !== version) return;
      const loadedIds = page.items.map(message => message.id);
      engine.current?.markSeen(loadedIds);
      playback.current?.markKnownMessages(loadedIds);
      const older = page.items.filter(message => message.seq < before);
      update(id, previous => ({ ...previous, ...mergeConversationMessages(previous, older, user?.id ?? ''), hasMore: page.has_more && older.length > 0 }));
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, historyError: errorMessage(cause) }));
    } finally {
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, paging: false }));
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const cancelOlder = useCallback((id: string) => {
    const key = `older:${id}`;
    const controller = requests.current.get(key);
    if (controller) {
      controller.abort();
      requests.current.delete(key);
    }
    update(id, previous => (previous.paging ? { ...previous, paging: false } : previous));
  }, [update]);

  const loadUntilMessage = useCallback(async (
    id: string,
    targetMessageId: string,
    targetSeq: number,
  ): Promise<'found' | 'not_found' | 'aborted' | 'error'> => {
    const initial = dataRef.current[id];
    if (initial?.messages.some(message => message.id === targetMessageId)) {
      return 'found';
    }
    if (!accessToken || !initial?.initialized || initial.messages.length === 0 || !initial.hasMore) {
      return 'not_found';
    }

    const { controller, key, version } = startRequest('older', id);
    update(id, previous => ({ ...previous, paging: true, historyError: '' }));

    try {
      let pages = 0;
      const maxJumpPages = 100;
      while (pages < maxJumpPages) {
        if (controller.signal.aborted || generation.current !== version) {
          return 'aborted';
        }
        const currentRecord = dataRef.current[id];
        if (!currentRecord) return 'not_found';
        if (currentRecord.messages.some(message => message.id === targetMessageId)) {
          return 'found';
        }
        if (!currentRecord.hasMore || currentRecord.messages.length === 0) {
          return 'not_found';
        }
        const before = Math.min(...currentRecord.messages.map(message => message.seq));
        if (before <= targetSeq) {
          return 'not_found';
        }

        pages += 1;
        const page = await api.listMessages(accessToken, id, {
          before_seq: before,
          limit: 100,
          signal: controller.signal,
        });
        if (controller.signal.aborted || generation.current !== version) {
          return 'aborted';
        }

        const loadedIds = page.items.map(message => message.id);
        engine.current?.markSeen(loadedIds);
        playback.current?.markKnownMessages(loadedIds);
        const older = page.items.filter(message => message.seq < before);
        const hasMore = page.has_more && older.length > 0;
        update(id, previous => ({
          ...previous,
          ...mergeConversationMessages(previous, older, user?.id ?? ''),
          hasMore,
        }));

        if (older.some(message => message.id === targetMessageId)) {
          return 'found';
        }
        if (!hasMore) {
          return 'not_found';
        }
      }
      return 'not_found';
    } catch (cause) {
      if (controller.signal.aborted || generation.current !== version || isAbortError(cause)) {
        return 'aborted';
      }
      update(id, previous => ({ ...previous, historyError: errorMessage(cause) }));
      return 'error';
    } finally {
      if (!controller.signal.aborted && generation.current === version) {
        update(id, previous => ({ ...previous, paging: false }));
      }
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const sendText = useCallback((id: string, text: string) => {
    if (!text.trim() || [...text].length > 4000 || !engine.current || !dataRef.current[id]?.initialized || connection.status !== 'connected' || connection.conversationId !== id) return false;
    try {
      engine.current.send(id, text);
      clearUnreadVisit(id);
      setProtocolError('');
      return true;
    } catch (cause) {
      setProtocolError(cause instanceof Error ? cause.message : 'Chưa gửi được tin nhắn.');
      return false;
    }
  }, [clearUnreadVisit, connection.status, connection.conversationId]);

  const sendAttachment = useCallback(async (
    id: string,
    kind: AttachmentKind,
    file: Blob,
    fileName?: string,
  ): Promise<boolean> => {
    if (!accessToken || !engine.current || !dataRef.current[id]?.initialized || connection.status !== 'connected' || connection.conversationId !== id) {
      return false;
    }
    const { controller, key, version } = startRequest('upload', id);
    update(id, previous => ({ ...previous, uploading: true, uploadError: '' }));
    try {
      const uploaded = await api.uploadAttachment(accessToken, id, kind, file, fileName, controller.signal);
      if (controller.signal.aborted || generation.current !== version) return false;
      if (!engine.current) {
        update(id, previous => ({ ...previous, uploadError: 'Chưa kết nối với cuộc trò chuyện. Hãy kết nối rồi thử lại.' }));
        return false;
      }
      engine.current.sendAttachment(id, uploaded);
      clearUnreadVisit(id);
      setProtocolError('');
      return true;
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) {
        update(id, previous => ({ ...previous, uploadError: errorMessage(cause) }));
      }
      return false;
    } finally {
      if (requests.current.get(key) === controller) {
        requests.current.delete(key);
        if (!controller.signal.aborted && generation.current === version) {
          update(id, previous => ({ ...previous, uploading: false }));
        }
      }
    }
  }, [accessToken, clearUnreadVisit, connection.conversationId, connection.status, startRequest, update]);

  const clearUploadError = useCallback((id: string) => {
    update(id, previous => (previous.uploadError ? { ...previous, uploadError: '' } : previous));
  }, [update]);

  const toggleTts = useCallback((id: string) => {
    if (!user) return;
    const record = dataRef.current[id];
    const previous = record?.ttsEnabled ?? getTtsPreference(user.id, id);
    const next = !previous;
    saveTtsPreference(user.id, id, next);
    update(id, item => ({ ...item, ttsEnabled: next }));
    if (activeId.current === id) {
      playback.current?.setActiveConversation(id, next);
      if (!next) {
        playback.current?.stopAll();
        for (const key of [...autoReplayedVisits.current]) {
          if (key.startsWith(`${id}:`)) {
            autoReplayedVisits.current.delete(key);
          }
        }
        if (record) {
          for (const item of record.messages) {
            autoSpokenMessages.current.delete(item.id);
          }
        }
      } else if (record) {
        const collected = collectUnreadPeerMessages(record, user.id);
        if (collected) {
          autoReplayedVisits.current.add(`${id}:${collected.replayKey}`);
          for (const item of collected.messages) {
            autoSpokenMessages.current.add(item.id);
          }
          playback.current?.enqueueUnreadMessages(collected.messages);
        }
      }
    }
  }, [update, user]);

  const stopAllPlayback = useCallback(() => {
    playback.current?.stopAll();
  }, []);

  const registerAudioElement = useCallback((audio: HTMLAudioElement) => {
    manualAudios.current.add(audio);
    if (playback.current && !manualAudioCleanups.current.has(audio)) {
      manualAudioCleanups.current.set(audio, playback.current.registerManualAudio(audio));
    }
    return () => {
      manualAudios.current.delete(audio);
      const unregister = manualAudioCleanups.current.get(audio);
      if (unregister) {
        manualAudioCleanups.current.delete(audio);
        unregister();
      }
    };
  }, []);

  const retryMessage = useCallback((id: string) => { setProtocolError(''); engine.current?.retry(id); }, []);
  const reconnect = useCallback(() => { setProtocolError(''); engine.current?.reconnect(); }, []);

  const markRead = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    if (!accessToken || !record?.readState || record.markingRead || record.readLoading || !record.messages.length || countUnreadMessages(record, user?.id ?? '') === 0) return;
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
  }, [accessToken, startRequest, update, updateReadState, user?.id]);

  const dismissUnread = useCallback((id: string) => {
    clearUnreadVisit(id, { clearSummary: true });
  }, [clearUnreadVisit]);

  const summarizeUnread = useCallback(async (id: string) => {
    const record = dataRef.current[id];
    const liveUnreadCount = countUnreadMessages(record, user?.id ?? '');
    const openedUnreadCount = record?.openedUnreadCount ?? 0;
    if (
      !accessToken ||
      !record ||
      (liveUnreadCount <= 0 && openedUnreadCount <= 0) ||
      record.summaryLoading ||
      record.markingRead ||
      record.readLoading
    ) {
      return;
    }
    const { controller, key, version } = startRequest('summary', id);
    update(id, previous => ({ ...previous, summary: null, summaryLoading: true, summaryError: '' }));
    try {
      const summary = await api.createUnreadSummary(
        accessToken,
        id,
        controller.signal,
        liveUnreadCount > 0 ? undefined : (record.visitId ?? undefined),
      );
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, summary }));
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) update(id, previous => ({ ...previous, summaryError: errorMessage(cause) }));
    } finally {
      if (!controller.signal.aborted && generation.current === version) update(id, previous => ({ ...previous, summaryLoading: false }));
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const summarizeRange = useCallback(async (id: string, range: SummaryRange) => {
    if (!accessToken) return;
    const { controller, key, version } = startRequest('rangeSummary', id);
    update(id, previous => ({ ...previous, rangeSummary: null, rangeSummaryLoading: true, rangeSummaryError: '' }));
    try {
      const rangeSummary = await api.createConversationSummary(accessToken, id, range, controller.signal);
      if (!controller.signal.aborted && generation.current === version) {
        update(id, previous => ({ ...previous, rangeSummary }));
      }
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === version && !isAbortError(cause)) {
        update(id, previous => ({ ...previous, rangeSummaryError: errorMessage(cause) }));
      }
    } finally {
      if (!controller.signal.aborted && generation.current === version) {
        update(id, previous => ({ ...previous, rangeSummaryLoading: false }));
      }
      if (requests.current.get(key) === controller) requests.current.delete(key);
    }
  }, [accessToken, startRequest, update, user?.id]);

  const cancelRangeSummary = useCallback((id: string) => {
    const key = `rangeSummary:${id}`;
    requests.current.get(key)?.abort();
    requests.current.delete(key);
    update(id, previous => (previous.rangeSummaryLoading ? { ...previous, rangeSummaryLoading: false } : previous));
  }, [update]);

  const clearRangeSummary = useCallback((id: string) => {
    const key = `rangeSummary:${id}`;
    requests.current.get(key)?.abort();
    requests.current.delete(key);
    update(id, previous =>
      previous.rangeSummary === null && !previous.rangeSummaryLoading && previous.rangeSummaryError === ''
        ? previous
        : { ...previous, rangeSummary: null, rangeSummaryLoading: false, rangeSummaryError: '' },
    );
  }, [update]);

  const activeRecord = activeConversationId ? conversations[activeConversationId] : undefined;
  useEffect(() => {
    const id = activeConversationId;
    if (!id || !activeRecord || !user) return;
    if (!activeRecord.ttsEnabled || !activeRecord.initialized || activeRecord.historyLoading || activeRecord.readLoading) {
      return;
    }
    const collected = collectUnreadPeerMessages(activeRecord, user.id);
    if (!collected) return;
    const visitKey = `${id}:${collected.replayKey}`;
    if (autoReplayedVisits.current.has(visitKey)) return;
    autoReplayedVisits.current.add(visitKey);
    const unplayed = collected.messages.filter(message => !autoSpokenMessages.current.has(message.id));
    if (unplayed.length === 0) return;
    for (const message of unplayed) {
      autoSpokenMessages.current.add(message.id);
    }
    playback.current?.enqueueUnreadMessages(unplayed);
  }, [activeConversationId, activeRecord, user]);

  useEffect(() => {
    const id = activeConversationId;
    if (!id || !activeRecord) return;
    if (
      !activeRecord.initialized ||
      activeRecord.historyLoading ||
      !activeRecord.readState ||
      countUnreadMessages(activeRecord, user?.id ?? '') <= 0 ||
      activeRecord.markingRead ||
      activeRecord.readLoading ||
      activeRecord.readError ||
      activeRecord.summaryLoading ||
      activeRecord.summary ||
      activeRecord.summaryError ||
      activeRecord.rangeSummaryLoading ||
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
    ensureConversations, activate, deactivate, reload, loadOlder, loadUntilMessage, cancelOlder, sendText, sendAttachment, clearUploadError,
    toggleTts, stopAllPlayback, registerAudioElement, retryMessage, reconnect, markRead, dismissUnread, summarizeUnread,
    summarizeRange, cancelRangeSummary, clearRangeSummary,
  }), [conversations, connection, protocolError, pending, ensureConversations, activate, deactivate, reload, loadOlder, loadUntilMessage, cancelOlder, sendText, sendAttachment, clearUploadError, toggleTts, stopAllPlayback, registerAudioElement, retryMessage, reconnect, markRead, dismissUnread, summarizeUnread, summarizeRange, cancelRangeSummary, clearRangeSummary]);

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
  const { activate, deactivate, summarizeRange, cancelRangeSummary, clearRangeSummary } = runtime;
  const id = conversation.id;
  useEffect(() => {
    activate(id);
    return () => deactivate(id);
  }, [id, activate, deactivate]);
  const summarizeRangeForConversation = useCallback(
    (range: SummaryRange) => summarizeRange(id, range),
    [summarizeRange, id],
  );
  const cancelRangeSummaryForConversation = useCallback(
    () => cancelRangeSummary(id),
    [cancelRangeSummary, id],
  );
  const clearRangeSummaryForConversation = useCallback(
    () => clearRangeSummary(id),
    [clearRangeSummary, id],
  );
  const data = runtime.conversations[id] ?? {
    ...initialData,
    ttsEnabled: user ? getTtsPreference(user.id, id) : false,
  };
  return {
    ...data, connection: runtime.connection,
    pending: runtime.pending.filter(message => message.conversationId === id && !data.messages.some(committed => committed.sender.id === user?.id && committed.client_message_id === message.clientMessageId)),
    loadOlder: () => { void runtime.loadOlder(id); },
    loadUntilMessage: (targetMessageId: string, targetSeq: number) =>
      runtime.loadUntilMessage(id, targetMessageId, targetSeq),
    cancelOlder: () => runtime.cancelOlder(id),
    reloadHistory: () => runtime.reload(id),
    sendText: (text: string) => runtime.sendText(id, text),
    sendAttachment: (kind: AttachmentKind, file: Blob, fileName?: string) => runtime.sendAttachment(id, kind, file, fileName),
    clearUploadError: () => runtime.clearUploadError(id),
    toggleTts: () => runtime.toggleTts(id),
    stopAllPlayback: runtime.stopAllPlayback,
    registerAudioElement: runtime.registerAudioElement,
    retryMessage: runtime.retryMessage, reconnect: runtime.reconnect,
    markRead: () => { void runtime.markRead(id); }, dismissUnread: () => runtime.dismissUnread(id), summarizeUnread: () => { void runtime.summarizeUnread(id); },
    summarizeRange: summarizeRangeForConversation,
    cancelRangeSummary: cancelRangeSummaryForConversation,
    clearRangeSummary: clearRangeSummaryForConversation,
  };
}
