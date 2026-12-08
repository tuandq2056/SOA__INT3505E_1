import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { api, ApiError, errorMessage, isAbortError } from '../lib/api';
import type { Conversation, FriendRequest, FriendRequestDecision, PublicUser } from '../lib/api';
import { Icon } from './Icon';
import { matchesUserQuery, normalizeLookupUsername, UserNameTag } from './UserIdentity';
import '../friends.css';

type ListTab = 'friends' | 'incoming' | 'outgoing';
type Tab = ListTab | 'find';
type ListState = { loading: boolean; error: string; cursor: string | null };
const initialListState: ListState = { loading: true, error: '', cursor: null };
const tabs: { id: Tab; label: string }[] = [
  { id: 'friends', label: 'Bạn bè' },
  { id: 'incoming', label: 'Lời mời đã nhận' },
  { id: 'outgoing', label: 'Lời mời đã gửi' },
  { id: 'find', label: 'Tìm bạn' },
];

function samePeople(a: PublicUser[], b: PublicUser[]): boolean {
  return a.length === b.length && a.every((person, index) => person.id === b[index].id && person.username === b[index].username);
}

function sameRequests(a: FriendRequest[], b: FriendRequest[]): boolean {
  return a.length === b.length && a.every((request, index) => {
    const other = b[index];
    return request.id === other.id
      && request.status === other.status
      && request.sender.id === other.sender.id
      && request.sender.username === other.sender.username
      && request.recipient.id === other.recipient.id
      && request.recipient.username === other.recipient.username;
  });
}

function PersonAvatar({ name }: { name: string }) {
  const color = [...name].reduce((sum, character) => sum + character.codePointAt(0)!, 0) % 6;
  return <span className={`avatar avatar-color-${color}`} aria-hidden="true">{[...name][0]?.toLocaleUpperCase('vi') ?? '?'}</span>;
}

function RemoveFriendDialog({ person, busy, error, onClose, onConfirm }: {
  person: PublicUser;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog
    ref={ref}
    className="friend-remove-dialog"
    aria-labelledby="friend-remove-heading"
    aria-describedby="friend-remove-description"
    onCancel={event => { if (busy) event.preventDefault(); else onClose(); }}
    onClick={event => { if (!busy && event.target === event.currentTarget) onClose(); }}
  >
    <PersonAvatar name={person.username} />
    <h2 id="friend-remove-heading">Bỏ kết bạn với @{person.username}?</h2>
    <p id="friend-remove-description">Lịch sử trò chuyện vẫn được giữ lại. Hai bạn cần kết bạn lại để gửi tin nhắn riêng mới.</p>
    {error && <div className="notice error-notice friend-dialog-error" role="alert">{error}</div>}
    <div className="friend-dialog-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>Giữ lại</button>
      <button type="button" className="friend-danger-button" disabled={busy} onClick={onConfirm}>{busy ? 'Đang xử lý…' : 'Bỏ kết bạn'}</button>
    </div>
  </dialog>;
}

export function FriendsPanel({
  onOpenConversation,
  onIncomingCountChange,
  onConversationReady,
}: {
  onOpenConversation: (conversation: Conversation) => void;
  onIncomingCountChange?: (count: number) => void;
  onConversationReady?: (conversation: Conversation) => void;
}) {
  const { user, accessToken } = useAuth();
  const [tab, setTab] = useState<Tab>('friends');
  const [friends, setFriends] = useState<PublicUser[]>([]);
  const [incoming, setIncoming] = useState<FriendRequest[]>([]);
  const [outgoing, setOutgoing] = useState<FriendRequest[]>([]);
  const [listState, setListState] = useState<Record<ListTab, ListState>>({
    friends: { ...initialListState }, incoming: { ...initialListState }, outgoing: { ...initialListState },
  });
  const [filter, setFilter] = useState('');
  const [username, setUsername] = useState('');
  const [foundUser, setFoundUser] = useState<PublicUser | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [reverseInvitation, setReverseInvitation] = useState<{ id: string; person: PublicUser } | null>(null);
  const [removePerson, setRemovePerson] = useState<PublicUser | null>(null);
  const listControllers = useRef<Partial<Record<ListTab, AbortController>>>({});
  const silentControllers = useRef<Partial<Record<ListTab, AbortController>>>({});
  const lookupController = useRef<AbortController | null>(null);
  const actionController = useRef<AbortController | null>(null);
  const usernameInput = useRef<HTMLInputElement>(null);
  const incomingLoadedRef = useRef(false);
  const currentUserId = user?.id;

  const loadList = useCallback(async (kind: ListTab, cursor?: string, silent = false) => {
    if (!accessToken || !currentUserId) return;
    if (silent) {
      if (actionController.current || listControllers.current[kind] || silentControllers.current[kind]) return;
    } else {
      if (cursor && listControllers.current[kind]) return;
      silentControllers.current[kind]?.abort();
      delete silentControllers.current[kind];
      listControllers.current[kind]?.abort();
    }
    const controller = new AbortController();
    if (silent) {
      silentControllers.current[kind] = controller;
    } else {
      listControllers.current[kind] = controller;
      setListState(previous => ({ ...previous, [kind]: { ...previous[kind], loading: true, error: '' } }));
    }
    try {
      let nextCursor: string | null;
      if (kind === 'friends') {
        const page = await api.listFriends(accessToken, { cursor, limit: 30, signal: controller.signal });
        if (controller.signal.aborted) return;
        const people = page.items.filter(person => person.id !== currentUserId);
        setFriends(previous => {
          const next = [...new Map([...(cursor ? previous : []), ...people].map(person => [person.id, person])).values()];
          return silent && samePeople(previous, next) ? previous : next;
        });
        nextCursor = page.next_cursor;
      } else {
        const page = await api.listFriendRequests(accessToken, { direction: kind, status: 'pending', cursor, limit: 30, signal: controller.signal });
        if (controller.signal.aborted) return;
        const requests = page.items.filter(request => request.status === 'pending' && (
          kind === 'incoming'
            ? request.recipient.id === currentUserId && request.sender.id !== currentUserId
            : request.sender.id === currentUserId && request.recipient.id !== currentUserId
        ));
        const setter = kind === 'incoming' ? setIncoming : setOutgoing;
        setter(previous => {
          const next = [...new Map([...(cursor ? previous : []), ...requests].map(request => [request.id, request])).values()];
          return silent && sameRequests(previous, next) ? previous : next;
        });
        nextCursor = page.next_cursor;
      }
      const computedCursor = nextCursor === cursor ? null : nextCursor;
      setListState(previous => {
        const current = previous[kind];
        if (silent && !current.loading && !current.error && current.cursor === computedCursor) {
          return previous;
        }
        return { ...previous, [kind]: { loading: false, error: '', cursor: computedCursor } };
      });
    } catch (cause) {
      if (!silent && !controller.signal.aborted && !isAbortError(cause)) {
        setListState(previous => ({ ...previous, [kind]: { ...previous[kind], loading: false, error: errorMessage(cause) } }));
      }
    } finally {
      if (silent) {
        if (silentControllers.current[kind] === controller) delete silentControllers.current[kind];
      } else if (listControllers.current[kind] === controller) {
        delete listControllers.current[kind];
      }
    }
  }, [accessToken, currentUserId]);

  useEffect(() => {
    incomingLoadedRef.current = false;
    setFriends([]); setIncoming([]); setOutgoing([]);
    setFoundUser(null); setReverseInvitation(null); setFeedback(''); setActionError('');
    setLookupLoading(false); setLookupError(''); setBusyKey(null); setRemovePerson(null);
    void loadList('friends'); void loadList('incoming'); void loadList('outgoing');
    return () => {
      Object.values(listControllers.current).forEach(controller => controller?.abort());
      listControllers.current = {};
      Object.values(silentControllers.current).forEach(controller => controller?.abort());
      silentControllers.current = {};
      lookupController.current?.abort();
      actionController.current?.abort();
      actionController.current = null;
    };
  }, [loadList]);

  useEffect(() => {
    if (!listState.incoming.loading && !listState.incoming.error) {
      incomingLoadedRef.current = true;
    }
    if (incomingLoadedRef.current) {
      onIncomingCountChange?.(incoming.length);
    }
  }, [incoming, listState.incoming.loading, listState.incoming.error, onIncomingCountChange]);

  useEffect(() => {
    if (!accessToken || !currentUserId) return;
    const poll = () => {
      if (document.hidden) return;
      void loadList('incoming', undefined, true);
      void loadList('friends', undefined, true);
    };
    const interval = window.setInterval(poll, 3_000);
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [accessToken, currentUserId, loadList]);

  useEffect(() => { if (tab === 'find') usernameInput.current?.focus(); }, [tab]);

  function changeTab(next: Tab) {
    if (tab === next) return;
    lookupController.current?.abort();
    setLookupLoading(false); setLookupError(''); setActionError('');
    setTab(next);
  }

  async function findPerson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!accessToken || actionController.current) return;
    lookupController.current?.abort();
    setFoundUser(null); setReverseInvitation(null); setLookupError(''); setActionError(''); setFeedback('');
    const exactUsername = normalizeLookupUsername(username);
    if (!/^[A-Za-z0-9_]{3,32}$/.test(exactUsername)) {
      setLookupLoading(false);
      setLookupError('Nhập chính xác username (vd: lam hoặc tuan#4821), gồm 3–32 ký tự chữ, số hoặc dấu gạch dưới.');
      usernameInput.current?.focus();
      return;
    }
    const controller = new AbortController();
    lookupController.current = controller;
    setLookupLoading(true);
    try {
      const person = await api.getUserByUsername(accessToken, exactUsername, controller.signal);
      if (!controller.signal.aborted) setFoundUser(person);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) setLookupError(errorMessage(cause));
    } finally {
      if (lookupController.current === controller && !controller.signal.aborted) setLookupLoading(false);
    }
  }

  async function runAction(key: string, operation: (signal: AbortSignal) => Promise<void>) {
    if (!accessToken || actionController.current || Object.keys(listControllers.current).length) return;
    Object.values(silentControllers.current).forEach(controller => controller?.abort());
    silentControllers.current = {};
    const controller = new AbortController();
    actionController.current = controller;
    setBusyKey(key); setActionError(''); setFeedback('');
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) setActionError(errorMessage(cause));
    } finally {
      if (actionController.current === controller) {
        actionController.current = null;
        if (!controller.signal.aborted) setBusyKey(null);
      }
    }
  }

  function recordDecision(request: FriendRequest, expectedId: string, decision: FriendRequestDecision, person: PublicUser) {
    if (!user || request.id !== expectedId || request.status !== decision) throw new ApiError('INVALID_RESPONSE');
    const correctParticipants = decision === 'cancelled'
      ? request.sender.id === user.id && request.recipient.id === person.id
      : request.recipient.id === user.id && request.sender.id === person.id;
    if (!correctParticipants) throw new ApiError('INVALID_RESPONSE');
    setIncoming(previous => previous.filter(item => item.id !== request.id));
    setOutgoing(previous => previous.filter(item => item.id !== request.id));
    setReverseInvitation(previous => previous?.id === request.id ? null : previous);
    if (decision === 'accepted') {
      setFriends(previous => [...new Map([...previous, request.sender].map(item => [item.id, item])).values()]);
      setFeedback(`Bạn và @${request.sender.username} đã trở thành bạn bè.`);
    } else if (decision === 'declined') {
      setFeedback(`Đã từ chối lời mời từ @${request.sender.username}.`);
    } else {
      setFeedback(`Đã hủy lời mời gửi đến @${request.recipient.username}.`);
    }
  }

  function decide(requestId: string, decision: FriendRequestDecision, person: PublicUser) {
    const token = accessToken!;
    void runAction(`${decision}:${requestId}`, async signal => {
      const result = await api.decideFriendRequest(token, requestId, decision, signal);
      if (signal.aborted) return;
      recordDecision(result, requestId, decision, person);
      if (decision === 'accepted') {
        void api.putDirectConversation(token, result.sender.id)
          .then(conversation => {
            if (conversation?.id) onConversationReady?.(conversation);
          })
          .catch(() => {});
      }
    });
  }

  function invite(person: PublicUser) {
    if (!user || person.id === user.id) return;
    void runAction(`invite:${person.id}`, async signal => {
      try {
        const request = await api.createFriendRequest(accessToken!, person.id, signal);
        if (signal.aborted) return;
        if (request.sender.id !== user.id || request.recipient.id !== person.id || request.status !== 'pending') throw new ApiError('INVALID_RESPONSE');
        setOutgoing(previous => [...new Map([request, ...previous].map(item => [item.id, item])).values()]);
        setReverseInvitation(null);
        setFeedback(`Đã gửi lời mời kết bạn đến @${request.recipient.username}.`);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.code === 'INCOMING_REQUEST_EXISTS' && cause.relatedId) {
          setReverseInvitation({ id: cause.relatedId, person });
          setFeedback(`@${person.username} đã gửi lời mời cho bạn. Bạn có thể chấp nhận lời mời này.`);
          return;
        }
        if (cause instanceof ApiError && cause.code === 'ALREADY_FRIENDS') void loadList('friends');
        throw cause;
      }
    });
  }

  function openChat(person: PublicUser) {
    void runAction(`chat:${person.id}`, async signal => {
      const conversation = await api.putDirectConversation(accessToken!, person.id, signal);
      if (signal.aborted) return;
      if (conversation.peer.id !== person.id) throw new ApiError('INVALID_RESPONSE');
      onOpenConversation(conversation);
    });
  }

  function removeFriend() {
    if (!removePerson) return;
    const person = removePerson;
    void runAction(`remove:${person.id}`, async signal => {
      await api.deleteFriend(accessToken!, person.id, signal);
      if (signal.aborted) return;
      setFriends(previous => previous.filter(item => item.id !== person.id));
      setRemovePerson(null);
      setFeedback(`Đã bỏ kết bạn với @${person.username}.`);
    });
  }

  function refresh() {
    if (tab === 'find') return;
    setFeedback(''); setActionError('');
    void loadList(tab);
  }

  if (!user || !accessToken) return null;
  const displayedFriends = friends.filter(person => matchesUserQuery(person.username, filter));
  const currentList = tab === 'find' ? null : listState[tab];
  const requests = tab === 'incoming' ? incoming : outgoing;
  const listsLoading = Object.values(listState).some(state => state.loading);
  const actionsDisabled = !!busyKey || listsLoading;
  const knownFriend = foundUser && friends.some(person => person.id === foundUser.id);
  const knownIncoming = foundUser && incoming.find(request => request.sender.id === foundUser.id);
  const knownOutgoing = foundUser && outgoing.find(request => request.recipient.id === foundUser.id);

  function friendshipActions(person: PublicUser) {
    return <div className="friend-row-actions">
      <button type="button" className="friend-chat-button" aria-label={`Nhắn tin với ${person.username}`} disabled={actionsDisabled} onClick={() => openChat(person)}><Icon name="chat" size={18} />{busyKey === `chat:${person.id}` ? 'Đang mở…' : 'Nhắn tin'}</button>
      <button type="button" className="icon-button friend-remove-trigger" aria-label={`Bỏ kết bạn với ${person.username}`} disabled={actionsDisabled} onClick={() => { setActionError(''); setRemovePerson(person); }}><Icon name="close" size={18} /></button>
    </div>;
  }

  return <section className="friends-panel" aria-labelledby="friends-heading">
    <header className="friends-heading">
      <div><span className="eyebrow">NHỮNG KẾT NỐI CỦA BẠN</span><h1 id="friends-heading">Bạn bè<span className="title-dot">.</span></h1><p>Tìm nhau, kết nối và bắt đầu một câu chuyện.</p></div>
      <button type="button" className="primary-button friend-find-button" onClick={() => changeTab('find')}><Icon name="search" size={18} />Tìm bạn</button>
    </header>
    <div className="friends-tabs" role="tablist" aria-label="Quản lý bạn bè">
      {tabs.map(item => {
        const badgeCount = item.id === 'incoming' ? incoming.length : 0;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-label={item.label}
            aria-selected={tab === item.id}
            aria-controls={`friends-content-${item.id}`}
            id={`friends-tab-${item.id}`}
            onClick={() => changeTab(item.id)}
          >
            <span>{item.label}</span>
            {badgeCount > 0 && (
              <span className="friends-tab-badge" data-testid="incoming-requests-badge" aria-hidden="true">
                {badgeCount > 99 ? '99+' : badgeCount}
              </span>
            )}
          </button>
        );
      })}
    </div>
    <div className="friends-body" role="tabpanel" id={`friends-content-${tab}`} aria-labelledby={`friends-tab-${tab}`}>
      {feedback && <div className="notice friend-feedback" role="status"><Icon name="check" size={19} /><span>{feedback}</span></div>}
      {actionError && !removePerson && <div className="notice error-notice" role="alert"><Icon name="alert" size={19} /><span>{actionError}</span></div>}
      {reverseInvitation && <div className="friend-reverse-invite"><span>Lời mời từ @{reverseInvitation.person.username}</span><button type="button" className="friend-chat-button" disabled={actionsDisabled} onClick={() => decide(reverseInvitation.id, 'accepted', reverseInvitation.person)}>Chấp nhận lời mời</button></div>}
      {tab === 'find' ? <>
        <div className="friend-find-intro"><span className="friend-find-icon"><Icon name="search" size={27} /></span><h2>Tìm một người bạn</h2><p>Nhập chính xác username (hoặc dạng tên#tag) của người bạn muốn kết nối.</p></div>
        <form className="friend-lookup-form" onSubmit={findPerson} aria-busy={lookupLoading} noValidate>
          <label htmlFor="friend-username">Username của bạn bè</label>
          <div className="friend-lookup-controls"><div className="input-wrap"><span aria-hidden="true">@</span><input ref={usernameInput} id="friend-username" name="friend-username" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="Ví dụ: lam hoặc tuan#4821" value={username} disabled={!!busyKey} aria-invalid={!!lookupError} aria-describedby={lookupError ? 'friend-lookup-error' : 'friend-lookup-hint'} onChange={event => { lookupController.current?.abort(); setLookupLoading(false); setUsername(event.target.value); setFoundUser(null); setReverseInvitation(null); setLookupError(''); setActionError(''); setFeedback(''); }} /></div><button type="submit" className="primary-button" disabled={lookupLoading || !!busyKey}>{lookupLoading ? <span className="spinner" /> : <Icon name="search" size={18} />}Tìm kiếm</button></div>
          {lookupError ? <p className="field-error" id="friend-lookup-error" role="alert">{lookupError}</p> : <p className="field-hint" id="friend-lookup-hint">Username gồm 3–32 ký tự chữ, số hoặc dấu gạch dưới (có thể nhập tên#tag).</p>}
        </form>
        {lookupLoading && <div className="friends-loading" role="status"><span className="spinner" />Đang tìm người dùng…</div>}
        {foundUser && <div className="friend-search-result" aria-label="Kết quả tìm người dùng"><div className="friend-person"><PersonAvatar name={foundUser.username} /><div><strong><UserNameTag username={foundUser.username} /></strong><span>@{foundUser.username}</span></div></div>
          {foundUser.id === user.id ? <span className="friend-relationship">Đây là tài khoản của bạn</span>
            : knownFriend ? <><span className="friend-relationship"><Icon name="check" size={16} />Đã là bạn bè</span>{friendshipActions(foundUser)}</>
            : knownIncoming ? <div className="friend-row-actions"><span className="friend-relationship">Đã gửi lời mời cho bạn</span><button type="button" className="friend-chat-button" disabled={actionsDisabled} onClick={() => decide(knownIncoming.id, 'accepted', foundUser)}>Chấp nhận</button></div>
            : knownOutgoing ? <div className="friend-row-actions"><span className="friend-relationship">Đã gửi lời mời</span><button type="button" className="secondary-button friend-small-button" disabled={actionsDisabled} onClick={() => decide(knownOutgoing.id, 'cancelled', foundUser)}>Hủy lời mời</button></div>
            : <button type="button" className="friend-chat-button" disabled={actionsDisabled} onClick={() => invite(foundUser)}><Icon name="user" size={18} />{busyKey === `invite:${foundUser.id}` ? 'Đang gửi…' : 'Kết bạn'}</button>}
        </div>}
      </> : <>
        <div className="friends-list-toolbar">
          {tab === 'friends' ? <label className="friend-list-search"><Icon name="search" size={19} /><input type="search" aria-label="Tìm trong danh sách bạn bè đã tải" placeholder="Tìm trong danh sách đã tải" value={filter} onChange={event => setFilter(event.target.value)} /></label> : <div className="friend-list-description">{tab === 'incoming' ? 'Những người muốn kết nối với bạn.' : 'Lời mời đang chờ phản hồi.'}</div>}
          <button type="button" className="icon-button" aria-label="Tải lại danh sách bạn bè hoặc lời mời" disabled={currentList?.loading || !!busyKey} onClick={refresh}><Icon name="refresh" size={21} className={currentList?.loading ? 'rotating' : undefined} /></button>
        </div>
        {currentList?.error && <div className="notice error-notice" role="alert"><Icon name="alert" size={19} /><div><span>{currentList.error}</span><button type="button" className="text-button" onClick={refresh}>Thử lại</button></div></div>}
        {currentList?.loading && <div className="friends-loading" role="status"><span className="spinner" />Đang tải {tab === 'friends' ? 'bạn bè' : 'lời mời'}…</div>}
        {tab === 'friends' ? <ul className="friends-list" aria-label="Danh sách bạn bè" aria-busy={currentList?.loading}>
          {displayedFriends.map(person => <li key={person.id} className="friend-row" aria-label={`Bạn bè ${person.username}`} data-testid="friend-row"><div className="friend-person"><PersonAvatar name={person.username} /><div><strong><UserNameTag username={person.username} /></strong><span>@{person.username}</span></div></div>{friendshipActions(person)}</li>)}
        </ul> : <ul className="friends-list" aria-label={tab === 'incoming' ? 'Danh sách lời mời đã nhận' : 'Danh sách lời mời đã gửi'} aria-busy={currentList?.loading}>
          {requests.map(request => {
            const person = tab === 'incoming' ? request.sender : request.recipient;
            return <li key={request.id} className="friend-row" aria-label={`Lời mời ${tab === 'incoming' ? 'từ' : 'đến'} ${person.username}`} data-testid="request-row"><div className="friend-person"><PersonAvatar name={person.username} /><div><strong><UserNameTag username={person.username} /></strong><span>{tab === 'incoming' ? 'Muốn kết bạn với bạn' : 'Đang chờ phản hồi'}</span></div></div><div className="friend-row-actions">{tab === 'incoming' ? <><button type="button" className="friend-chat-button" aria-label={`Chấp nhận lời mời từ ${person.username}`} disabled={actionsDisabled} onClick={() => decide(request.id, 'accepted', person)}>{busyKey === `accepted:${request.id}` ? 'Đang xử lý…' : 'Chấp nhận'}</button><button type="button" className="secondary-button friend-small-button" aria-label={`Từ chối lời mời từ ${person.username}`} disabled={actionsDisabled} onClick={() => decide(request.id, 'declined', person)}>Từ chối</button></> : <button type="button" className="secondary-button friend-small-button" aria-label={`Hủy lời mời gửi đến ${person.username}`} disabled={actionsDisabled} onClick={() => decide(request.id, 'cancelled', person)}>{busyKey === `cancelled:${request.id}` ? 'Đang xử lý…' : 'Hủy lời mời'}</button>}</div></li>;
          })}
        </ul>}
        {!currentList?.loading && !currentList?.error && (tab === 'friends' ? !displayedFriends.length : !requests.length) && <div className="friends-empty"><span><Icon name={tab === 'friends' && filter ? 'search' : 'user'} size={32} /></span><h2>{tab === 'friends' ? filter ? 'Chưa tìm thấy bạn bè' : 'Những kết nối đang chờ bạn' : tab === 'incoming' ? 'Chưa có lời mời mới' : 'Chưa có lời mời đã gửi'}</h2><p>{tab === 'friends' ? filter ? 'Thử tìm bằng một tên khác trong danh sách đã tải.' : 'Tìm bằng username để bắt đầu kết nối với mọi người.' : tab === 'incoming' ? 'Lời mời kết bạn mới sẽ xuất hiện tại đây.' : 'Khi bạn gửi lời mời, trạng thái sẽ xuất hiện tại đây.'}</p>{tab === 'friends' && !filter && <button type="button" className="friend-chat-button" onClick={() => changeTab('find')}>Tìm bạn</button>}</div>}
        {currentList?.cursor && <button type="button" className="secondary-button friend-load-more" disabled={currentList.loading || !!busyKey} onClick={() => { void loadList(tab, currentList.cursor!); }}>{currentList.loading ? 'Đang tải…' : 'Xem thêm'}</button>}
      </>}
    </div>
    {removePerson && <RemoveFriendDialog person={removePerson} busy={busyKey === `remove:${removePerson.id}`} error={actionError} onClose={() => setRemovePerson(null)} onConfirm={removeFriend} />}
  </section>;
}
