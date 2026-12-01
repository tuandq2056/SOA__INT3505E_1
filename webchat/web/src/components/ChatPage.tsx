import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { Conversation, Message, PublicUser } from '../lib/api';
import { Brand } from './Brand';
import { Icon } from './Icon';
import { FriendsPanel } from './FriendsPanel';

function conversationName(conversation: Conversation) {
  return conversation.type === 'direct' ? conversation.peer.username : conversation.name;
}

function Avatar({ name, large = false }: { name: string; large?: boolean }) {
  const hue = [...name].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 6;
  return <span className={`avatar avatar-color-${hue} ${large ? 'avatar-large' : ''}`} aria-hidden="true">{[...name][0]?.toLocaleUpperCase('vi') ?? '?'}</span>;
}

function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="notice error-notice" role="alert"><Icon name="alert" size={20} /><div><span>{message}</span>{retry && <button className="text-button" onClick={retry}>Thử lại</button>}</div></div>;
}

function ProfileDialog({ user, onClose, onLogout }: { user: PublicUser; onClose: () => void; onLogout: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="profile-dialog" aria-labelledby="profile-heading" onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button className="icon-button dialog-close" aria-label="Đóng thông tin tài khoản" onClick={onClose}><Icon name="close" /></button>
    <Avatar name={user.username} large /><h2 id="profile-heading">Tài khoản của bạn</h2><p className="profile-username">@{user.username}</p><div className="profile-detail"><Icon name="user" /><span>Tên đăng nhập<strong>{user.username}</strong></span></div><button className="secondary-button logout-profile" onClick={onLogout}><Icon name="logout" size={19} />Đăng xuất</button>
  </dialog>;
}

export function ChatPage() {
  const { user, accessToken, logout } = useAuth();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [listRevision, setListRevision] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [workspaceView, setWorkspaceView] = useState<'messages' | 'friends'>('messages');
  const [messages, setMessages] = useState<Message[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyRevision, setHistoryRevision] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [paging, setPaging] = useState(false);
  const [pagingList, setPagingList] = useState(false);
  const listRequest = useRef<AbortController | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const openedConversations = useRef(new Map<string, Conversation>());
  const scrollToEnd = useRef(true);
  const bottom = useRef<HTMLDivElement>(null);
  const selected = conversations.find(conversation => conversation.id === selectedId);

  function openFriendConversation(conversation: Conversation) {
    openedConversations.current.set(conversation.id, conversation);
    setConversations(previous => [conversation, ...previous.filter(item => item.id !== conversation.id)]);
    setSelectedId(conversation.id);
    setWorkspaceView('messages');
    setMobileOpen(true);
  }

  useEffect(() => {
    if (!accessToken) return;
    const controller = new AbortController();
    listRequest.current?.abort(); listRequest.current = controller;
    setListLoading(true); setListError(''); setPagingList(false);
    void api.listConversations(accessToken, { limit: 30, signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      const items = [...page.items];
      for (const conversation of openedConversations.current.values()) {
        if (!items.some(item => item.id === conversation.id)) items.unshift(conversation);
      }
      setConversations(items); setCursor(page.next_cursor);
      setSelectedId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id ?? null);
    }).catch(cause => { if (!isAbortError(cause) && !controller.signal.aborted) setListError(errorMessage(cause)); }).finally(() => { if (!controller.signal.aborted) setListLoading(false); });
    return () => controller.abort();
  }, [accessToken, listRevision]);

  useEffect(() => {
    if (!accessToken || !selectedId) return;
    const controller = new AbortController();
    historyRequest.current?.abort(); historyRequest.current = controller;
    setMessages([]); setHistoryLoading(true); setHistoryError(''); setHasMore(false); setPaging(false);
    scrollToEnd.current = true;
    void api.listMessages(accessToken, selectedId, { limit: 30, signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      setMessages([...page.items].sort((a, b) => a.seq - b.seq)); setHasMore(page.has_more);
    }).catch(cause => { if (!isAbortError(cause) && !controller.signal.aborted) setHistoryError(errorMessage(cause)); }).finally(() => { if (!controller.signal.aborted) setHistoryLoading(false); });
    return () => controller.abort();
  }, [accessToken, selectedId, historyRevision]);

  useEffect(() => {
    if (messages.length && scrollToEnd.current) { bottom.current?.scrollIntoView({ block: 'end' }); scrollToEnd.current = false; }
  }, [messages]);

  async function loadMoreConversations() {
    if (!accessToken || !cursor || pagingList || listLoading) return;
    const controller = listRequest.current;
    if (!controller || controller.signal.aborted) return;
    setPagingList(true); setListError('');
    try {
      const page = await api.listConversations(accessToken, { cursor, limit: 30, signal: controller.signal });
      if (controller.signal.aborted) return;
      setConversations(previous => [...new Map([...previous, ...page.items].map(item => [item.id, item])).values()]);
      setCursor(page.next_cursor === cursor ? null : page.next_cursor);
    } catch (cause) { if (!controller.signal.aborted && !isAbortError(cause)) setListError(errorMessage(cause)); }
    finally { if (!controller.signal.aborted) setPagingList(false); }
  }

  async function loadOlder() {
    if (!accessToken || !selectedId || !messages.length || paging || historyLoading) return;
    const controller = historyRequest.current;
    if (!controller || controller.signal.aborted) return;
    const before = Math.min(...messages.map(message => message.seq));
    setPaging(true); setHistoryError('');
    try {
      const page = await api.listMessages(accessToken, selectedId, { before_seq: before, limit: 30, signal: controller.signal });
      if (controller.signal.aborted) return;
      const older = page.items.filter(message => message.seq < before);
      setMessages(previous => [...new Map([...older, ...previous].map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq));
      setHasMore(page.has_more && older.length > 0);
    } catch (cause) { if (!controller.signal.aborted && !isAbortError(cause)) setHistoryError(errorMessage(cause)); }
    finally { if (!controller.signal.aborted) setPaging(false); }
  }

  if (!user) return null;
  const filtered = conversations.filter(conversation => conversationName(conversation).toLocaleLowerCase('vi').includes(search.trim().toLocaleLowerCase('vi')));
  return <main className={`chat-app ${mobileOpen || workspaceView === 'friends' ? 'chat-mobile-open' : ''}`}>
    <nav className="nav-rail" aria-label="Điều hướng chính"><Brand compact /><div className="nav-rail-main"><button className={`rail-button ${workspaceView === 'messages' ? 'active' : ''}`} aria-label="Tin nhắn" aria-current={workspaceView === 'messages' ? 'page' : undefined} onClick={() => { setWorkspaceView('messages'); setMobileOpen(false); }}><Icon name="chat" size={25} /><span>Tin nhắn</span></button><button className={`rail-button ${workspaceView === 'friends' ? 'active' : ''}`} aria-label="Bạn bè" aria-current={workspaceView === 'friends' ? 'page' : undefined} onClick={() => setWorkspaceView('friends')}><Icon name="users" size={25} /><span>Bạn bè</span></button></div><div className="nav-rail-bottom"><button className="rail-button" aria-label="Tài khoản của bạn" onClick={() => setProfileOpen(true)}><Avatar name={user.username} /></button><button className="rail-button" aria-label="Đăng xuất" onClick={logout}><Icon name="logout" /></button></div></nav>
    <aside className="chat-sidebar" aria-label="Danh sách trò chuyện">
      <header className="sidebar-heading"><div><span className="eyebrow">KHÔNG GIAN CỦA BẠN</span><h1>Tin nhắn<span className="title-dot">.</span></h1></div><button className="icon-button" aria-label="Tải lại danh sách trò chuyện" disabled={listLoading} onClick={() => setListRevision(value => value + 1)}><Icon name="refresh" className={listLoading ? 'rotating' : undefined} /></button></header>
      <label className="conversation-search"><Icon name="search" size={20} /><input type="search" placeholder="Tìm cuộc trò chuyện" aria-label="Tìm cuộc trò chuyện" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <div className="conversation-section-label">Tất cả cuộc trò chuyện <span>{conversations.length}</span></div>
      <div className="conversation-list" aria-busy={listLoading}>
        {listLoading && <div className="list-skeleton" role="status" aria-label="Đang tải cuộc trò chuyện"><i /><i /><i /></div>}
        {listError && <ErrorNotice message={listError} retry={() => setListRevision(value => value + 1)} />}
        {!listLoading && filtered.map(conversation => <button key={conversation.id} className={`conversation-item ${workspaceView === 'messages' && selectedId === conversation.id ? 'selected' : ''}`} aria-pressed={workspaceView === 'messages' && selectedId === conversation.id} onClick={() => { setSelectedId(conversation.id); setWorkspaceView('messages'); setMobileOpen(true); }}><Avatar name={conversationName(conversation)} /><span className="conversation-copy"><strong>{conversationName(conversation)}</strong><span>{conversation.type === 'direct' ? 'Cuộc trò chuyện riêng' : `${conversation.member_count} thành viên`}</span></span><Icon name="chat" size={17} /></button>)}
        {!listLoading && !listError && !filtered.length && <div className="sidebar-empty"><Icon name={search ? 'search' : 'chat'} size={30} /><strong>{search ? 'Chưa tìm thấy cuộc trò chuyện' : 'Những câu chuyện đang chờ bạn'}</strong><p>{search ? 'Thử tìm bằng một tên khác nhé.' : 'Các cuộc trò chuyện của bạn sẽ xuất hiện tại đây.'}</p></div>}
        {!listLoading && cursor && <button className="text-button load-conversations" disabled={pagingList} onClick={loadMoreConversations}>{pagingList ? 'Đang tải…' : 'Xem thêm cuộc trò chuyện'}</button>}
      </div>
      <button className="sidebar-account" onClick={() => setProfileOpen(true)}><Avatar name={user.username} /><span><strong>{user.username}</strong><span>Tài khoản của bạn</span></span><Icon name="user" size={19} /></button>
    </aside>
    <section className="chat-panel" aria-label={workspaceView === 'friends' ? 'Bạn bè' : selected ? `Cuộc trò chuyện với ${conversationName(selected)}` : 'Cuộc trò chuyện'}>
      {workspaceView === 'friends' ? <>
        <div className="friends-back-bar"><button className="text-button" aria-label="Quay lại danh sách trò chuyện" onClick={() => { setWorkspaceView('messages'); setMobileOpen(false); }}><Icon name="back" size={19} />Tin nhắn</button></div>
        <FriendsPanel onOpenConversation={openFriendConversation} />
      </> : selected ? <>
        <header className="chat-heading"><button className="icon-button mobile-back" aria-label="Quay lại danh sách trò chuyện" onClick={() => setMobileOpen(false)}><Icon name="back" /></button><Avatar name={conversationName(selected)} /><div><h2>{conversationName(selected)}</h2><p>{selected.type === 'direct' ? `@${selected.peer.username} · Trò chuyện riêng` : `${selected.member_count} thành viên`}</p></div><button className="icon-button chat-refresh" aria-label="Tải lại lịch sử tin nhắn" disabled={historyLoading} onClick={() => setHistoryRevision(value => value + 1)}><Icon name="refresh" className={historyLoading ? 'rotating' : undefined} /></button></header>
        <div className="message-area" aria-busy={historyLoading}>
          <div className="conversation-intro"><span><Icon name="chat" size={21} /></span><p>Nơi những câu chuyện bắt đầu.</p></div>
          {historyLoading && <div className="history-status" role="status"><span className="spinner" />Đang tải tin nhắn…</div>}
          {historyError && <ErrorNotice message={historyError} retry={() => setHistoryRevision(value => value + 1)} />}
          {!historyLoading && hasMore && <button className="history-load" disabled={paging} onClick={loadOlder}>{paging ? 'Đang tải…' : 'Xem tin nhắn trước đó'}</button>}
          {!historyLoading && !historyError && messages.length === 0 && <div className="empty-conversation"><Icon name="smile" size={45} /><h3>Chưa có tin nhắn nào</h3><p>Một lời chào có thể bắt đầu một câu chuyện.</p></div>}
          <div className="message-list" role="list" aria-label="Lịch sử tin nhắn">
            {!historyLoading && messages.map((message, index) => {
              const own = message.sender.id === user.id;
              const date = new Date(message.created_at);
              const validDate = !Number.isNaN(date.getTime());
              const day = validDate ? date.toLocaleDateString('vi-VN', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
              const previousDate = index ? new Date(messages[index - 1].created_at).toDateString() : '';
              return <div key={message.id} role="listitem">
                {validDate && date.toDateString() !== previousDate && <div className="date-divider"><span>{day}</span></div>}
                <div className={`message-row ${own ? 'message-own' : 'message-received'}`} data-testid="message" data-own={String(own)} aria-label={`Tin nhắn của ${own ? 'bạn' : message.sender.username}`}>
                  {!own && <Avatar name={message.sender.username} />}
                  <div className="message-bubble">{!own && <span className="message-sender">{message.sender.username}</span>}<p>{message.content.type === 'text' ? message.content.text : `${message.content.type === 'audio' ? 'Bản ghi âm' : 'Tệp đính kèm'}: ${message.content.attachment.file_name}`}</p><div className="message-meta"><span>{own ? 'Bạn' : message.sender.username}</span>{validDate && <time dateTime={message.created_at}>{date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</time>}{own && <Icon name="check" size={14} />}</div></div>
                </div>
              </div>;
            })}
          </div>
          <div ref={bottom} />
        </div>
        <footer className="history-footer"><Icon name="chat" size={21} /><span>Bạn đang xem lịch sử trò chuyện</span><span className="history-footer-dot">·</span><span>{messages.length} tin nhắn đã tải</span></footer>
      </> : <div className="chat-welcome"><span className="chat-welcome-plane"><Icon name="plane" size={58} /></span><span className="eyebrow">CÙNG NHAU, GẦN HƠN</span><h2>Mỗi lời chào,<br />một kết nối mới.</h2><p>Chọn một cuộc trò chuyện để xem những<br />câu chuyện của bạn.</p></div>}
    </section>
    {profileOpen && <ProfileDialog user={user} onClose={() => setProfileOpen(false)} onLogout={logout} />}
  </main>;
}
