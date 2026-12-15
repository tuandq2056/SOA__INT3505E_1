import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, KeyboardEvent, MouseEvent } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, errorMessage, isAbortError } from '../lib/api';
import type {
  AttachmentKind,
  Conversation,
  GroupConversation,
  Message,
  PublicUser,
  SummaryRange,
} from '../lib/api';
import { countUnreadMessages, isUnreadEligibleMessage } from '../chat/messageState';
import type { ConnectionState } from '../chat/realtime';
import { useConversationChat } from '../chat/useConversationChat';
import { AttachmentMessage } from './AttachmentMessage';
import { AddGroupMembersDialog } from './AddGroupMembersDialog';
import { Icon } from './Icon';
import { UserNameTag } from './UserIdentity';
import '../chat.css';

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_RECORDING_SECONDS = 295;

type SummaryPreset = '1h' | 'today' | '24h' | '7d' | 'custom';

const SUMMARY_PRESETS: ReadonlyArray<{ id: SummaryPreset; label: string }> = [
  { id: '1h', label: '1 giờ qua' },
  { id: 'today', label: 'Hôm nay' },
  { id: '24h', label: '24 giờ qua' },
  { id: '7d', label: '7 ngày qua' },
  { id: 'custom', label: 'Tùy chỉnh' },
];

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function buildPresetRange(preset: Exclude<SummaryPreset, 'custom'>): { start_at: string; end_before: string } {
  const now = Date.now();
  const end_before = new Date(now + 1000).toISOString();
  if (preset === '1h') {
    return { start_at: new Date(now - 60 * 60 * 1000).toISOString(), end_before };
  }
  if (preset === 'today') {
    const today = new Date(now);
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, 0);
    return { start_at: midnight.toISOString(), end_before };
  }
  if (preset === '24h') {
    return { start_at: new Date(now - 24 * 60 * 60 * 1000).toISOString(), end_before };
  }
  return { start_at: new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString(), end_before };
}

const connectionLabels: Record<ConnectionState['status'], string> = {
  connecting: 'Đang kết nối…',
  authenticating: 'Đang xác thực kết nối…',
  syncing: 'Đang đồng bộ tin nhắn…',
  connected: 'Đã kết nối',
  reconnecting: 'Đang kết nối lại…',
  offline: 'Kết nối đã gián đoạn',
  error: 'Chưa thể kết nối',
};

function formatRecordingClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  const remainingSeconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`;
}

function audioExtensionForMime(mime: string): 'webm' | 'ogg' | 'm4a' {
  const lower = mime.toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  return 'webm';
}

function formatSearchTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function PersonAvatar({ name }: { name: string }) {
  const color = [...name].reduce((sum, character) => sum + character.codePointAt(0)!, 0) % 6;
  return (
    <span className={`avatar avatar-color-${color}`} aria-hidden="true">
      {[...name][0]?.toLocaleUpperCase('vi') ?? '?'}
    </span>
  );
}

function ChatError({
  message,
  retry,
  retryLabel = 'Thử lại',
}: {
  message: string;
  retry?: () => void;
  retryLabel?: string;
}) {
  return (
    <div className="notice error-notice conversation-error" role="alert">
      <Icon name="alert" size={19} />
      <div>
        <span>{message}</span>
        {retry && (
          <button type="button" className="text-button" onClick={retry}>
            {retryLabel}
          </button>
        )}
      </div>
    </div>
  );
}

function GroupMembersDialog({
  accessToken,
  conversation,
  currentUser,
  onGroupLoaded,
  onOpenAddMembers,
  onClose,
}: {
  accessToken: string;
  conversation: GroupConversation;
  currentUser: PublicUser;
  onGroupLoaded: (group: GroupConversation) => void;
  onOpenAddMembers: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const onGroupLoadedRef = useRef(onGroupLoaded);
  onGroupLoadedRef.current = onGroupLoaded;

  const [groupInfo, setGroupInfo] = useState<GroupConversation>(conversation);
  const [members, setMembers] = useState<PublicUser[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setGroupInfo(conversation);
  }, [conversation]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }
    return () => {
      if (dialog?.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
    };
  }, []);

  const loadInitial = useCallback(async () => {
    if (!accessToken) {
      setLoading(false);
      setError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setPaging(false);
    setError('');

    try {
      const [convResult, membersResult] = await Promise.allSettled([
        api.getConversation(accessToken, conversation.id, controller.signal),
        api.listConversationMembers(accessToken, conversation.id, {
          limit: 50,
          signal: controller.signal,
        }),
      ]);
      if (controller.signal.aborted) return;

      if (convResult.status === 'fulfilled' && convResult.value.type === 'group') {
        setGroupInfo(convResult.value);
        onGroupLoadedRef.current(convResult.value);
      }

      if (membersResult.status === 'fulfilled') {
        setMembers(membersResult.value.items);
        setNextCursor(membersResult.value.next_cursor);
      } else if (!isAbortError(membersResult.reason)) {
        setError(errorMessage(membersResult.reason));
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
  }, [accessToken, conversation.id]);

  useEffect(() => {
    void loadInitial();
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [loadInitial]);

  async function loadMoreMembers() {
    if (!accessToken || !nextCursor || paging || loading) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setPaging(true);
    setError('');

    try {
      const page = await api.listConversationMembers(accessToken, conversation.id, {
        cursor: nextCursor,
        limit: 50,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setMembers(previous => [
        ...new Map([...previous, ...page.items].map(member => [member.id, member])).values(),
      ]);
      setNextCursor(page.next_cursor === nextCursor ? null : page.next_cursor);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setError(errorMessage(cause));
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        if (!controller.signal.aborted) {
          setPaging(false);
        }
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="group-members-dialog"
      aria-labelledby="group-members-heading"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="group-members-header">
        <div>
          <h2 id="group-members-heading">{groupInfo.name}</h2>
          <p className="group-members-meta">
            {groupInfo.member_count} thành viên · Tạo bởi @{groupInfo.created_by.username}
          </p>
        </div>
      </div>

      {error && (
        <div className="notice error-notice group-members-error" role="alert">
          <Icon name="alert" size={19} />
          <div>
            <span>{error}</span>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                void loadInitial();
              }}
            >
              Thử lại
            </button>
          </div>
        </div>
      )}

      <div className="group-member-list-wrap" aria-busy={loading}>
        {loading && members.length === 0 ? (
          <div className="group-members-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>Đang tải danh sách thành viên…</span>
          </div>
        ) : members.length > 0 ? (
          <ul className="group-member-list">
            {members.map(member => {
              const isCreator = member.id === groupInfo.created_by.id;
              const isSelf = member.id === currentUser.id;
              return (
                <li
                  key={member.id}
                  className="group-member-item"
                  data-testid="group-member-row"
                >
                  <PersonAvatar name={member.username} />
                  <div className="group-member-info">
                    <strong>{member.username}</strong>
                    <span>@{member.username}</span>
                  </div>
                  {(isCreator || isSelf) && (
                    <div className="group-member-badges">
                      {isCreator && (
                        <span className="member-role-badge member-role-creator">Người tạo</span>
                      )}
                      {isSelf && <span className="member-role-badge member-role-self">Bạn</span>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : !error ? (
          <p className="group-members-empty">Chưa có thành viên nào.</p>
        ) : null}
      </div>

      {nextCursor && (
        <button
          type="button"
          className="secondary-button group-members-more"
          disabled={paging || loading}
          onClick={() => {
            void loadMoreMembers();
          }}
        >
          {paging ? 'Đang tải…' : 'Xem thêm thành viên'}
        </button>
      )}

      <div className="group-members-actions">
        <button
          type="button"
          className="primary-button"
          data-testid="members-dialog-add-friends"
          onClick={() => {
            onClose();
            onOpenAddMembers();
          }}
        >
          <Icon name="userPlus" size={16} />
          <span>Thêm bạn vào nhóm</span>
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-label="Đóng danh sách thành viên"
          onClick={onClose}
        >
          Đóng
        </button>
      </div>
    </dialog>
  );
}

export function ConversationPanel({
  conversation,
  user,
  onBack,
  onConversationUpdated,
}: {
  conversation: Conversation;
  user: PublicUser;
  onBack: () => void;
  onConversationUpdated?: (conversation: Conversation) => void;
}) {
  const { accessToken } = useAuth();
  const {
    messages,
    historyLoading,
    historyError,
    hasMore,
    paging,
    loadOlder,
    loadUntilMessage,
    cancelOlder,
    reloadHistory,
    connection,
    pending,
    sendText,
    sendAttachment,
    uploading,
    uploadError,
    clearUploadError,
    ttsEnabled,
    toggleTts,
    registerAudioElement,
    retryMessage,
    reconnect,
    readState,
    peerLastReadSeq,
    readLoading,
    readError,
    openedUnreadCount,
    unreadBoundarySeq,
    summary,
    summaryLoading,
    summaryError,
    dismissUnread,
    summarizeUnread,
    rangeSummary,
    rangeSummaryLoading,
    rangeSummaryError,
    summarizeRange,
    cancelRangeSummary,
    clearRangeSummary,
  } = useConversationChat(conversation);

  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState('');
  const [summaryDismissed, setSummaryDismissed] = useState(false);

  const [aiSummaryOpen, setAiSummaryOpen] = useState(false);
  const [summaryPreset, setSummaryPreset] = useState<SummaryPreset>('24h');
  const [customStart, setCustomStart] = useState(() =>
    toDatetimeLocalValue(new Date(Date.now() - 24 * 60 * 60 * 1000)),
  );
  const [customEnd, setCustomEnd] = useState(() =>
    toDatetimeLocalValue(new Date(Date.now() + 60_000)),
  );
  const [summaryLimit, setSummaryLimit] = useState<number>(100);
  const [rangeValidationError, setRangeValidationError] = useState('');

  const [fetchedGroup, setFetchedGroup] = useState<GroupConversation | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [addMembersOpen, setAddMembersOpen] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSubmittedQuery, setSearchSubmittedQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Message[]>([]);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchHasSearched, setSearchHasSearched] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchPaging, setSearchPaging] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchJumpNotice, setSearchJumpNotice] = useState('');
  const [searchJumping, setSearchJumping] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

  const [recording, setRecording] = useState(false);
  const [startingRecording, setStartingRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);

  const area = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const summaryCard = useRef<HTMLElement>(null);
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchControllerRef = useRef<AbortController | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const jumpTokenRef = useRef(0);
  const pendingJumpRef = useRef<{ id: string; token: number } | null>(null);
  const cancelOlderRef = useRef(cancelOlder);
  cancelOlderRef.current = cancelOlder;

  const firstScroll = useRef(true);
  const nearBottom = useRef(true);
  const forceScroll = useRef(false);
  const olderScroll = useRef<{ height: number; top: number } | null>(null);

  const mountedRef = useRef(true);
  const activeConversationIdRef = useRef(conversation.id);
  activeConversationIdRef.current = conversation.id;
  const sendAttachmentRef = useRef(sendAttachment);
  sendAttachmentRef.current = sendAttachment;

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordingTimerRef = useRef<number | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingActionRef = useRef<'send' | 'cancel' | null>(null);
  const recordingSessionRef = useRef(0);
  const recordingElapsedRef = useRef(0);

  const activeGroupInfo =
    conversation.type === 'group'
      ? fetchedGroup && fetchedGroup.id === conversation.id
        ? fetchedGroup
        : conversation
      : null;
  const memberTotal = activeGroupInfo ? activeGroupInfo.member_count : 0;
  const name =
    conversation.type === 'direct'
      ? conversation.peer.username
      : activeGroupInfo?.name ?? conversation.name;

  const draftLength = [...draft].length;
  const liveUnreadCount = countUnreadMessages({ messages, readState }, user.id);
  const unreadCount = Math.max(openedUnreadCount, liveUnreadCount);
  const canSummarize = unreadCount > 0;
  const effectiveUnreadBoundary =
    unreadBoundarySeq ??
    (liveUnreadCount > 0 && readState ? readState.last_read_seq : null);
  const unreadStartIndex =
    canSummarize && effectiveUnreadBoundary !== null
      ? messages.findIndex(
          message =>
            message.seq > effectiveUnreadBoundary &&
            isUnreadEligibleMessage(message) &&
            message.sender.id !== user.id,
        )
      : -1;

  function triggerUnreadSummary() {
    setSummaryDismissed(false);
    summarizeUnread();
  }

  function handleUnreadRowClick(event: MouseEvent<HTMLDivElement>) {
    if (!canSummarize || summary || summaryLoading || readLoading) return;
    const selection = window.getSelection?.()?.toString();
    if (selection) return;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        'button, a, audio, video, input, [data-testid="file-attachment"], [data-testid="audio-attachment"]',
      )
    ) {
      return;
    }
    triggerUnreadSummary();
  }
  const connectionBusy = ['connecting', 'authenticating', 'syncing', 'reconnecting'].includes(
    connection.status,
  );
  const canReconnect = ['offline', 'error', 'reconnecting'].includes(connection.status);

  const stopMediaTracks = useCallback((stream: MediaStream | null) => {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore tracks that have already stopped.
      }
    }
  }, []);

  const clearRecordingTimer = useCallback(() => {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  }, []);

  const cancelRecording = useCallback(() => {
    recordingSessionRef.current += 1;
    recordingActionRef.current = 'cancel';
    clearRecordingTimer();
    recordingElapsedRef.current = 0;

    const recorder = mediaRecorderRef.current;
    const stream = mediaStreamRef.current;
    mediaRecorderRef.current = null;
    mediaStreamRef.current = null;

    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors if recorder already stopped.
      }
    }
    stopMediaTracks(stream);
    recordingChunksRef.current = [];
    setStartingRecording(false);
    setRecording(false);
    setRecordingSeconds(0);
  }, [clearRecordingTimer, stopMediaTracks]);

  const sendRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    const stream = mediaStreamRef.current;
    if (!recorder || recordingActionRef.current === 'send') return;

    recordingActionRef.current = 'send';
    clearRecordingTimer();
    recordingElapsedRef.current = 0;
    setRecording(false);
    setRecordingSeconds(0);

    const wasInactive = recorder.state === 'inactive';
    let stopCalled = false;
    if (!wasInactive) {
      try {
        recorder.stop();
        stopCalled = true;
      } catch {
        // Handle inactive fallback below if stop throws.
      }
    }

    if ((wasInactive || !stopCalled) && recordingActionRef.current === 'send') {
      stopMediaTracks(stream);
      recorder.onstop?.(new Event('stop'));
    }
  }, [clearRecordingTimer, stopMediaTracks]);

  const cancelRecordingRef = useRef(cancelRecording);
  cancelRecordingRef.current = cancelRecording;
  const sendRecordingRef = useRef(sendRecording);
  sendRecordingRef.current = sendRecording;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRecordingRef.current();
      searchControllerRef.current?.abort();
      searchControllerRef.current = null;
      jumpTokenRef.current += 1;
      pendingJumpRef.current = null;
      cancelOlderRef.current();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    cancelRecordingRef.current();
    searchControllerRef.current?.abort();
    searchControllerRef.current = null;
    jumpTokenRef.current += 1;
    pendingJumpRef.current = null;
    cancelOlderRef.current();

    setDraft('');
    setDraftError('');
    setSummaryDismissed(false);
    setAiSummaryOpen(false);
    setSummaryPreset('24h');
    setCustomStart(toDatetimeLocalValue(new Date(Date.now() - 24 * 60 * 60 * 1000)));
    setCustomEnd(toDatetimeLocalValue(new Date(Date.now() + 60_000)));
    setSummaryLimit(100);
    setRangeValidationError('');
    setFetchedGroup(null);
    setMembersOpen(false);
    setAddMembersOpen(false);
    setSearchOpen(false);
    setSearchQuery('');
    setSearchSubmittedQuery('');
    setSearchResults([]);
    setSearchHasMore(false);
    setSearchHasSearched(false);
    setSearchLoading(false);
    setSearchPaging(false);
    setSearchError('');
    setSearchJumpNotice('');
    setSearchJumping(false);
    setHighlightedMessageId(null);

    firstScroll.current = true;
    nearBottom.current = true;
    forceScroll.current = false;
    olderScroll.current = null;

    return () => {
      clearRangeSummary();
    };
  }, [conversation.id, clearRangeSummary]);

  useEffect(() => {
    setSummaryDismissed(false);
  }, [summary]);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  const highlightMessage = useCallback((messageId: string) => {
    setHighlightedMessageId(messageId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMessageId(current => (current === messageId ? null : current));
      highlightTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    if (historyLoading || !area.current) return;
    const pendingJump = pendingJumpRef.current;
    if (pendingJump) {
      const target = [...area.current.querySelectorAll<HTMLElement>('[data-message-id]')].find(
        element => element.getAttribute('data-message-id') === pendingJump.id,
      );
      if (target) {
        pendingJumpRef.current = null;
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        highlightMessage(pendingJump.id);
      }
      return;
    }
    if (olderScroll.current && !paging) {
      const position = olderScroll.current;
      area.current.scrollTop = position.top + area.current.scrollHeight - position.height;
      olderScroll.current = null;
      return;
    }
    if (olderScroll.current) return;
    if (firstScroll.current || nearBottom.current || forceScroll.current) {
      area.current.scrollTop = area.current.scrollHeight;
    }
    firstScroll.current = false;
    forceScroll.current = false;
  }, [messages, pending, historyLoading, paging, highlightMessage]);

  useEffect(() => {
    if (summary && !summaryDismissed && summaryCard.current && area.current) {
      area.current.scrollTop +=
        summaryCard.current.getBoundingClientRect().top -
        area.current.getBoundingClientRect().top -
        12;
    }
  }, [summary, summaryDismissed]);

  function submitDraft(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!draft.trim()) {
      setDraftError('Nhập tin nhắn trước khi gửi.');
      draftInput.current?.focus();
      return;
    }
    if (draftLength > 4000) {
      setDraftError('Tin nhắn chỉ được tối đa 4.000 ký tự.');
      draftInput.current?.focus();
      return;
    }
    if (!sendText(draft)) {
      setDraftError('Chưa thể gửi tin lúc này. Nội dung được giữ lại để bạn thử lại.');
      return;
    }
    forceScroll.current = true;
    setDraft('');
    setDraftError('');
    draftInput.current?.focus();
  }

  function onDraftKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submitDraft();
    }
  }

  function showOlder() {
    if (paging || historyLoading || !hasMore || olderScroll.current || messages.length === 0) {
      return;
    }
    if (area.current) {
      olderScroll.current = { height: area.current.scrollHeight, top: area.current.scrollTop };
    }
    loadOlder();
  }

  async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    clearUploadError();
    setDraftError('');

    const isAudio =
      /^audio\/(webm|ogg|mp4|mpeg|mp3|wav|wave|x-wav|x-m4a)/i.test(file.type) ||
      /\.(wav|webm|ogg)$/i.test(file.name);
    const kind: AttachmentKind = isAudio ? 'audio' : 'file';
    const maxBytes = kind === 'audio' ? MAX_AUDIO_BYTES : MAX_FILE_BYTES;

    if (file.size === 0) {
      setDraftError('Không thể gửi tệp trống (0 byte).');
      return;
    }
    if (file.size > maxBytes) {
      setDraftError(
        kind === 'audio'
          ? 'Bản ghi âm vượt quá giới hạn 10 MB.'
          : 'Tệp đính kèm vượt quá giới hạn 25 MB.',
      );
      return;
    }

    const ok = await sendAttachment(kind, file, file.name);
    if (ok && mountedRef.current) {
      forceScroll.current = true;
    }
  }

  async function startRecording() {
    if (recording || startingRecording || uploading || connection.status !== 'connected') return;

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setDraftError('Trình duyệt không hỗ trợ thu âm trực tiếp.');
      return;
    }

    clearUploadError();
    setDraftError('');
    setStartingRecording(true);
    const sessionId = ++recordingSessionRef.current;
    const startedConversationId = conversation.id;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (mountedRef.current && recordingSessionRef.current === sessionId) {
        setStartingRecording(false);
        setDraftError('Không thể truy cập micro. Hãy cấp quyền micro cho trình duyệt.');
      }
      return;
    }

    if (
      !mountedRef.current ||
      recordingSessionRef.current !== sessionId ||
      activeConversationIdRef.current !== startedConversationId
    ) {
      stopMediaTracks(stream);
      return;
    }

    const candidateMimes = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ];
    const supportedMime =
      typeof MediaRecorder.isTypeSupported === 'function'
        ? candidateMimes.find(mime => MediaRecorder.isTypeSupported(mime))
        : undefined;

    let recorder: MediaRecorder;
    try {
      recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream);
    } catch {
      stopMediaTracks(stream);
      setStartingRecording(false);
      setDraftError('Trình duyệt không hỗ trợ thu âm trực tiếp.');
      return;
    }

    recordingChunksRef.current = [];
    recordingActionRef.current = null;
    recordingElapsedRef.current = 0;
    mediaStreamRef.current = stream;
    mediaRecorderRef.current = recorder;

    let finalized = false;
    const finishSend = async () => {
      if (finalized) return;
      finalized = true;
      const chunks = recordingChunksRef.current;
      recordingChunksRef.current = [];
      if (!mountedRef.current || activeConversationIdRef.current !== startedConversationId) return;

      const actualMime =
        recorder.mimeType ||
        supportedMime ||
        chunks.find(chunk => chunk.type)?.type ||
        'audio/webm';
      const blob = new Blob(chunks, { type: actualMime });
      if (blob.size === 0) {
        setDraftError('Bản ghi âm trống. Vui lòng thử thu âm lại.');
        return;
      }

      const ext = audioExtensionForMime(actualMime);
      const ok = await sendAttachmentRef.current('audio', blob, `ghi-am-${Date.now()}.${ext}`);
      if (ok && mountedRef.current && activeConversationIdRef.current === startedConversationId) {
        forceScroll.current = true;
      }
    };

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        recordingChunksRef.current.push(event.data);
      }
    };

    recorder.onerror = () => {
      clearRecordingTimer();
      stopMediaTracks(stream);
      if (mediaRecorderRef.current === recorder) mediaRecorderRef.current = null;
      if (mediaStreamRef.current === stream) mediaStreamRef.current = null;
      recordingChunksRef.current = [];
      recordingActionRef.current = null;
      recordingElapsedRef.current = 0;
      if (mountedRef.current) {
        setStartingRecording(false);
        setRecording(false);
        setRecordingSeconds(0);
        setDraftError('Không thể tiếp tục thu âm. Vui lòng thử lại.');
      }
    };

    recorder.onstop = () => {
      clearRecordingTimer();
      stopMediaTracks(stream);
      if (mediaRecorderRef.current === recorder) mediaRecorderRef.current = null;
      if (mediaStreamRef.current === stream) mediaStreamRef.current = null;
      const action = recordingActionRef.current;
      recordingActionRef.current = null;
      if (action === 'send') {
        void finishSend();
      } else {
        recordingChunksRef.current = [];
      }
    };

    try {
      recorder.start();
    } catch {
      stopMediaTracks(stream);
      mediaRecorderRef.current = null;
      mediaStreamRef.current = null;
      recordingChunksRef.current = [];
      setStartingRecording(false);
      setDraftError('Không thể bắt đầu thu âm. Vui lòng thử lại.');
      return;
    }

    setStartingRecording(false);
    setRecordingSeconds(0);
    setRecording(true);

    clearRecordingTimer();
    recordingTimerRef.current = window.setInterval(() => {
      recordingElapsedRef.current += 1;
      const elapsed = recordingElapsedRef.current;
      setRecordingSeconds(elapsed);
      if (elapsed >= MAX_RECORDING_SECONDS) {
        sendRecordingRef.current();
      }
    }, 1000);
  }

  async function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = searchQuery.trim();
    const codePointLength = [...trimmed].length;

    setSearchJumpNotice('');
    if (codePointLength === 0) {
      setSearchError('Nhập từ khóa để tìm kiếm tin nhắn.');
      searchInputRef.current?.focus();
      return;
    }
    if (codePointLength > 200) {
      setSearchError('Từ khóa tìm kiếm tối đa 200 ký tự.');
      searchInputRef.current?.focus();
      return;
    }
    if (!accessToken) {
      setSearchError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    searchControllerRef.current?.abort();
    const controller = new AbortController();
    searchControllerRef.current = controller;
    setSearchLoading(true);
    setSearchPaging(false);
    setSearchError('');

    try {
      const page = await api.searchMessages(accessToken, conversation.id, {
        q: trimmed,
        limit: 30,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setSearchSubmittedQuery(trimmed);
      setSearchResults(page.items);
      setSearchHasMore(page.has_more && page.items.length > 0);
      setSearchHasSearched(true);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setSearchError(errorMessage(cause));
      }
    } finally {
      if (searchControllerRef.current === controller) {
        searchControllerRef.current = null;
        if (!controller.signal.aborted) {
          setSearchLoading(false);
        }
      }
    }
  }

  async function loadOlderSearch() {
    if (
      !accessToken ||
      !searchHasMore ||
      searchPaging ||
      searchLoading ||
      searchResults.length === 0 ||
      !searchSubmittedQuery
    ) {
      return;
    }

    const minSeq = Math.min(...searchResults.map(item => item.seq));
    searchControllerRef.current?.abort();
    const controller = new AbortController();
    searchControllerRef.current = controller;
    setSearchPaging(true);
    setSearchError('');

    try {
      const page = await api.searchMessages(accessToken, conversation.id, {
        q: searchSubmittedQuery,
        limit: 30,
        before_seq: minSeq,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const older = page.items.filter(item => item.seq < minSeq);
      setSearchResults(previous => {
        const existing = new Set(previous.map(item => item.id));
        return [...previous, ...older.filter(item => !existing.has(item.id))];
      });
      setSearchHasMore(page.has_more && older.length > 0);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setSearchError(errorMessage(cause));
      }
    } finally {
      if (searchControllerRef.current === controller) {
        searchControllerRef.current = null;
        if (!controller.signal.aborted) {
          setSearchPaging(false);
        }
      }
    }
  }

  function closeSearch() {
    searchControllerRef.current?.abort();
    searchControllerRef.current = null;
    jumpTokenRef.current += 1;
    pendingJumpRef.current = null;
    cancelOlder();
    setSearchLoading(false);
    setSearchPaging(false);
    setSearchJumping(false);
    setSearchJumpNotice('');
    setSearchOpen(false);
  }

  async function jumpToMessage(item: Message) {
    setSearchJumpNotice('');
    const container = area.current;
    if (!container) return;

    const findTarget = () =>
      [...container.querySelectorAll<HTMLElement>('[data-message-id]')].find(
        element => element.getAttribute('data-message-id') === item.id,
      );

    const existingTarget = findTarget();
    if (existingTarget) {
      jumpTokenRef.current += 1;
      pendingJumpRef.current = null;
      setSearchJumping(false);
      existingTarget.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      highlightMessage(item.id);
      return;
    }

    const token = ++jumpTokenRef.current;
    pendingJumpRef.current = { id: item.id, token };
    nearBottom.current = false;
    firstScroll.current = false;
    olderScroll.current = null;
    setSearchJumping(true);

    const outcome = await loadUntilMessage(item.id, item.seq);
    if (!mountedRef.current || jumpTokenRef.current !== token) {
      return;
    }

    setSearchJumping(false);
    if (outcome === 'found') {
      if (pendingJumpRef.current?.token === token) {
        const renderedTarget = findTarget();
        if (renderedTarget) {
          pendingJumpRef.current = null;
          renderedTarget.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          highlightMessage(item.id);
        }
      }
      return;
    }

    if (pendingJumpRef.current?.token === token) {
      pendingJumpRef.current = null;
    }
    if (outcome === 'not_found') {
      setSearchJumpNotice('Không tìm thấy tin nhắn này trong lịch sử cuộc trò chuyện.');
    } else if (outcome === 'error') {
      setSearchJumpNotice('Chưa thể tải lịch sử cũ hơn để chuyển tới tin nhắn.');
    }
  }

  function submitRangeSummary(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (rangeSummaryLoading) return;
    setRangeValidationError('');

    let range: SummaryRange;
    if (summaryPreset === 'custom') {
      if (!customStart || !customEnd) {
        setRangeValidationError('Vui lòng chọn đầy đủ thời điểm bắt đầu và kết thúc.');
        return;
      }
      const startDate = new Date(customStart);
      const endDate = new Date(customEnd);
      if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
        setRangeValidationError('Khoảng thời gian chưa hợp lệ.');
        return;
      }
      if (startDate.getTime() >= endDate.getTime()) {
        setRangeValidationError('Thời điểm bắt đầu phải nhỏ hơn thời điểm kết thúc.');
        return;
      }
      range = {
        start_at: startDate.toISOString(),
        end_before: endDate.toISOString(),
        limit: summaryLimit,
      };
    } else {
      range = {
        ...buildPresetRange(summaryPreset),
        limit: summaryLimit,
      };
    }

    void summarizeRange(range);
  }

  return (
    <div className="conversation-panel" data-testid="conversation-panel">
      <header className="chat-heading">
        <button
          type="button"
          className="icon-button mobile-back"
          aria-label="Quay lại danh sách trò chuyện"
          onClick={onBack}
        >
          <Icon name="back" />
        </button>
        <PersonAvatar name={name} />
        <div className="chat-heading-title">
          <h2>{conversation.type === 'direct' ? <UserNameTag username={conversation.peer.username} /> : name}</h2>
          <p>
            {conversation.type === 'direct'
              ? `@${conversation.peer.username} · Trò chuyện riêng`
              : `${memberTotal} thành viên`}
          </p>
        </div>
        <div className="chat-heading-actions">
          {canSummarize && (
            <button
              type="button"
              className="chat-summary-button"
              aria-label="Tóm tắt tin chưa đọc"
              disabled={readLoading || summaryLoading}
              onClick={triggerUnreadSummary}
            >
              <Icon name="sparkles" size={16} />
              <span>{summaryLoading ? 'Đang tóm tắt…' : `Tóm tắt (${unreadCount})`}</span>
            </button>
          )}
          <button
            type="button"
            className={`chat-ai-summary-toggle ${aiSummaryOpen ? 'active' : ''}`}
            aria-label="Tóm tắt đoạn chat với AI"
            aria-expanded={aiSummaryOpen}
            data-testid="toggle-ai-summary"
            title="Tóm tắt đoạn chat theo khoảng thời gian bằng AI"
            onClick={() => setAiSummaryOpen(v => !v)}
          >
            <Icon name="sparkles" size={16} />
            <span>Tóm tắt AI</span>
          </button>
          <button
            type="button"
            className={`chat-tts-toggle ${ttsEnabled ? 'active' : ''}`}
            aria-label="Đọc tin nhắn mới (TTS)"
            aria-pressed={ttsEnabled}
            data-testid="tts-toggle"
            title={
              ttsEnabled
                ? 'Đang bật tự động đọc tin nhắn từ đối phương (nhấn để tắt)'
                : 'Bật tự động đọc tin chưa đọc & tin mới từ đối phương (không tự đọc tin của bạn)'
            }
            onClick={toggleTts}
          >
            <Icon name="volume" size={16} />
            <span>{ttsEnabled ? 'Đang tự đọc' : 'Tự đọc tin'}</span>
          </button>
          <button
            type="button"
            className={`icon-button ${searchOpen ? 'active' : ''}`}
            aria-label="Tìm kiếm trong cuộc trò chuyện"
            aria-expanded={searchOpen}
            data-testid="toggle-message-search"
            title="Tìm kiếm trong cuộc trò chuyện"
            onClick={() => setSearchOpen(value => !value)}
          >
            <Icon name="search" size={19} />
          </button>
          {conversation.type === 'group' && (
            <>
              <button
                type="button"
                className="icon-button"
                aria-label="Thêm bạn vào nhóm"
                data-testid="open-add-group-members"
                title="Thêm bạn bè vào nhóm"
                onClick={() => setAddMembersOpen(true)}
              >
                <Icon name="userPlus" size={19} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Xem thành viên nhóm"
                data-testid="open-group-members"
                title="Xem thành viên nhóm"
                onClick={() => setMembersOpen(true)}
              >
                <Icon name="users" size={19} />
              </button>
            </>
          )}
        </div>
      </header>

      <div className={`chat-connection-bar connection-${connection.status}`}>
        <span className="chat-connection-label" role="status">
          {connectionBusy ? (
            <span className="spinner" />
          ) : (
            <Icon name={connection.status === 'connected' ? 'check' : 'info'} size={16} />
          )}
          {connectionLabels[connection.status]}
        </span>
        {canReconnect && (
          <button type="button" className="text-button chat-reconnect" onClick={reconnect}>
            Kết nối lại
          </button>
        )}
      </div>

      {aiSummaryOpen && (
        <section
          className="chat-ai-summary-panel"
          role="region"
          aria-label="Tóm tắt đoạn chat bằng AI"
          data-testid="ai-summary-panel"
        >
          <div className="chat-ai-summary-inner">
            <div className="chat-ai-summary-header">
              <span className="chat-ai-summary-title">
                <Icon name="sparkles" size={16} />
                <span>Tóm tắt đoạn chat bằng AI</span>
              </span>
            </div>

            <form className="chat-ai-summary-form" onSubmit={submitRangeSummary} noValidate>
              <div className="ai-summary-presets" role="group" aria-label="Chọn khoảng thời gian tóm tắt">
                {SUMMARY_PRESETS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ai-summary-preset ${summaryPreset === item.id ? 'active' : ''}`}
                    aria-pressed={summaryPreset === item.id}
                    disabled={rangeSummaryLoading}
                    onClick={() => {
                      if (item.id === 'custom' && summaryPreset !== 'custom') {
                        setCustomStart(toDatetimeLocalValue(new Date(Date.now() - 24 * 60 * 60 * 1000)));
                        setCustomEnd(toDatetimeLocalValue(new Date(Date.now() + 60_000)));
                      }
                      setSummaryPreset(item.id);
                      setRangeValidationError('');
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {summaryPreset === 'custom' && (
                <div className="ai-summary-custom-range">
                  <div className="ai-summary-field">
                    <label htmlFor={`ai-summary-start-${conversation.id}`}>Từ thời điểm</label>
                    <input
                      id={`ai-summary-start-${conversation.id}`}
                      type="datetime-local"
                      aria-label="Từ thời điểm"
                      value={customStart}
                      disabled={rangeSummaryLoading}
                      onChange={event => {
                        setCustomStart(event.target.value);
                        if (rangeValidationError) setRangeValidationError('');
                      }}
                    />
                  </div>
                  <div className="ai-summary-field">
                    <label htmlFor={`ai-summary-end-${conversation.id}`}>Đến thời điểm</label>
                    <input
                      id={`ai-summary-end-${conversation.id}`}
                      type="datetime-local"
                      aria-label="Đến thời điểm"
                      value={customEnd}
                      disabled={rangeSummaryLoading}
                      onChange={event => {
                        setCustomEnd(event.target.value);
                        if (rangeValidationError) setRangeValidationError('');
                      }}
                    />
                  </div>
                </div>
              )}

              <div className="ai-summary-controls">
                <label className="ai-summary-limit">
                  <span>Số tin tối đa</span>
                  <select
                    aria-label="Số tin nhắn tối đa"
                    value={summaryLimit}
                    disabled={rangeSummaryLoading}
                    onChange={event => setSummaryLimit(Number(event.target.value))}
                  >
                    <option value={30}>30 tin nhắn</option>
                    <option value={50}>50 tin nhắn</option>
                    <option value={100}>100 tin nhắn</option>
                  </select>
                </label>

                <div className="ai-summary-actions">
                  <button
                    type="submit"
                    className="ai-summary-submit"
                    data-testid="submit-ai-summary"
                    disabled={rangeSummaryLoading}
                  >
                    <Icon name="sparkles" size={15} />
                    <span>{rangeSummaryLoading ? 'Đang tóm tắt…' : 'Tóm tắt bằng AI'}</span>
                  </button>
                  <button
                    type="button"
                    className="ai-summary-close"
                    onClick={() => setAiSummaryOpen(false)}
                  >
                    Đóng
                  </button>
                </div>
              </div>

              {rangeValidationError && (
                <p className="field-error ai-summary-validation-error" role="alert">
                  {rangeValidationError}
                </p>
              )}
            </form>

            {rangeSummaryLoading && (
              <div className="ai-summary-status" role="status">
                <span className="spinner" aria-hidden="true" />
                <span>Đang tóm tắt đoạn chat bằng mô hình AI (Ollama)…</span>
                <button
                  type="button"
                  className="text-button ai-summary-cancel"
                  onClick={cancelRangeSummary}
                >
                  Hủy
                </button>
              </div>
            )}

            {rangeSummaryError && !rangeSummaryLoading && (
              <div className="notice error-notice ai-summary-error" role="alert">
                <Icon name="alert" size={18} />
                <div>
                  <span>{rangeSummaryError}</span>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => submitRangeSummary()}
                  >
                    Thử lại
                  </button>
                </div>
              </div>
            )}

            {rangeSummary && !rangeSummaryLoading && (
              <div className="ai-summary-result" data-testid="ai-summary-result">
                {rangeSummary.status === 'ready' && rangeSummary.summary ? (
                  <>
                    <p className="chat-summary-text">{rangeSummary.summary}</p>
                    <p className="ai-summary-meta">
                      Dựa trên {rangeSummary.source_count} tin nhắn văn bản.
                      {rangeSummary.omitted_count > 0 && (
                        <> ({rangeSummary.omitted_count} tin cũ hơn nằm ngoài giới hạn)</>
                      )}
                    </p>
                  </>
                ) : (
                  <p className="chat-summary-empty">
                    Không có tin nhắn văn bản nào trong khoảng thời gian đã chọn.
                  </p>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {searchOpen && (
        <section className="chat-search-panel" role="search" aria-label="Tìm kiếm tin nhắn">
          <form className="chat-search-form" onSubmit={submitSearch} noValidate>
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Từ khóa tìm kiếm tin nhắn"
              placeholder="Tìm tin nhắn tiếng Việt trong hội thoại…"
              maxLength={200}
              value={searchQuery}
              onChange={event => {
                setSearchQuery(event.target.value);
                if (searchError) setSearchError('');
              }}
            />
            <button
              type="submit"
              className="chat-search-submit"
              data-testid="submit-message-search"
              disabled={searchLoading}
            >
              {searchLoading ? 'Đang tìm…' : 'Tìm'}
            </button>
            <button
              type="button"
              className="chat-search-close"
              aria-label="Đóng tìm kiếm tin nhắn"
              onClick={closeSearch}
            >
              Đóng
            </button>
          </form>

          {searchError && (
            <p className="field-error chat-search-error" role="alert">
              {searchError}
            </p>
          )}

          {searchLoading && (
            <div className="chat-search-status" role="status">
              <span className="spinner" aria-hidden="true" />
              <span>Đang tìm kiếm tin nhắn…</span>
            </div>
          )}

          {!searchLoading && searchHasSearched && searchResults.length === 0 && !searchError && (
            <p className="chat-search-empty">Không tìm thấy tin nhắn phù hợp.</p>
          )}

          {!searchLoading && searchResults.length > 0 && (
            <div className="chat-search-results-wrap">
              <ul className="chat-search-results" data-testid="message-search-results">
                {searchResults.map(item => {
                  const preview =
                    item.content.type === 'text'
                      ? item.content.text
                      : item.content.attachment.file_name;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="chat-search-item"
                        data-testid="message-search-item"
                        onClick={() => {
                          void jumpToMessage(item);
                        }}
                      >
                        <div className="chat-search-item-meta">
                          <strong>{item.sender.username}</strong>
                          <span>
                            {formatSearchTime(item.created_at)} · #{item.seq}
                          </span>
                        </div>
                        <p className="chat-search-item-text">{preview}</p>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {searchHasMore && (
                <button
                  type="button"
                  className="text-button chat-search-more"
                  disabled={searchPaging}
                  onClick={() => {
                    void loadOlderSearch();
                  }}
                >
                  {searchPaging ? 'Đang tải thêm…' : 'Xem kết quả cũ hơn'}
                </button>
              )}
              {searchJumping && (
                <div className="chat-search-status" role="status">
                  <span className="spinner" aria-hidden="true" />
                  <span>Đang tải lịch sử cũ để chuyển tới tin nhắn…</span>
                </div>
              )}
              {searchJumpNotice && (
                <p className="chat-search-jump-notice" role="status">
                  {searchJumpNotice}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {connection.error && (
        <div className="chat-connection-error" role="alert">
          {connection.error}
        </div>
      )}
      {readError && (
        <div className="chat-tool-error">
          <ChatError
            message={readError}
            retry={reloadHistory}
            retryLabel="Tải lại trạng thái đọc"
          />
        </div>
      )}

      <div
        ref={area}
        className="message-area"
        aria-busy={historyLoading}
        onScroll={() => {
          const el = area.current;
          if (!el) return;
          nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
          if (!firstScroll.current && !historyLoading && !paging && hasMore && el.scrollTop <= 48) {
            showOlder();
          }
        }}
      >
        <div className="conversation-intro">
          <span>
            <Icon name="chat" size={21} />
          </span>
          <p>Nơi những câu chuyện bắt đầu.</p>
        </div>

        {summaryLoading && (
          <div className="chat-summary-loading" role="status">
            <span className="spinner" />
            Đang tóm tắt những tin bạn chưa đọc…
          </div>
        )}
        {summaryError && (
          <ChatError message={summaryError} retry={triggerUnreadSummary} retryLabel="Thử tóm tắt lại" />
        )}
        {summary && !summaryDismissed && (
          <section ref={summaryCard} className="chat-summary" aria-label="Tóm tắt tin chưa đọc">
            <header>
              <span>
                <Icon name="sparkles" size={19} />
                Tóm tắt tin chưa đọc
              </span>
              <div className="chat-summary-header-meta">
                <span className="chat-summary-count">{summary.source_count} tin</span>
                <button
                  type="button"
                  className="icon-button chat-summary-close"
                  aria-label="Đóng bản tóm tắt"
                  onClick={() => {
                    setSummaryDismissed(true);
                    dismissUnread();
                  }}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
            </header>
            {summary.status === 'ready' && summary.summary ? (
              <>
                <p className="chat-summary-text">{summary.summary}</p>
                <div className="chat-summary-source">
                  Dựa trên {summary.source_count} tin
                  {summary.source_from_seq !== null && summary.source_to_seq !== null
                    ? `, từ tin ${summary.source_from_seq} đến tin ${summary.source_to_seq}`
                    : ''}
                  . Phạm vi đến tin {summary.snapshot_seq} tại thời điểm tóm tắt.
                </div>
                {summary.omitted_count > 0 && (
                  <p className="chat-summary-omitted">
                    {summary.omitted_count} tin cũ hơn chưa được đưa vào bản tóm tắt này.
                  </p>
                )}
              </>
            ) : (
              <p className="chat-summary-empty">Không có tin văn bản chưa đọc để tóm tắt.</p>
            )}
          </section>
        )}

        {historyLoading && (
          <div className="history-status" role="status">
            <span className="spinner" />
            Đang tải tin nhắn…
          </div>
        )}
        {historyError && <ChatError message={historyError} retry={reloadHistory} />}
        {!historyLoading && hasMore && (
          <button type="button" className="history-load" disabled={paging} onClick={showOlder}>
            {paging ? 'Đang tải tin cũ…' : 'Xem tin nhắn trước đó'}
          </button>
        )}
        {!historyLoading && !historyError && messages.length === 0 && pending.length === 0 && (
          <div className="empty-conversation">
            <Icon name="smile" size={45} />
            <h3>Chưa có tin nhắn nào</h3>
            <p>Một lời chào có thể bắt đầu một câu chuyện.</p>
          </div>
        )}

        <div className="message-list" role="list" aria-label="Lịch sử tin nhắn">
          {!historyLoading &&
            messages.map((message, index) => {
              const own = message.sender.id === user.id;
              const isUnreadSection = unreadStartIndex !== -1 && index >= unreadStartIndex && !own;
              const canClickUnreadRow = isUnreadSection && !summary && !summaryLoading && !readLoading;
              const isLatestMessage = index === messages.length - 1 && pending.length === 0;
              const date = new Date(message.created_at);
              const validDate = !Number.isNaN(date.getTime());
              const day = validDate
                ? date.toLocaleDateString('vi-VN', {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })
                : '';
              const previousDate = index ? new Date(messages[index - 1].created_at).toDateString() : '';

              return (
                <div key={message.id} role="listitem">
                  {index === unreadStartIndex && (
                    <div className="unread-divider-wrap">
                      <button
                        type="button"
                        className="unread-divider"
                        data-testid="unread-divider"
                        aria-label={`Tóm tắt ${unreadCount} tin nhắn chưa đọc`}
                        disabled={readLoading || summaryLoading}
                        onClick={triggerUnreadSummary}
                      >
                        <Icon name="sparkles" size={14} />
                        <span>
                          {summaryLoading
                            ? 'Đang tóm tắt tin chưa đọc…'
                            : `Đoạn chưa đọc (${unreadCount} tin) · Nhấn để tóm tắt`}
                        </span>
                      </button>
                    </div>
                  )}
                  {validDate && date.toDateString() !== previousDate && (
                    <div className="date-divider">
                      <span>{day}</span>
                    </div>
                  )}
                  <div
                    className={`message-row ${own ? 'message-own' : 'message-received'} ${
                      isUnreadSection ? 'message-unread' : ''
                    } ${canClickUnreadRow ? 'message-unread-clickable' : ''} ${
                      highlightedMessageId === message.id ? 'message-highlighted' : ''
                    }`}
                    data-testid="message"
                    data-message-id={message.id}
                    data-own={String(own)}
                    data-unread={isUnreadSection ? 'true' : undefined}
                    title={canClickUnreadRow ? 'Nhấn vào đoạn chưa đọc để tóm tắt bằng AI' : undefined}
                    onClick={canClickUnreadRow ? handleUnreadRowClick : undefined}
                    aria-label={`Tin nhắn của ${own ? 'bạn' : message.sender.username}`}
                  >
                    {!own && <PersonAvatar name={message.sender.username} />}
                    <div className="message-bubble">
                      {!own && <span className="message-sender"><UserNameTag username={message.sender.username} /></span>}
                      {message.content.type === 'text' ? (
                        <p>{message.content.text}</p>
                      ) : (
                        <AttachmentMessage
                          accessToken={accessToken ?? ''}
                          conversationId={conversation.id}
                          attachment={message.content.attachment}
                          kind={message.content.type}
                          registerAudioElement={registerAudioElement}
                        />
                      )}
                      <div className="message-meta">
                        <span>{own ? 'Bạn' : <UserNameTag username={message.sender.username} />}</span>
                        {validDate && (
                          <time dateTime={message.created_at}>
                            {date.toLocaleTimeString('vi-VN', {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </time>
                        )}
                      </div>
                    </div>
                  </div>
                  {isLatestMessage && (() => {
                    const isReceiptRead = own
                      ? peerLastReadSeq >= message.seq
                      : Boolean(readState && readState.last_read_seq >= message.seq);
                    return (
                      <div
                        className={`message-receipt ${
                          own ? 'message-receipt-own' : 'message-receipt-received'
                        } ${isReceiptRead ? 'message-receipt-read' : ''}`}
                        data-testid="message-receipt"
                      >
                        <Icon name={isReceiptRead ? 'doubleCheck' : 'check'} size={13} />
                        <span>{isReceiptRead ? 'Đã đọc' : 'Đã nhận'}</span>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
        </div>

        <div className="message-list chat-pending-list" role="list" aria-label="Tin nhắn đang gửi">
          {pending.map(message => {
            const pendingText =
              message.content?.type === 'audio'
                ? 'Tin nhắn thoại'
                : message.content?.type === 'file'
                  ? `Tệp đính kèm: ${message.text}`
                  : message.text;
            return (
              <div
                key={message.clientMessageId}
                className={`message-row message-own chat-pending-${message.status}`}
                data-testid="pending-message"
                data-status={message.status}
                role="listitem"
                aria-label="Tin nhắn đang gửi của bạn"
              >
                <div className="message-bubble">
                  <p>{pendingText}</p>
                  <div className="message-meta">
                    <span>{message.status === 'failed' ? 'Chưa gửi được' : 'Đang gửi…'}</span>
                    {message.status === 'sending' && <span className="spinner" />}
                  </div>
                  {message.status === 'failed' && (
                    <>
                      <p className="chat-pending-error" role="alert">
                        {message.error || 'Kết nối chưa ổn định. Hãy thử gửi lại tin nhắn.'}
                      </p>
                      {message.retryable !== false && (
                        <button
                          type="button"
                          className="text-button chat-pending-retry"
                          aria-label="Gửi lại tin nhắn"
                          disabled={
                            connection.status !== 'connected' ||
                            connection.conversationId !== conversation.id
                          }
                          onClick={() => retryMessage(message.clientMessageId)}
                        >
                          Gửi lại
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div ref={bottom} />
      </div>

      <form className="chat-composer" onSubmit={submitDraft} noValidate>
        <input
          ref={fileInputRef}
          type="file"
          className="chat-visually-hidden"
          data-testid="file-upload-input"
          onChange={event => {
            void onFileSelected(event);
          }}
        />

        {uploadError && (
          <div className="notice error-notice chat-upload-error" role="alert">
            <Icon name="alert" size={18} />
            <span>{uploadError}</span>
            <button
              type="button"
              className="icon-button chat-upload-error-close"
              aria-label="Đóng thông báo lỗi tải tệp"
              onClick={clearUploadError}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        )}

        {uploading && (
          <div className="chat-uploading-status" role="status" data-testid="uploading-indicator">
            <span className="spinner" aria-hidden="true" />
            <span>Đang tải tệp lên…</span>
          </div>
        )}

        {recording && (
          <div className="voice-recording-bar" data-testid="voice-recording-bar" role="status">
            <div className="voice-recording-info">
              <span className="recording-dot" aria-hidden="true" />
              <span>Đang thu âm</span>
              <time className="recording-timer">{formatRecordingClock(recordingSeconds)}</time>
            </div>
            <div className="voice-recording-actions">
              <button
                type="button"
                className="secondary-button recording-cancel-button"
                aria-label="Hủy thu âm"
                data-testid="cancel-recording-button"
                onClick={cancelRecording}
              >
                Hủy
              </button>
              <button
                type="button"
                className="primary-button recording-send-button"
                aria-label="Dừng và gửi bản ghi âm"
                data-testid="send-recording-button"
                onClick={sendRecording}
              >
                Gửi ghi âm
              </button>
            </div>
          </div>
        )}

        <div
          className={`chat-composer-input ${
            draftError || draftLength > 4000 ? 'chat-composer-invalid' : ''
          }`}
        >
          <button
            type="button"
            className="icon-button composer-tool-button"
            aria-label="Đính kèm tệp"
            data-testid="attach-file-button"
            title="Đính kèm tệp hoặc âm thanh"
            disabled={uploading || recording || connection.status !== 'connected'}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="paperclip" size={20} />
          </button>
          <button
            type="button"
            className={`icon-button composer-tool-button ${recording ? 'recording-active' : ''}`}
            aria-label="Thu âm tin nhắn thoại"
            data-testid="voice-record-button"
            title="Thu âm tin nhắn thoại"
            disabled={
              uploading || recording || startingRecording || connection.status !== 'connected'
            }
            onClick={() => {
              void startRecording();
            }}
          >
            <Icon name="mic" size={20} />
          </button>
          <label className="chat-visually-hidden" htmlFor={`message-draft-${conversation.id}`}>
            Tin nhắn
          </label>
          <textarea
            ref={draftInput}
            id={`message-draft-${conversation.id}`}
            name="message"
            rows={2}
            placeholder="Viết một tin nhắn…"
            value={draft}
            aria-invalid={!!draftError || draftLength > 4000}
            aria-describedby={draftError ? 'message-draft-error' : 'message-draft-hint'}
            onChange={event => {
              setDraft(event.target.value);
              setDraftError(
                [...event.target.value].length > 4000
                  ? 'Tin nhắn chỉ được tối đa 4.000 ký tự.'
                  : '',
              );
            }}
            onKeyDown={onDraftKey}
          />
          <button
            type="submit"
            className="chat-send-button"
            aria-label="Gửi tin nhắn"
            disabled={!draft.trim() || draftLength > 4000}
          >
            <Icon name="plane" size={21} />
            <span>Gửi</span>
          </button>
        </div>
        <div className="chat-composer-meta">
          <span id="message-draft-hint">Enter để gửi · Shift + Enter để xuống dòng</span>
          <span className={draftLength > 4000 ? 'chat-character-limit' : ''}>
            {draftLength.toLocaleString('vi-VN')} / 4.000
          </span>
        </div>
        {draftError && (
          <p id="message-draft-error" className="field-error" role="alert">
            {draftError}
          </p>
        )}
      </form>

      {membersOpen && activeGroupInfo && (
        <GroupMembersDialog
          accessToken={accessToken ?? ''}
          conversation={activeGroupInfo}
          currentUser={user}
          onGroupLoaded={group => {
            setFetchedGroup(group);
            onConversationUpdated?.(group);
          }}
          onOpenAddMembers={() => setAddMembersOpen(true)}
          onClose={() => setMembersOpen(false)}
        />
      )}
      {addMembersOpen && activeGroupInfo && (
        <AddGroupMembersDialog
          accessToken={accessToken ?? ''}
          conversation={activeGroupInfo}
          currentUser={user}
          onAdded={group => {
            setFetchedGroup(group);
            onConversationUpdated?.(group);
          }}
          onClose={() => setAddMembersOpen(false)}
        />
      )}
    </div>
  );
}
