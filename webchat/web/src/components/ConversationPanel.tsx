import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { Conversation, PublicUser } from '../lib/api';
import type { ConnectionState } from '../chat/realtime';
import { useConversationChat } from '../chat/useConversationChat';
import { Icon } from './Icon';
import '../chat.css';

const connectionLabels: Record<ConnectionState['status'], string> = {
  connecting: 'Đang kết nối…',
  authenticating: 'Đang xác thực kết nối…',
  syncing: 'Đang đồng bộ tin nhắn…',
  connected: 'Đã kết nối',
  reconnecting: 'Đang kết nối lại…',
  offline: 'Kết nối đã gián đoạn',
  error: 'Chưa thể kết nối',
};

function PersonAvatar({ name }: { name: string }) {
  const color = [...name].reduce((sum, character) => sum + character.codePointAt(0)!, 0) % 6;
  return <span className={`avatar avatar-color-${color}`} aria-hidden="true">{[...name][0]?.toLocaleUpperCase('vi') ?? '?'}</span>;
}

function ChatError({ message, retry, retryLabel = 'Thử lại' }: { message: string; retry?: () => void; retryLabel?: string }) {
  return <div className="notice error-notice conversation-error" role="alert">
    <Icon name="alert" size={19} /><div><span>{message}</span>{retry && <button type="button" className="text-button" onClick={retry}>{retryLabel}</button>}</div>
  </div>;
}

export function ConversationPanel({ conversation, user, onBack }: {
  conversation: Conversation;
  user: PublicUser;
  onBack: () => void;
}) {
  const {
    messages, historyLoading, historyError, hasMore, paging, loadOlder, reloadHistory,
    connection, pending, sendText, retryMessage, reconnect,
    readState, readLoading, readError,
    summary, summaryLoading, summaryError, summarizeUnread,
  } = useConversationChat(conversation);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState('');
  const [summaryDismissed, setSummaryDismissed] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const summaryCard = useRef<HTMLElement>(null);
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const firstScroll = useRef(true);
  const nearBottom = useRef(true);
  const forceScroll = useRef(false);
  const olderScroll = useRef<{ height: number; top: number } | null>(null);
  const name = conversation.type === 'direct' ? conversation.peer.username : conversation.name;
  const draftLength = [...draft].length;
  const unreadCount = readState?.unread_text_count ?? 0;
  const canSummarize = unreadCount > 0;
  const connectionBusy = ['connecting', 'authenticating', 'syncing', 'reconnecting'].includes(connection.status);
  const canReconnect = ['offline', 'error', 'reconnecting'].includes(connection.status);

  useEffect(() => {
    setDraft(''); setDraftError(''); setSummaryDismissed(false);
    firstScroll.current = true; nearBottom.current = true; forceScroll.current = false; olderScroll.current = null;
  }, [conversation.id]);

  useEffect(() => {
    setSummaryDismissed(false);
  }, [summary]);

  useEffect(() => {
    if (historyLoading || !area.current) return;
    if (olderScroll.current && !paging) {
      const position = olderScroll.current;
      area.current.scrollTop = position.top + area.current.scrollHeight - position.height;
      olderScroll.current = null;
      return;
    }
    if (olderScroll.current) return;
    if (firstScroll.current || nearBottom.current || forceScroll.current) area.current.scrollTop = area.current.scrollHeight;
    firstScroll.current = false;
    forceScroll.current = false;
  }, [messages, pending, historyLoading, paging]);

  useEffect(() => {
    if (summary && !summaryDismissed && summaryCard.current && area.current) {
      area.current.scrollTop += summaryCard.current.getBoundingClientRect().top - area.current.getBoundingClientRect().top - 12;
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
    setDraft(''); setDraftError('');
    draftInput.current?.focus();
  }

  function onDraftKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submitDraft();
    }
  }

  function showOlder() {
    if (paging || historyLoading || !hasMore || olderScroll.current || messages.length === 0) return;
    if (area.current) olderScroll.current = { height: area.current.scrollHeight, top: area.current.scrollTop };
    loadOlder();
  }

  return <div className="conversation-panel" data-testid="conversation-panel">
    <header className="chat-heading">
      <button type="button" className="icon-button mobile-back" aria-label="Quay lại danh sách trò chuyện" onClick={onBack}><Icon name="back" /></button>
      <PersonAvatar name={name} />
      <div><h2>{name}</h2><p>{conversation.type === 'direct' ? `@${conversation.peer.username} · Trò chuyện riêng` : `${conversation.member_count} thành viên`}</p></div>
      {canSummarize && (
        <button type="button" className="chat-summary-button" aria-label="Tóm tắt tin chưa đọc" disabled={readLoading || summaryLoading} onClick={summarizeUnread}>
          <Icon name="sparkles" size={16} />
          <span>{summaryLoading ? 'Đang tóm tắt…' : `Tóm tắt (${unreadCount})`}</span>
        </button>
      )}
      <button type="button" className="icon-button chat-refresh" aria-label="Tải lại lịch sử tin nhắn" disabled={historyLoading} onClick={reloadHistory}><Icon name="refresh" className={historyLoading ? 'rotating' : undefined} /></button>
    </header>

    <div className={`chat-connection-bar connection-${connection.status}`}>
      <span className="chat-connection-label" role="status">{connectionBusy ? <span className="spinner" /> : <Icon name={connection.status === 'connected' ? 'check' : 'info'} size={16} />}{connectionLabels[connection.status]}</span>
      {canReconnect && <button type="button" className="text-button chat-reconnect" onClick={reconnect}>Kết nối lại</button>}
    </div>
    {connection.error && <div className="chat-connection-error" role="alert">{connection.error}</div>}
    {readError && <div className="chat-tool-error"><ChatError message={readError} retry={reloadHistory} retryLabel="Tải lại trạng thái đọc" /></div>}

    <div ref={area} className="message-area" aria-busy={historyLoading} onScroll={() => {
      const el = area.current;
      if (!el) return;
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
      if (!firstScroll.current && !historyLoading && !paging && hasMore && el.scrollTop <= 48) {
        showOlder();
      }
    }}>
      <div className="conversation-intro"><span><Icon name="chat" size={21} /></span><p>Nơi những câu chuyện bắt đầu.</p></div>
      {summaryLoading && <div className="chat-summary-loading" role="status"><span className="spinner" />Đang tóm tắt những tin bạn chưa đọc…</div>}
      {summaryError && <ChatError message={summaryError} retry={summarizeUnread} retryLabel="Thử tóm tắt lại" />}
      {summary && !summaryDismissed && <section ref={summaryCard} className="chat-summary" aria-label="Tóm tắt tin chưa đọc">
        <header>
          <span><Icon name="sparkles" size={19} />Tóm tắt tin chưa đọc</span>
          <div className="chat-summary-header-meta">
            <span className="chat-summary-count">{summary.source_count} tin</span>
            <button type="button" className="icon-button chat-summary-close" aria-label="Đóng bản tóm tắt" onClick={() => setSummaryDismissed(true)}><Icon name="close" size={16} /></button>
          </div>
        </header>
        {summary.status === 'ready' && summary.summary ? <>
          <p className="chat-summary-text">{summary.summary}</p>
          <div className="chat-summary-source">Dựa trên {summary.source_count} tin{summary.source_from_seq !== null && summary.source_to_seq !== null ? `, từ tin ${summary.source_from_seq} đến tin ${summary.source_to_seq}` : ''}. Phạm vi đến tin {summary.snapshot_seq} tại thời điểm tóm tắt.</div>
          {summary.omitted_count > 0 && <p className="chat-summary-omitted">{summary.omitted_count} tin cũ hơn chưa được đưa vào bản tóm tắt này.</p>}
        </> : <p className="chat-summary-empty">Không có tin văn bản chưa đọc để tóm tắt.</p>}
      </section>}

      {historyLoading && <div className="history-status" role="status"><span className="spinner" />Đang tải tin nhắn…</div>}
      {historyError && <ChatError message={historyError} retry={reloadHistory} />}
      {!historyLoading && hasMore && <button type="button" className="history-load" disabled={paging} onClick={showOlder}>{paging ? 'Đang tải tin cũ…' : 'Xem tin nhắn trước đó'}</button>}
      {!historyLoading && !historyError && messages.length === 0 && pending.length === 0 && <div className="empty-conversation"><Icon name="smile" size={45} /><h3>Chưa có tin nhắn nào</h3><p>Một lời chào có thể bắt đầu một câu chuyện.</p></div>}
      <div className="message-list" role="list" aria-label="Lịch sử tin nhắn">
        {!historyLoading && messages.map((message, index) => {
          const own = message.sender.id === user.id;
          const isLatestMessage = index === messages.length - 1 && pending.length === 0;
          const date = new Date(message.created_at);
          const validDate = !Number.isNaN(date.getTime());
          const day = validDate ? date.toLocaleDateString('vi-VN', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
          const previousDate = index ? new Date(messages[index - 1].created_at).toDateString() : '';
          return <div key={message.id} role="listitem">
            {validDate && date.toDateString() !== previousDate && <div className="date-divider"><span>{day}</span></div>}
            <div className={`message-row ${own ? 'message-own' : 'message-received'}`} data-testid="message" data-own={String(own)} aria-label={`Tin nhắn của ${own ? 'bạn' : message.sender.username}`}>
              {!own && <PersonAvatar name={message.sender.username} />}
              <div className="message-bubble">
                {!own && <span className="message-sender">{message.sender.username}</span>}
                <p>{message.content.type === 'text' ? message.content.text : `${message.content.type === 'audio' ? 'Bản ghi âm' : 'Tệp đính kèm'}: ${message.content.attachment.file_name}`}</p>
                <div className="message-meta"><span>{own ? 'Bạn' : message.sender.username}</span>{validDate && <time dateTime={message.created_at}>{date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</time>}</div>
              </div>
            </div>
            {isLatestMessage && (
              <div className={`message-receipt ${own ? 'message-receipt-own' : 'message-receipt-received'}`} data-testid="message-receipt">
                <Icon name="check" size={13} />
                <span>Đã nhận</span>
              </div>
            )}
          </div>;
        })}
      </div>
      <div className="message-list chat-pending-list" role="list" aria-label="Tin nhắn đang gửi">
        {pending.map(message => <div key={message.clientMessageId} className={`message-row message-own chat-pending-${message.status}`} data-testid="pending-message" data-status={message.status} role="listitem" aria-label="Tin nhắn đang gửi của bạn">
          <div className="message-bubble"><p>{message.text}</p><div className="message-meta"><span>{message.status === 'failed' ? 'Chưa gửi được' : 'Đang gửi…'}</span>{message.status === 'sending' && <span className="spinner" />}</div>
            {message.status === 'failed' && <><p className="chat-pending-error" role="alert">{message.error || 'Kết nối chưa ổn định. Hãy thử gửi lại tin nhắn.'}</p>{message.retryable !== false && <button type="button" className="text-button chat-pending-retry" aria-label="Gửi lại tin nhắn" disabled={connection.status !== 'connected' || connection.conversationId !== conversation.id} onClick={() => retryMessage(message.clientMessageId)}>Gửi lại</button>}</>}
          </div>
        </div>)}
      </div>
      <div ref={bottom} />
    </div>

    <form className="chat-composer" onSubmit={submitDraft} noValidate>
      <div className={`chat-composer-input ${draftError || draftLength > 4000 ? 'chat-composer-invalid' : ''}`}>
        <label className="chat-visually-hidden" htmlFor={`message-draft-${conversation.id}`}>Tin nhắn</label>
        <textarea
          ref={draftInput}
          id={`message-draft-${conversation.id}`}
          name="message"
          rows={2}
          placeholder="Viết một tin nhắn…"
          value={draft}
          aria-invalid={!!draftError || draftLength > 4000}
          aria-describedby={draftError ? 'message-draft-error' : 'message-draft-hint'}
          onChange={event => { setDraft(event.target.value); setDraftError([...event.target.value].length > 4000 ? 'Tin nhắn chỉ được tối đa 4.000 ký tự.' : ''); }}
          onKeyDown={onDraftKey}
        />
        <button type="submit" className="chat-send-button" aria-label="Gửi tin nhắn" disabled={!draft.trim() || draftLength > 4000}><Icon name="plane" size={21} /><span>Gửi</span></button>
      </div>
      <div className="chat-composer-meta"><span id="message-draft-hint">Enter để gửi · Shift + Enter để xuống dòng</span><span className={draftLength > 4000 ? 'chat-character-limit' : ''}>{draftLength.toLocaleString('vi-VN')} / 4.000</span></div>
      {draftError && <p id="message-draft-error" className="field-error" role="alert">{draftError}</p>}
    </form>
  </div>;
}
