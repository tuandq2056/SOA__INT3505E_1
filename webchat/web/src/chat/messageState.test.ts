import { describe, expect, it } from 'vitest';
import type { Message } from '../lib/api';
import { countUnreadMessages, mergeConversationMessages } from './messageState';

function message(seq: number, own = false): Message {
  return { id: `message-${seq}`, conversation_id: 'room', seq, sender: { id: own ? 'me' : 'peer', username: own ? 'me' : 'peer' }, created_at: '2026-12-01T00:00:00Z', client_message_id: `client-${seq}`, content: { type: 'text', text: `text-${seq}` } };
}

const state = () => ({ messages: [message(10, true), message(11), message(12, true)], readSnapshotSeq: 12, readState: { last_read_seq: 10, latest_seq: 12, unread_text_count: 1 } });

describe('chat history and read-state reconciliation', () => {
  it('accounts for newer history when the read-state request resolved first', () => {
    const result = mergeConversationMessages(state(), [message(14), message(13)], 'me');
    expect(result.messages.map(item => item.seq)).toEqual([10, 11, 12, 13, 14]);
    expect(result.readState).toEqual({ last_read_seq: 10, latest_seq: 14, unread_text_count: 3 });
  });

  it('does not double-count an event repeated in a REST response or duplicate push', () => {
    const first = { ...state(), ...mergeConversationMessages(state(), [message(13)], 'me') };
    const result = mergeConversationMessages(first, [message(13), message(13)], 'me');
    expect(result.messages).toHaveLength(4);
    expect(result.readState?.unread_text_count).toBe(2);
  });

  it('counts text only and never counts own messages as unread', () => {
    const file: Message = { ...message(14), content: { type: 'file', attachment: { id: 'file', kind: 'file', file_name: 'demo.txt', media_type: 'text/plain', byte_size: 10 } } };
    const result = mergeConversationMessages(state(), [message(13, true), file], 'me');
    expect(result.readState).toEqual({ last_read_seq: 10, latest_seq: 14, unread_text_count: 1 });
  });

  it('merges an out-of-order and duplicate REST plus WS batch in strictly ascending seq with accurate unread count', () => {
    const batch = [message(15), message(13), message(14, true), message(13), message(11), message(15)];
    const result = mergeConversationMessages(state(), batch, 'me');
    expect(result.messages.map(item => item.seq)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(result.readState).toEqual({ last_read_seq: 10, latest_seq: 15, unread_text_count: 3 });
  });

  it('does not guess a read marker before the server supplies one', () => {
    const result = mergeConversationMessages({ messages: [], readState: null, readSnapshotSeq: 0 }, [message(1)], 'me');
    expect(result.messages).toHaveLength(1);
    expect(result.readState).toBeNull();
  });

  it('counts unread peer audio messages while excluding files and own audio', () => {
    const peerAudio: Message = {
      ...message(13),
      content: {
        type: 'audio',
        attachment: {
          id: 'aud-1',
          kind: 'audio',
          file_name: 'voice.webm',
          media_type: 'audio/webm',
          byte_size: 2048,
          duration_ms: 1500,
        },
      },
    };
    const ownAudio: Message = {
      ...message(14, true),
      content: {
        type: 'audio',
        attachment: {
          id: 'aud-2',
          kind: 'audio',
          file_name: 'own.webm',
          media_type: 'audio/webm',
          byte_size: 1024,
          duration_ms: 900,
        },
      },
    };
    const peerFile: Message = {
      ...message(15),
      content: {
        type: 'file',
        attachment: {
          id: 'file-1',
          kind: 'file',
          file_name: 'notes.pdf',
          media_type: 'application/pdf',
          byte_size: 512,
        },
      },
    };
    const count = countUnreadMessages(
      {
        messages: [message(10, true), message(11), peerAudio, ownAudio, peerFile],
        readState: { last_read_seq: 10, latest_seq: 15, unread_text_count: 1 },
      },
      'me',
    );
    expect(count).toBe(2);
  });
});
