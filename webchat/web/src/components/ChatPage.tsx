import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { Conversation, PublicUser } from '../lib/api';
import { Brand } from './Brand';
import { Icon } from './Icon';
import { FriendsPanel } from './FriendsPanel';
import { ConversationPanel } from './ConversationPanel';
import { ChatRuntimeProvider } from '../chat/useConversationChat';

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

function ChatWorkspace() {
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
  const [pagingList, setPagingList] = useState(false);
  const listRequest = useRef<AbortController | null>(null);
  const openedConversations = useRef(new Map<string, Conversation>());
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
      </> : selected ? <ConversationPanel key={selected.id} conversation={selected} user={user} onBack={() => setMobileOpen(false)} /> : <div className="chat-welcome"><span className="chat-welcome-plane"><Icon name="plane" size={58} /></span><span className="eyebrow">CÙNG NHAU, GẦN HƠN</span><h2>Mỗi lời chào,<br />một kết nối mới.</h2><p>Chọn một cuộc trò chuyện để xem những<br />câu chuyện của bạn.</p></div>}
    </section>
    {profileOpen && <ProfileDialog user={user} onClose={() => setProfileOpen(false)} onLogout={logout} />}
  </main>;
}

export function ChatPage() {
  const { accessToken } = useAuth();
  return <ChatRuntimeProvider key={accessToken}><ChatWorkspace /></ChatRuntimeProvider>;
}
