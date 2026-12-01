import type { Message, ReadState } from '../lib/api';

interface MessageState {
  messages: Message[];
  readState: ReadState | null;
  readSnapshotSeq: number;
}

/** REST history and websocket events use the same merge, including reads racing newer history. */
export function mergeConversationMessages(previous: MessageState, incoming: Message[], userId: string, live: boolean) {
  const known = new Set(previous.messages.map(message => message.id));
  const unique = [...new Map(incoming.map(message => [message.id, message])).values()];
  const messages = [...new Map([...previous.messages, ...unique].map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq);
  const read = previous.readState;
  if (!read || !live) return { messages, readState: read };
  const addedUnread = unique.filter(message => !known.has(message.id) && message.content.type === 'text' && message.sender.id !== userId && message.seq > read.last_read_seq && message.seq > previous.readSnapshotSeq).length;
  return {
    messages,
    readState: {
      ...read,
      latest_seq: Math.max(read.latest_seq, ...messages.map(message => message.seq)),
      unread_text_count: read.unread_text_count + addedUnread,
    },
  };
}
