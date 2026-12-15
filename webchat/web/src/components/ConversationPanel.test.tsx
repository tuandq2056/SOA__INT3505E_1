import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, Message, PublicUser } from '../lib/api';
import { api } from '../lib/api';
import { ChatRuntimeProvider } from '../chat/useConversationChat';
import { ChatPage } from './ChatPage';
import { ConversationPanel } from './ConversationPanel';

const currentUser: PublicUser = { id: 'user-1', username: 'long6' };
const peerUser: PublicUser = { id: 'user-2', username: 'long5' };
const conversation: Conversation = {
  id: 'conv-1',
  type: 'direct',
  peer: peerUser,
  created_at: '2026-12-15T14:00:00Z',
};

function makeMessage(seq: number, text = `Tin nhắn ${seq}`): Message {
  return {
    id: `msg-${seq}`,
    conversation_id: conversation.id,
    seq,
    sender: seq % 2 === 0 ? currentUser : peerUser,
    created_at: `2026-12-15T14:${String(seq).padStart(2, '0')}:00Z`,
    client_message_id: `client-${seq}`,
    content: { type: 'text', text },
  };
}

const authValue = {
  user: currentUser,
  profile: {
    ...currentUser,
    display_name: 'long6',
    auth_provider: 'local' as const,
    created_at: '2026-12-08T00:00:00Z',
  },
  accessToken: 'access-token',
  status: 'authenticated' as const,
  sessionMessage: null,
  login: vi.fn(),
  register: vi.fn(),
  startGoogleLogin: vi.fn(),
  logout: vi.fn(),
  setProfile: vi.fn(),
  clearSessionMessage: vi.fn(),
  revokeAllSessions: vi.fn(),
};

vi.mock('../auth/AuthProvider', () => ({
  useAuth: () => authValue,
}));

vi.mock('../chat/realtime', () => ({
  ChatConnection: class {
    connect() {}
    setActiveConversation() {}
    subscribe() {}
    markSeen() {}
    send() {}
    reconnect() {}
    close() {}
  },
}));

vi.mock('../chat/ttsQueue', () => ({
  getTtsPreference: () => false,
  saveTtsPreference: vi.fn(),
  LivePlaybackController: class {
    setActiveConversation() {}
    markKnownMessages() {}
    registerManualAudio() {
      return () => {};
    }
    stopAll() {}
    enqueue() {}
    replayUnread() {}
    dispose() {}
  },
}));

describe('ConversationPanel refresh removal and long-history search jump', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getMeV2').mockResolvedValue({
      ...currentUser,
      display_name: 'long6',
      auth_provider: 'local',
      created_at: '2026-12-08T00:00:00Z',
    });
    vi.spyOn(api, 'openConversationReadState').mockResolvedValue({
      last_read_seq: 15,
      latest_seq: 15,
      unread_text_count: 0,
      opened_unread_count: 0,
    });
    vi.spyOn(api, 'getPeerReadReceipt').mockResolvedValue({
      peer_last_read_seq: 15,
    });
    vi.spyOn(api, 'getReadState').mockResolvedValue({
      last_read_seq: 15,
      latest_seq: 15,
      unread_text_count: 0,
    });
    vi.spyOn(api, 'listFriendRequests').mockResolvedValue({
      items: [],
      next_cursor: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('removes refresh buttons from both sidebar and conversation header', async () => {
    vi.spyOn(api, 'listConversations').mockResolvedValue({
      items: [conversation],
      next_cursor: null,
    });
    vi.spyOn(api, 'listMessages').mockResolvedValue({
      items: [makeMessage(1)],
      has_more: false,
    });

    render(<ChatPage />);

    await waitFor(() => {
      expect(screen.getByTestId('conversation-panel')).toBeTruthy();
    });

    expect(screen.queryByRole('button', { name: 'Tải lại danh sách trò chuyện' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tải lại lịch sử tin nhắn' })).toBeNull();
  });

  it('auto-loads older history pages and scrolls to an unloaded search result', async () => {
    const olderTarget = makeMessage(3, 'Mật khẩu cũ cần tìm');
    const latestPage = [makeMessage(11), makeMessage(12), makeMessage(13), makeMessage(14), makeMessage(15)];
    const middlePage = [makeMessage(6), makeMessage(7), makeMessage(8), makeMessage(9), makeMessage(10)];
    const oldestPage = [makeMessage(1), makeMessage(2), olderTarget, makeMessage(4), makeMessage(5)];

    const listSpy = vi.spyOn(api, 'listMessages').mockImplementation(async (_token, _id, query = {}) => {
      if (query.before_seq === undefined) {
        return { items: latestPage, has_more: true };
      }
      if (query.before_seq === 11) {
        return { items: middlePage, has_more: true };
      }
      if (query.before_seq === 6) {
        return { items: oldestPage, has_more: false };
      }
      return { items: [], has_more: false };
    });

    vi.spyOn(api, 'searchMessages').mockResolvedValue({
      items: [olderTarget],
      has_more: false,
    });

    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoViewMock,
    });

    render(
      <ChatRuntimeProvider>
        <ConversationPanel conversation={conversation} user={currentUser} onBack={vi.fn()} />
      </ChatRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Tin nhắn 15')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('toggle-message-search'));
    fireEvent.change(screen.getByLabelText('Từ khóa tìm kiếm tin nhắn'), {
      target: { value: 'Mật khẩu' },
    });
    fireEvent.click(screen.getByTestId('submit-message-search'));

    const searchResult = await screen.findByTestId('message-search-item');
    fireEvent.click(searchResult);

    await waitFor(() => {
      const targetRow = document.querySelector('[data-message-id="msg-3"]');
      expect(targetRow).not.toBeNull();
      expect(targetRow?.classList.contains('message-highlighted')).toBe(true);
    });

    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(screen.queryByText('Tin nhắn này nằm ở phần lịch sử cũ hơn chưa được tải.')).toBeNull();
    expect(listSpy).toHaveBeenCalledWith(
      'access-token',
      'conv-1',
      expect.objectContaining({ before_seq: 11, limit: 100 }),
    );
    expect(listSpy).toHaveBeenCalledWith(
      'access-token',
      'conv-1',
      expect.objectContaining({ before_seq: 6, limit: 100 }),
    );
  });
});
