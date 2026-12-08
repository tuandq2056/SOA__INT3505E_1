import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { Conversation, PublicUser, PublicUserV2 } from '../lib/api';
import { Brand } from './Brand';
import { Icon } from './Icon';
import { FriendsPanel } from './FriendsPanel';
import { ConversationPanel } from './ConversationPanel';
import { CreateGroupDialog } from './CreateGroupDialog';
import { countUnreadMessages } from '../chat/messageState';
import { ChatRuntimeProvider, useChatRuntime } from '../chat/useConversationChat';
import { matchesUserQuery, UserNameTag } from './UserIdentity';

function conversationName(conversation: Conversation) {
  return conversation.type === 'direct' ? conversation.peer.username : conversation.name;
}

function sameConversation(a: Conversation, b: Conversation): boolean {
  if (a.id !== b.id || a.type !== b.type || a.created_at !== b.created_at) return false;
  if (a.type === 'direct' && b.type === 'direct') {
    return a.peer.id === b.peer.id && a.peer.username === b.peer.username;
  }
  if (a.type === 'group' && b.type === 'group') {
    return a.name === b.name && a.member_count === b.member_count;
  }
  return false;
}

function sameConversations(a: Conversation[], b: Conversation[]): boolean {
  return a.length === b.length && a.every((item, index) => sameConversation(item, b[index]));
}

function mergeConversations(
  previous: Conversation[],
  incomingItems: Conversation[],
  opened: Map<string, Conversation>,
): Conversation[] {
  const items = [...incomingItems];
  const seen = new Set(items.map(item => item.id));
  for (const conversation of opened.values()) {
    if (!seen.has(conversation.id)) {
      items.unshift(conversation);
      seen.add(conversation.id);
    }
  }
  for (const conversation of previous) {
    if (!seen.has(conversation.id)) {
      items.push(conversation);
      seen.add(conversation.id);
    }
  }
  return items;
}

function Avatar({ name, large = false }: { name: string; large?: boolean }) {
  const hue = [...name].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 6;
  return <span className={`avatar avatar-color-${hue} ${large ? 'avatar-large' : ''}`} aria-hidden="true">{[...name][0]?.toLocaleUpperCase('vi') ?? '?'}</span>;
}

function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="notice error-notice" role="alert"><Icon name="alert" size={20} /><div><span>{message}</span>{retry && <button className="text-button" onClick={retry}>Thử lại</button>}</div></div>;
}

function ProfileDialog({
  user,
  profile,
  onSaveDisplayName,
  onClose,
  onLogout,
}: {
  user: PublicUser;
  profile: PublicUserV2 | null;
  onSaveDisplayName: (displayName: string) => Promise<PublicUserV2>;
  onClose: () => void;
  onLogout: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const currentDisplayName = profile?.display_name || user.username;
  const [draftName, setDraftName] = useState(currentDisplayName);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [savedNotice, setSavedNotice] = useState('');

  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => { setDraftName(currentDisplayName); }, [currentDisplayName]);

  async function saveName(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const cleaned = draftName.trim();
    if (!cleaned || [...cleaned].length > 64) {
      setSaveError('Tên hiển thị cần có 1–64 ký tự.');
      setSavedNotice('');
      return;
    }
    setSaving(true);
    setSaveError('');
    setSavedNotice('');
    try {
      await onSaveDisplayName(cleaned);
      setSavedNotice('Đã cập nhật tên hiển thị.');
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : 'Không thể cập nhật tên hiển thị.');
    } finally {
      setSaving(false);
    }
  }

  return <dialog ref={ref} className="profile-dialog" aria-labelledby="profile-heading" onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <button className="icon-button dialog-close" aria-label="Đóng thông tin tài khoản" onClick={onClose}><Icon name="close" /></button>
    <Avatar name={currentDisplayName} large />
    <h2 id="profile-heading">{currentDisplayName}</h2>
    <p className="profile-username">@{user.username}</p>
    <form className="profile-edit-form" onSubmit={saveName}>
      <label className="profile-edit-label" htmlFor="profile-display-name">Tên hiển thị</label>
      <div className="profile-edit-row">
        <input
          id="profile-display-name"
          name="display_name"
          maxLength={64}
          value={draftName}
          onChange={event => { setDraftName(event.target.value); setSaveError(''); setSavedNotice(''); }}
          disabled={saving}
          placeholder="Nhập tên hiển thị"
        />
        <button className="primary-button profile-save-button" type="submit" disabled={saving || draftName.trim() === currentDisplayName}>
          {saving ? 'Đang lưu…' : 'Lưu'}
        </button>
      </div>
      {saveError && <p className="field-error profile-feedback" role="alert">{saveError}</p>}
      {savedNotice && <p className="profile-saved" role="status">{savedNotice}</p>}
    </form>
    <div className="profile-detail"><Icon name="user" /><span>User ID (định danh duy nhất)<strong className="profile-userid">{user.id}</strong></span></div>
    <button className="secondary-button logout-profile" onClick={onLogout}><Icon name="logout" size={19} />Đăng xuất</button>
  </dialog>;
}

function ChatWorkspace() {
  const { user, profile, accessToken, setProfile, updateDisplayName, logout } = useAuth();
  const runtime = useChatRuntime();
  const { ensureConversations } = runtime;
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [listRevision, setListRevision] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [workspaceView, setWorkspaceView] = useState<'messages' | 'friends'>('messages');
  const [pagingList, setPagingList] = useState(false);
  const [incomingCount, setIncomingCount] = useState(0);
  const listRequest = useRef<AbortController | null>(null);
  const silentListController = useRef<AbortController | null>(null);
  const listLoadingRef = useRef(true);
  listLoadingRef.current = listLoading;
  const incomingEpoch = useRef(0);
  const openedConversations = useRef(new Map<string, Conversation>());
  const selected = conversations.find(conversation => conversation.id === selectedId);
  const currentUserId = user?.id;

  const registerConversation = useCallback((conversation: Conversation) => {
    openedConversations.current.set(conversation.id, conversation);
    setConversations(previous => [conversation, ...previous.filter(item => item.id !== conversation.id)]);
    setSelectedId(previous => previous ?? conversation.id);
  }, []);

  const handleIncomingCountChange = useCallback((count: number) => {
    incomingEpoch.current += 1;
    setIncomingCount(count);
  }, []);

  function openFriendConversation(conversation: Conversation) {
    openedConversations.current.set(conversation.id, conversation);
    setConversations(previous => [conversation, ...previous.filter(item => item.id !== conversation.id)]);
    setSelectedId(conversation.id);
    setWorkspaceView('messages');
    setMobileOpen(true);
  }

  useEffect(() => {
    if (!accessToken) return;
    silentListController.current?.abort();
    silentListController.current = null;
    const controller = new AbortController();
    void api.getMeV2(accessToken, controller.signal)
      .then(v2 => { if (!controller.signal.aborted) setProfile(v2); })
      .catch(() => {});
    return () => controller.abort();
  }, [accessToken, setProfile]);

  useEffect(() => {
    if (!accessToken) return;
    const controller = new AbortController();
    listRequest.current?.abort(); listRequest.current = controller;
    listLoadingRef.current = true;
    setListLoading(true); setListError(''); setPagingList(false);
    void api.listConversations(accessToken, { limit: 30, signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      const items = [...page.items];
      for (const conversation of openedConversations.current.values()) {
        if (!items.some(item => item.id === conversation.id)) items.unshift(conversation);
      }
      setConversations(items); setCursor(page.next_cursor);
      setSelectedId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id ?? null);
    }).catch(cause => { if (!isAbortError(cause) && !controller.signal.aborted) setListError(errorMessage(cause)); }).finally(() => { if (!controller.signal.aborted) { listLoadingRef.current = false; setListLoading(false); } });
    return () => controller.abort();
  }, [accessToken, listRevision]);

  useEffect(() => {
    if (conversations.length > 0) {
      ensureConversations(conversations.map(conversation => conversation.id));
    }
  }, [conversations, ensureConversations]);

  useEffect(() => {
    if (!accessToken) return;
    let active = true;

    const pollConversations = () => {
      if (!active || document.hidden || listLoadingRef.current || silentListController.current) return;
      const controller = new AbortController();
      silentListController.current = controller;
      void api.listConversations(accessToken, { limit: 30, signal: controller.signal })
        .then(page => {
          if (!active || controller.signal.aborted) return;
          setListError(previous => (previous ? '' : previous));
          setConversations(previous => {
            const merged = mergeConversations(previous, page.items, openedConversations.current);
            return sameConversations(previous, merged) ? previous : merged;
          });
          const newestId = page.items[0]?.id ?? openedConversations.current.values().next().value?.id ?? null;
          if (newestId) {
            setSelectedId(previous => previous ?? newestId);
          }
        })
        .catch(() => {
          // Silently ignore background polling errors so the conversation sidebar never flickers.
        })
        .finally(() => {
          if (silentListController.current === controller) {
            silentListController.current = null;
          }
        });
    };

    const interval = window.setInterval(pollConversations, 2_500);
    window.addEventListener('focus', pollConversations);
    document.addEventListener('visibilitychange', pollConversations);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', pollConversations);
      document.removeEventListener('visibilitychange', pollConversations);
      silentListController.current?.abort();
      silentListController.current = null;
    };
  }, [accessToken]);

  useEffect(() => {
    if (!accessToken || !currentUserId) {
      setIncomingCount(0);
      return;
    }
    let active = true;
    let inFlight: AbortController | null = null;

    const pollIncoming = (force = false) => {
      if (!active || (!force && document.hidden) || inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      const epoch = incomingEpoch.current;
      void api.listFriendRequests(accessToken, {
        direction: 'incoming',
        status: 'pending',
        limit: 30,
        signal: controller.signal,
      })
        .then(page => {
          if (!active || controller.signal.aborted || incomingEpoch.current !== epoch) return;
          const validCount = page.items.filter(
            request => request.status === 'pending' && request.recipient.id === currentUserId && request.sender.id !== currentUserId,
          ).length;
          setIncomingCount(validCount);
        })
        .catch(() => {
          // Silently ignore background polling errors.
        })
        .finally(() => {
          if (inFlight === controller) {
            inFlight = null;
          }
        });
    };

    pollIncoming(true);
    const onFocusOrVisible = () => pollIncoming(false);
    const interval = window.setInterval(() => pollIncoming(false), 3_000);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      inFlight?.abort();
      inFlight = null;
    };
  }, [accessToken, currentUserId]);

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
  const selfDisplayName = profile?.display_name || user.username;
  const totalUnreadMessages = conversations.reduce((sum, conversation) => {
    if (workspaceView === 'messages' && selectedId === conversation.id) return sum;
    return sum + countUnreadMessages(runtime.conversations[conversation.id], user.id);
  }, 0);
  const lastActivity = (conversation: Conversation) =>
    Date.parse(runtime.conversations[conversation.id]?.messages.at(-1)?.created_at ?? conversation.created_at) || 0;
  const filtered = conversations
    .filter(conversation => (
      conversation.type === 'direct'
        ? matchesUserQuery(conversation.peer.username, search)
        : conversation.name.toLocaleLowerCase('vi').includes(search.trim().toLocaleLowerCase('vi'))
    ))
    .sort((a, b) => lastActivity(b) - lastActivity(a));
  return <main className={`chat-app ${mobileOpen || workspaceView === 'friends' ? 'chat-mobile-open' : ''}`}>
    <nav className="nav-rail" aria-label="Điều hướng chính"><Brand compact /><div className="nav-rail-main"><button className={`rail-button ${workspaceView === 'messages' ? 'active' : ''}`} aria-label="Tin nhắn" aria-current={workspaceView === 'messages' ? 'page' : undefined} onClick={() => { setWorkspaceView('messages'); setMobileOpen(false); }}><Icon name="chat" size={25} /><span>Tin nhắn</span>{totalUnreadMessages > 0 && <span className="nav-badge" data-testid="nav-messages-badge" aria-hidden="true">{totalUnreadMessages > 99 ? '99+' : totalUnreadMessages}</span>}</button><button className={`rail-button ${workspaceView === 'friends' ? 'active' : ''}`} aria-label="Bạn bè" aria-current={workspaceView === 'friends' ? 'page' : undefined} onClick={() => setWorkspaceView('friends')}><Icon name="users" size={25} /><span>Bạn bè</span>{incomingCount > 0 && <span className="nav-badge" data-testid="nav-friends-badge" aria-hidden="true">{incomingCount > 99 ? '99+' : incomingCount}</span>}</button></div><div className="nav-rail-bottom"><button className="rail-button" aria-label="Tài khoản của bạn" onClick={() => setProfileOpen(true)}><Avatar name={selfDisplayName} /></button><button className="rail-button" aria-label="Đăng xuất" onClick={logout}><Icon name="logout" /></button></div></nav>
    <aside className="chat-sidebar" aria-label="Danh sách trò chuyện">
      <header className="sidebar-heading">
        <div>
          <span className="eyebrow">KHÔNG GIAN CỦA BẠN</span>
          <h1>Tin nhắn<span className="title-dot">.</span></h1>
        </div>
        <div className="sidebar-heading-actions">
          <button
            type="button"
            className="icon-button create-group-button"
            aria-label="Tạo nhóm trò chuyện"
            data-testid="open-create-group"
            title="Tạo nhóm trò chuyện"
            onClick={() => setCreateGroupOpen(true)}
          >
            <Icon name="plus" size={20} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Tải lại danh sách trò chuyện"
            disabled={listLoading}
            onClick={() => setListRevision(value => value + 1)}
          >
            <Icon name="refresh" className={listLoading ? 'rotating' : undefined} />
          </button>
        </div>
      </header>
      <label className="conversation-search"><Icon name="search" size={20} /><input type="search" placeholder="Tìm cuộc trò chuyện" aria-label="Tìm cuộc trò chuyện" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <div className="conversation-section-label">Tất cả cuộc trò chuyện <span>{conversations.length}</span></div>
      <div className="conversation-list" aria-busy={listLoading}>
        {listLoading && <div className="list-skeleton" role="status" aria-label="Đang tải cuộc trò chuyện"><i /><i /><i /></div>}
        {listError && <ErrorNotice message={listError} retry={() => setListRevision(value => value + 1)} />}
        {!listLoading && filtered.map(conversation => {
          const convData = runtime.conversations[conversation.id];
          const lastMessage = convData?.messages.at(-1);
          const isCurrentlyViewing = workspaceView === 'messages' && selectedId === conversation.id;
          const unreadCount = isCurrentlyViewing ? 0 : countUnreadMessages(convData, user.id);
          const previewText = lastMessage
            ? (lastMessage.sender.id === user.id ? 'Bạn: ' : conversation.type === 'group' ? `${lastMessage.sender.username}: ` : '')
              + (lastMessage.content.type === 'text'
                ? lastMessage.content.text.replace(/\s+/g, ' ').trim()
                : lastMessage.content.type === 'audio'
                  ? 'Bản ghi âm'
                  : `Tệp: ${lastMessage.content.attachment.file_name}`)
            : (conversation.type === 'direct' ? 'Cuộc trò chuyện riêng' : `${conversation.member_count} thành viên`);

          return (
            <button
              key={conversation.id}
              className={`conversation-item ${isCurrentlyViewing ? 'selected' : ''} ${unreadCount > 0 ? 'has-unread' : ''}`}
              aria-pressed={isCurrentlyViewing}
              onClick={() => { setSelectedId(conversation.id); setWorkspaceView('messages'); setMobileOpen(true); }}
            >
              <Avatar name={conversationName(conversation)} />
              <span className="conversation-copy">
                <strong>{conversation.type === 'direct' ? <UserNameTag username={conversation.peer.username} /> : conversation.name}</strong>
                <span>{previewText}</span>
              </span>
              {unreadCount > 0 ? (
                <span className="conversation-unread-badge" data-testid="conversation-unread-badge" aria-label={`${unreadCount} tin chưa đọc`}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              ) : (
                <Icon name="chat" size={17} />
              )}
            </button>
          );
        })}
        {!listLoading && !listError && !filtered.length && <div className="sidebar-empty"><Icon name={search ? 'search' : 'chat'} size={30} /><strong>{search ? 'Chưa tìm thấy cuộc trò chuyện' : 'Những câu chuyện đang chờ bạn'}</strong><p>{search ? 'Thử tìm bằng một tên khác nhé.' : 'Các cuộc trò chuyện của bạn sẽ xuất hiện tại đây.'}</p></div>}
        {!listLoading && cursor && <button className="text-button load-conversations" disabled={pagingList} onClick={loadMoreConversations}>{pagingList ? 'Đang tải…' : 'Xem thêm cuộc trò chuyện'}</button>}
      </div>
      <button className="sidebar-account" onClick={() => setProfileOpen(true)}><Avatar name={selfDisplayName} /><span><strong>{selfDisplayName}</strong><span>@{user.username}</span></span><Icon name="user" size={19} /></button>
    </aside>
    <section className="chat-panel" aria-label={workspaceView === 'friends' ? 'Bạn bè' : selected ? `Cuộc trò chuyện với ${conversationName(selected)}` : 'Cuộc trò chuyện'}>
      {workspaceView === 'friends' ? <>
        <div className="friends-back-bar"><button className="text-button" aria-label="Quay lại danh sách trò chuyện" onClick={() => { setWorkspaceView('messages'); setMobileOpen(false); }}><Icon name="back" size={19} />Tin nhắn</button></div>
        <FriendsPanel
          onOpenConversation={openFriendConversation}
          onIncomingCountChange={handleIncomingCountChange}
          onConversationReady={registerConversation}
        />
      </> : selected ? <ConversationPanel key={selected.id} conversation={selected} user={user} onBack={() => setMobileOpen(false)} onConversationUpdated={registerConversation} /> : <div className="chat-welcome"><span className="chat-welcome-plane"><Icon name="plane" size={58} /></span><span className="eyebrow">CÙNG NHAU, GẦN HƠN</span><h2>Mỗi lời chào,<br />một kết nối mới.</h2><p>Chọn một cuộc trò chuyện để xem những<br />câu chuyện của bạn.</p></div>}
    </section>
    {profileOpen && <ProfileDialog user={user} profile={profile} onSaveDisplayName={updateDisplayName} onClose={() => setProfileOpen(false)} onLogout={logout} />}
    {createGroupOpen && accessToken && (
      <CreateGroupDialog
        accessToken={accessToken}
        currentUser={user}
        onClose={() => setCreateGroupOpen(false)}
        onCreated={group => {
          setCreateGroupOpen(false);
          openFriendConversation(group);
        }}
      />
    )}
  </main>;
}

export function ChatPage() {
  const { accessToken } = useAuth();
  return <ChatRuntimeProvider key={accessToken}><ChatWorkspace /></ChatRuntimeProvider>;
}
