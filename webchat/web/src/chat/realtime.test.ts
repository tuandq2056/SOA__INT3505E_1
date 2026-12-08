import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment, Message, MessagePage } from '../lib/api'
import { ChatConnection, type ChatConnectionOptions, type ChatSocket } from './realtime'

const conversationId = 'c1000000-0000-4000-8000-000000000001'
const userId = 'a1000000-0000-4000-8000-000000000001'
const peerId = 'a1000000-0000-4000-8000-000000000002'
const connections: ChatConnection[] = []

class TestSocket implements ChatSocket {
  readyState = 0
  sent: Record<string, unknown>[] = []
  listeners = new Map<string, Set<EventListener>>()
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.emit('close', new Event('close')) }
  addEventListener(type: string, listener: EventListener) {
    const listeners = this.listeners.get(type) ?? new Set<EventListener>()
    listeners.add(listener); this.listeners.set(type, listeners)
  }
  removeEventListener(type: string, listener: EventListener) { this.listeners.get(type)?.delete(listener) }
  emit(type: string, event: Event) { for (const listener of [...this.listeners.get(type) ?? []]) listener(event) }
  open() { this.readyState = 1; this.emit('open', new Event('open')) }
  server(frame: unknown) { this.emit('message', new MessageEvent('message', { data: JSON.stringify(frame) })) }
  last(type: string) { return this.sent.filter(frame => frame.type === type).at(-1)! }
}

function message(seq: number, clientId = `client-${seq}`, text = `text ${seq}`, senderId = userId): Message {
  return {
    id: `message-${seq}`, conversation_id: conversationId, seq,
    sender: { id: senderId, username: senderId === userId ? 'long' : 'lam' }, created_at: '2026-12-01T09:00:00Z',
    client_message_id: clientId, content: { type: 'text', text },
  }
}

function attachmentMessage(seq: number, clientId: string, attachment: Attachment, senderId = userId): Message {
  return {
    id: `message-${seq}`,
    conversation_id: conversationId,
    seq,
    sender: { id: senderId, username: senderId === userId ? 'long' : 'lam' },
    created_at: '2026-12-01T09:00:00Z',
    client_message_id: clientId,
    content: { type: attachment.kind, attachment },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

function harness(overrides: Partial<ChatConnectionOptions> = {}) {
  const sockets: TestSocket[] = []
  const socketFactory = vi.fn((_url: string) => { const socket = new TestSocket(); sockets.push(socket); return socket })
  const fetchMessages = vi.fn(async (): Promise<MessagePage> => ({ items: [], has_more: false }))
  const onMessage = vi.fn(), onMessages = vi.fn(), onLiveMessage = vi.fn(), onBackfill = vi.fn(), onState = vi.fn(), onPending = vi.fn(), onError = vi.fn(), onUnauthorized = vi.fn()
  const connection = new ChatConnection({
    accessToken: 'secret-access-token', userId, url: 'ws://localhost:8080/ws/v1/chat',
    fetchMessages, socketFactory, onMessage, onMessages, onLiveMessage, onBackfill, onState, onPending, onError, onUnauthorized, ...overrides,
  })
  connections.push(connection)
  return { connection, sockets, socketFactory, fetchMessages, onMessage, onMessages, onLiveMessage, onBackfill, onState, onPending, onError, onUnauthorized }
}

function authenticate(socket: TestSocket, canonicalUserId = userId) {
  socket.open()
  socket.server({ type: 'session.ready', request_id: socket.last('session.authenticate').request_id,
    session_id: 'session-id', user_id: canonicalUserId, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
}

function subscribe(socket: TestSocket, latestSeq: number) {
  socket.server({ type: 'conversation.subscribed', request_id: socket.last('conversation.subscribe').request_id,
    conversation_id: conversationId, latest_seq: latestSeq })
}

function start(h: ReturnType<typeof harness>, latest = 0, lastSeen = latest) {
  h.connection.subscribe(conversationId, lastSeen)
  h.connection.connect()
  const socket = h.sockets[0]
  authenticate(socket)
  subscribe(socket, latest)
  return socket
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T10:00:00Z')) })
afterEach(() => { connections.splice(0).forEach(connection => connection.close()); vi.useRealTimers() })

describe('AsyncAPI chat protocol', () => {
  it('authenticates immediately on open, keeps the token out of the URL, and correlates replies', () => {
    const h = harness()
    h.connection.subscribe(conversationId, 0)
    h.connection.connect()
    expect(h.socketFactory).toHaveBeenCalledWith('ws://localhost:8080/ws/v1/chat')
    const socket = h.sockets[0]
    expect(socket.sent).toEqual([])
    socket.open()
    expect(socket.sent).toHaveLength(1)
    expect(socket.sent[0]).toMatchObject({ type: 'session.authenticate', access_token: 'secret-access-token' })
    socket.server({ type: 'session.ready', request_id: 'unrelated', session_id: 'session', user_id: userId,
      expires_at: new Date(Date.now() + 60_000).toISOString() })
    expect(socket.sent).toHaveLength(1)
    socket.server({ type: 'session.ready', request_id: socket.sent[0].request_id, session_id: 'session', user_id: userId,
      expires_at: new Date(Date.now() + 60_000).toISOString() })
    expect(socket.sent.at(-1)?.type).toBe('conversation.subscribe')
    socket.server({ type: 'conversation.subscribed', request_id: 'unrelated', conversation_id: conversationId, latest_seq: 0 })
    expect(h.onState.mock.lastCall?.[0].status).toBe('syncing')
    subscribe(socket, 0)
    expect(h.onState.mock.lastCall?.[0].status).toBe('connected')
    h.connection.unsubscribe(conversationId)
    const unsubscribe = socket.last('conversation.unsubscribe')
    socket.server({ type: 'conversation.unsubscribed', request_id: unsubscribe.request_id, conversation_id: conversationId })
    expect(socket.sent.filter(frame => frame.type === 'conversation.unsubscribe')).toHaveLength(1)
  })

  it('buffers events while backfilling bounded ascending pages and merges duplicate ids once', async () => {
    const first = deferred<MessagePage>()
    const h = harness()
    h.fetchMessages.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ items: [message(3)], has_more: false })
    const socket = start(h, 3, 0)
    socket.server({ type: 'message.created', message: message(4) })
    socket.server({ type: 'message.created', message: message(2) })
    expect(h.onMessage).not.toHaveBeenCalled()
    first.resolve({ items: [message(2), message(1)], has_more: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMessages.mock.calls.map(call => call[1])).toEqual([
      expect.objectContaining({ after_seq: 0, through_seq: 3, limit: 100 }),
      expect.objectContaining({ after_seq: 2, through_seq: 3, limit: 100 }),
    ])
    expect(h.onMessage.mock.calls.map(([item]) => item.seq)).toEqual([1, 2, 3, 4])
    socket.server({ type: 'message.created', message: message(4) })
    expect(h.onMessage).toHaveBeenCalledTimes(4)
    expect(h.onState.mock.lastCall?.[0]).toMatchObject({ status: 'connected', latestSeq: 4 })
  })

  it('deduplicates message.created and ACK while removing the optimistic pending message', () => {
    const h = harness(), socket = start(h)
    const id = h.connection.send(conversationId, '  Chào bạn!  ')
    const request = socket.last('message.send')
    const committed = message(1, id, '  Chào bạn!  ')
    expect(request.content).toEqual({ type: 'text', text: '  Chào bạn!  ' })
    socket.server({ type: 'message.created', message: committed })
    socket.server({ type: 'message.ack', request_id: request.request_id, message: committed, replayed: false })
    expect(h.onMessage).toHaveBeenCalledExactlyOnceWith(committed)
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])
  })

  it('ignores an uncorrelated ACK and rejects an ACK for a different client message id', () => {
    const h = harness(), socket = start(h)
    const id = h.connection.send(conversationId, 'hello')
    const request = socket.last('message.send')
    socket.server({ type: 'message.ack', request_id: 'unrelated', message: message(1, id, 'hello'), replayed: false })
    expect(h.onMessage).not.toHaveBeenCalled()
    expect(h.onPending.mock.lastCall?.[0][0].status).toBe('sending')
    socket.server({ type: 'message.ack', request_id: request.request_id, message: message(1, 'different-id', 'hello'), replayed: false })
    expect(h.onError.mock.lastCall?.[0].code).toBe('INVALID_FRAME')
    expect(h.onPending.mock.lastCall?.[0][0].status).toBe('failed')
  })

  it('reconnects, completes backfill, then replays lost-ACK messages with the same client id and a new request id', async () => {
    const backfill = deferred<MessagePage>()
    const h = harness(), old = start(h)
    const id = h.connection.send(conversationId, 'same content')
    const firstSend = old.last('message.send')
    old.close()
    await vi.advanceTimersByTimeAsync(1000)
    const socket = h.sockets[1]
    h.fetchMessages.mockReturnValueOnce(backfill.promise)
    authenticate(socket); subscribe(socket, 2)
    expect(socket.sent.some(frame => frame.type === 'message.send')).toBe(false)
    backfill.resolve({ items: [message(1), message(2)], has_more: false })
    await vi.advanceTimersByTimeAsync(0)
    const replay = socket.last('message.send')
    expect(replay).toMatchObject({ client_message_id: id, content: firstSend.content })
    expect(replay.request_id).not.toBe(firstSend.request_id)
    socket.server({ type: 'message.ack', request_id: replay.request_id, message: message(3, id, 'same content'), replayed: true })
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])
    expect(h.onMessage.mock.calls.map(([item]) => item.seq)).toEqual([1, 2, 3])
  })

  it('recognizes a pending message already committed in REST and avoids resending it', async () => {
    const h = harness(), old = start(h)
    const id = h.connection.send(conversationId, 'committed before disconnect')
    old.close()
    await vi.advanceTimersByTimeAsync(1000)
    h.fetchMessages.mockResolvedValueOnce({ items: [message(1, id, 'committed before disconnect')], has_more: false })
    const socket = h.sockets[1]
    authenticate(socket); subscribe(socket, 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])
    expect(socket.sent.some(frame => frame.type === 'message.send')).toBe(false)
    expect(h.onMessage).toHaveBeenCalledTimes(1)
  })

  it('times out missing ACKs and supports explicit retry without changing content or client id', async () => {
    const h = harness(), socket = start(h)
    const id = h.connection.send(conversationId, 'hello')
    const first = socket.last('message.send')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ clientMessageId: id, status: 'failed', retryable: true })
    h.connection.retry(id)
    const second = socket.last('message.send')
    expect(second.request_id).not.toBe(first.request_id)
    expect(second).toMatchObject({ client_message_id: id, content: first.content })
  })

  it.each([true, false])('honors the server retryable=%s flag instead of endlessly retrying rejected messages', (retryable) => {
    const h = harness(), socket = start(h)
    const id = h.connection.send(conversationId, 'hello')
    socket.server({ type: 'error', request_id: socket.last('message.send').request_id,
      code: retryable ? 'CHAT_UNAVAILABLE' : 'FRIENDSHIP_REQUIRED', message: 'Server reason', retryable })
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ status: 'failed', error: 'Server reason', retryable })
    h.connection.retry(id)
    expect(socket.sent.filter(frame => frame.type === 'message.send')).toHaveLength(retryable ? 2 : 1)
  })

  it('ignores stale old-socket callbacks after reconnect and closes without leaving timers', async () => {
    const h = harness(), old = start(h)
    const oldListener = [...old.listeners.get('message')!][0]
    old.close()
    await vi.advanceTimersByTimeAsync(1000)
    const socket = h.sockets[1]
    authenticate(socket); subscribe(socket, 0)
    oldListener(new MessageEvent('message', { data: JSON.stringify({ type: 'message.created', message: message(1) }) }))
    expect(h.onMessage).not.toHaveBeenCalled()
    h.connection.close()
    const calls = h.onState.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.onState).toHaveBeenCalledTimes(calls)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts a backfill on logout and suppresses its eventual response', async () => {
    const page = deferred<MessagePage>()
    const h = harness()
    h.fetchMessages.mockReturnValueOnce(page.promise)
    start(h, 1, 0)
    const signal = h.fetchMessages.mock.calls[0][1].signal
    h.connection.close()
    expect(signal.aborted).toBe(true)
    const calls = h.onState.mock.calls.length
    page.resolve({ items: [message(1)], has_more: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onMessage).not.toHaveBeenCalled()
    expect(h.onState).toHaveBeenCalledTimes(calls)
  })

  it('rejects a session.ready identity that differs from canonical /users/me', () => {
    const h = harness()
    h.connection.connect()
    authenticate(h.sockets[0], 'another-user')
    expect(h.onUnauthorized).toHaveBeenCalledTimes(1)
    expect(h.onError.mock.lastCall?.[0].code).toBe('UNAUTHENTICATED')
    h.connection.reconnect()
    expect(h.sockets).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('handles server session expiry without automatic reauthentication loops', async () => {
    const h = harness(), socket = start(h)
    socket.server({ type: 'error', request_id: null, code: 'UNAUTHENTICATED', message: 'Expired', retryable: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.onUnauthorized).toHaveBeenCalledTimes(1)
    expect(h.sockets).toHaveLength(1)
  })

  it('fails a stalled backfill instead of looping on pages that make no progress', async () => {
    const h = harness()
    h.fetchMessages.mockResolvedValue({ items: [], has_more: true })
    start(h, 3, 0)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMessages).toHaveBeenCalledTimes(1)
    expect(h.onState.mock.lastCall?.[0].status).toBe('error')
    expect(h.onError.mock.lastCall?.[0]).toMatchObject({ code: 'CHAT_UNAVAILABLE', retryable: true })
  })

  it('fails queued and new messages after a rejected subscription instead of leaving them sending forever', () => {
    const h = harness()
    h.connection.subscribe(conversationId, 0)
    h.connection.connect()
    const socket = h.sockets[0]
    authenticate(socket)
    const queuedId = h.connection.send(conversationId, 'queued before subscription reply')
    socket.server({ type: 'error', request_id: socket.last('conversation.subscribe').request_id,
      code: 'CONVERSATION_NOT_FOUND', message: 'No permission to read', retryable: false })
    expect(h.onPending.mock.lastCall?.[0].find((item: { clientMessageId: string }) => item.clientMessageId === queuedId))
      .toMatchObject({ status: 'failed', retryable: false })
    const newId = h.connection.send(conversationId, 'preserved failed-room text')
    expect(h.onPending.mock.lastCall?.[0].find((item: { clientMessageId: string }) => item.clientMessageId === newId))
      .toMatchObject({ status: 'failed', text: 'preserved failed-room text', retryable: true })
    h.connection.retry(newId)
    expect(h.onPending.mock.lastCall?.[0].find((item: { clientMessageId: string }) => item.clientMessageId === newId))
      .toMatchObject({ clientMessageId: newId, status: 'failed', text: 'preserved failed-room text' })
    expect(socket.sent.filter(frame => frame.type === 'message.send')).toHaveLength(0)
  })

  it('fails queued messages when backfill fails and preserves the same id for retry after reconnect', async () => {
    const page = deferred<MessagePage>()
    const h = harness()
    h.fetchMessages.mockReturnValueOnce(page.promise)
    const old = start(h, 1, 0)
    const queuedId = h.connection.send(conversationId, 'keep this draft unchanged')
    page.resolve({ items: [], has_more: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ clientMessageId: queuedId, status: 'failed', retryable: true })
    h.connection.retry(queuedId)
    expect(h.onPending.mock.lastCall?.[0][0].status).toBe('failed')
    const newId = h.connection.send(conversationId, 'another failed draft')
    expect(h.onPending.mock.lastCall?.[0].find((item: { clientMessageId: string }) => item.clientMessageId === newId).status).toBe('failed')
    expect(old.sent.filter(frame => frame.type === 'message.send')).toHaveLength(0)
    h.connection.reconnect()
    const socket = h.sockets[1]
    authenticate(socket); subscribe(socket, 0)
    h.connection.retry(queuedId)
    expect(socket.last('message.send')).toMatchObject({ client_message_id: queuedId, content: { type: 'text', text: 'keep this draft unchanged' } })
  })

  it('does not queue sends or retries indefinitely after exhausting automatic reconnects', async () => {
    const h = harness({ socketFactory: () => { throw new Error('offline') } })
    h.connection.subscribe(conversationId, 0)
    h.connection.connect()
    await vi.advanceTimersByTimeAsync(30_001)
    const id = h.connection.send(conversationId, 'waiting for manual recovery')
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ clientMessageId: id, status: 'failed', retryable: true })
    h.connection.retry(id)
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ clientMessageId: id, status: 'failed', text: 'waiting for manual recovery' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds automatic reconnect attempts and exposes manual recovery', async () => {
    const socketFactory = vi.fn(() => { throw new Error('offline') })
    const h = harness({ socketFactory })
    h.connection.connect()
    await vi.advanceTimersByTimeAsync(30_001)
    expect(socketFactory).toHaveBeenCalledTimes(6)
    expect(h.onState.mock.lastCall?.[0].status).toBe('offline')
    expect(vi.getTimerCount()).toBe(0)
    h.connection.reconnect()
    expect(socketFactory).toHaveBeenCalledTimes(7)
  })

  it('does not accept a URL containing query credentials', () => {
    const h = harness({ url: 'ws://localhost/ws/v1/chat?access_token=secret' })
    h.connection.connect()
    expect(h.socketFactory).not.toHaveBeenCalled()
    expect(h.onError.mock.lastCall?.[0].code).toBe('INVALID_FRAME')
  })

  it('enforces Unicode code-point length without trimming valid message content', () => {
    const h = harness(), socket = start(h)
    expect(() => h.connection.send(conversationId, '😀'.repeat(4001))).toThrow()
    h.connection.send(conversationId, '😀'.repeat(4000))
    expect(socket.last('message.send').content).toEqual({ type: 'text', text: '😀'.repeat(4000) })
  })

  it('buffers message.created from conversation.subscribe through paginated REST backfill and delivers one sorted deduplicated batch', async () => {
    const page1 = deferred<MessagePage>()
    const page2 = deferred<MessagePage>()
    const h = harness(), old = start(h, 10, 10)
    old.close()
    await vi.advanceTimersByTimeAsync(1000)
    const socket = h.sockets[1]
    h.fetchMessages.mockReturnValueOnce(page1.promise).mockReturnValueOnce(page2.promise)
    authenticate(socket)
    expect(socket.last('conversation.subscribe')).toMatchObject({ type: 'conversation.subscribe', conversation_id: conversationId })
    const peerMsg = (seq: number) => message(seq, `peer-${seq}`, `peer text ${seq}`, peerId)
    socket.server({ type: 'message.created', message: peerMsg(14) })
    expect(h.onMessages).not.toHaveBeenCalled()
    expect(h.onMessage).not.toHaveBeenCalled()
    subscribe(socket, 14)
    expect(h.fetchMessages.mock.calls[0][1]).toMatchObject({ after_seq: 10, through_seq: 14, limit: 100 })
    page1.resolve({ items: [peerMsg(12), peerMsg(11)], has_more: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMessages.mock.calls[1][1]).toMatchObject({ after_seq: 12, through_seq: 14, limit: 100 })
    expect(h.onMessages).not.toHaveBeenCalled()
    socket.server({ type: 'message.created', message: peerMsg(15) })
    expect(h.onMessages).not.toHaveBeenCalled()
    page2.resolve({ items: [peerMsg(13), peerMsg(14)], has_more: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onMessages).toHaveBeenCalledTimes(1)
    expect(h.onMessages.mock.calls[0][0].map((item: Message) => item.seq)).toEqual([11, 12, 13, 14, 15])
    expect(h.onMessages.mock.calls[0][0].map((item: Message) => item.id)).toEqual(['message-11', 'message-12', 'message-13', 'message-14', 'message-15'])
    expect(h.onMessage.mock.calls.map(([item]) => item.seq)).toEqual([11, 12, 13, 14, 15])
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.onState.mock.lastCall?.[0]).toMatchObject({ status: 'connected', latestSeq: 15 })
    socket.server({ type: 'message.created', message: peerMsg(14) })
    expect(h.onMessages).toHaveBeenCalledTimes(1)
  })

  it('completes backfill cleanly on sparse sequence gaps when has_more is false and advances lastSeenSeq to snapshot', async () => {
    const h = harness()
    h.fetchMessages.mockResolvedValueOnce({ items: [message(3)], has_more: false })
    const socket = start(h, 5, 0)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMessages).toHaveBeenCalledTimes(1)
    expect(h.onMessages).toHaveBeenCalledTimes(1)
    expect(h.onMessages.mock.calls[0][0].map((item: Message) => item.seq)).toEqual([3])
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.onState.mock.lastCall?.[0]).toMatchObject({ status: 'connected', latestSeq: 5 })
    socket.close()
    await vi.advanceTimersByTimeAsync(1000)
    const reconnectSocket = h.sockets[1]
    h.fetchMessages.mockResolvedValueOnce({ items: [message(6)], has_more: false })
    authenticate(reconnectSocket)
    subscribe(reconnectSocket, 6)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.fetchMessages).toHaveBeenCalledTimes(2)
    expect(h.fetchMessages.mock.calls[1][1]).toMatchObject({ after_seq: 5, through_seq: 6, limit: 100 })
    expect(h.onMessages).toHaveBeenCalledTimes(2)
    expect(h.onMessages.mock.calls[1][0].map((item: Message) => item.seq)).toEqual([6])
  })

  it('sends file and audio attachments and reconciles ACK with attachment metadata', () => {
    const h = harness(), socket = start(h)
    const fileAttachment: Attachment = {
      id: 'att-file-1', kind: 'file', file_name: 'report.pdf', media_type: 'application/pdf', byte_size: 2048,
    }
    const fileClientId = h.connection.sendAttachment(conversationId, fileAttachment)
    const fileSend = socket.last('message.send')
    expect(fileSend).toMatchObject({
      type: 'message.send',
      conversation_id: conversationId,
      client_message_id: fileClientId,
      content: { type: 'file', attachment_id: 'att-file-1' },
    })
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({
      clientMessageId: fileClientId,
      text: 'report.pdf',
      content: { type: 'file', attachment_id: 'att-file-1' },
      attachment: fileAttachment,
      status: 'sending',
    })
    const committedFile = attachmentMessage(1, fileClientId, fileAttachment)
    socket.server({ type: 'message.ack', request_id: fileSend.request_id, message: committedFile, replayed: false })
    expect(h.onMessage).toHaveBeenCalledExactlyOnceWith(committedFile)
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])

    const audioAttachment: Attachment = {
      id: 'att-audio-1', kind: 'audio', file_name: 'voice-note.webm', media_type: 'audio/webm', byte_size: 4096, duration_ms: 3500,
    }
    const audioClientId = h.connection.sendAttachment(conversationId, audioAttachment)
    const audioSend = socket.last('message.send')
    expect(audioSend).toMatchObject({
      type: 'message.send',
      conversation_id: conversationId,
      client_message_id: audioClientId,
      content: { type: 'audio', attachment_id: 'att-audio-1' },
    })
    const committedAudio = attachmentMessage(2, audioClientId, audioAttachment)
    socket.server({ type: 'message.created', message: committedAudio })
    socket.server({ type: 'message.ack', request_id: audioSend.request_id, message: committedAudio, replayed: false })
    expect(h.onMessage).toHaveBeenCalledTimes(2)
    expect(h.onMessage.mock.calls[1][0]).toEqual(committedAudio)
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])
  })

  it('replays lost-ACK attachment sends with unchanged client_message_id and attachment_id on reconnect', async () => {
    const h = harness(), old = start(h)
    const audioAttachment: Attachment = {
      id: 'att-audio-replay', kind: 'audio', file_name: 'replay.ogg', media_type: 'audio/ogg', byte_size: 1024, duration_ms: 1500,
    }
    const clientId = h.connection.sendAttachment(conversationId, audioAttachment)
    const firstSend = old.last('message.send')
    old.close()
    await vi.advanceTimersByTimeAsync(1000)
    const socket = h.sockets[1]
    authenticate(socket)
    subscribe(socket, 0)
    await vi.advanceTimersByTimeAsync(0)
    const replay = socket.last('message.send')
    expect(replay).toMatchObject({
      client_message_id: clientId,
      content: { type: 'audio', attachment_id: 'att-audio-replay' },
    })
    expect(replay.request_id).not.toBe(firstSend.request_id)
    socket.server({
      type: 'message.ack',
      request_id: replay.request_id,
      message: attachmentMessage(1, clientId, audioAttachment),
      replayed: true,
    })
    expect(h.onPending.mock.lastCall?.[0]).toEqual([])
  })

  it('detects CLIENT_MESSAGE_ID_CONFLICT when delivered attachment_id differs from pending sendAttachment', () => {
    const h = harness(), socket = start(h)
    const expected: Attachment = {
      id: 'att-expected', kind: 'audio', file_name: 'expected.webm', media_type: 'audio/webm', byte_size: 512,
    }
    const mismatched: Attachment = {
      id: 'att-other', kind: 'audio', file_name: 'other.webm', media_type: 'audio/webm', byte_size: 512,
    }
    const clientId = h.connection.sendAttachment(conversationId, expected)
    socket.server({ type: 'message.created', message: attachmentMessage(1, clientId, mismatched, userId) })
    expect(h.onError.mock.lastCall?.[0]).toMatchObject({ code: 'CLIENT_MESSAGE_ID_CONFLICT', retryable: false })
    expect(h.onPending.mock.lastCall?.[0][0]).toMatchObject({ clientMessageId: clientId, status: 'failed', retryable: false })
    expect(h.onMessage).not.toHaveBeenCalled()
    expect(h.onLiveMessage).not.toHaveBeenCalled()
  })

  it('rejects attachment ACK with mismatched attachment_id and validates attachment input', () => {
    const h = harness(), socket = start(h)
    expect(() => h.connection.sendAttachment(conversationId, {
      id: '', kind: 'audio', file_name: 'bad.ogg', media_type: 'audio/ogg', byte_size: 10,
    })).toThrow()

    const expected: Attachment = {
      id: 'att-1', kind: 'file', file_name: 'doc.txt', media_type: 'text/plain', byte_size: 100,
    }
    const clientId = h.connection.sendAttachment(conversationId, expected)
    const sendFrame = socket.last('message.send')
    socket.server({
      type: 'message.ack',
      request_id: sendFrame.request_id,
      message: attachmentMessage(1, clientId, { ...expected, id: 'att-2' }),
      replayed: false,
    })
    expect(h.onError.mock.lastCall?.[0].code).toBe('INVALID_FRAME')
    expect(h.onPending.mock.lastCall?.[0][0].status).toBe('failed')
  })

  it('fires onLiveMessage once for fresh ready message.created, and never for ack, backfill, duplicates, or markSeen ids', async () => {
    const backfill = deferred<MessagePage>()
    const h = harness()
    h.connection.markSeen(['rest-preloaded-1'])
    h.fetchMessages.mockReturnValueOnce(backfill.promise)
    const socket = start(h, 2, 0)
    const buffered = message(3, 'peer-3', 'buffered during sync', peerId)
    socket.server({ type: 'message.created', message: buffered })
    expect(h.onLiveMessage).not.toHaveBeenCalled()

    backfill.resolve({ items: [message(1, 'peer-1', 'old 1', peerId), message(2, 'peer-2', 'old 2', peerId)], has_more: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.onBackfill).toHaveBeenCalledTimes(1)
    expect(h.onLiveMessage).not.toHaveBeenCalled()

    // A delayed message.created whose ID was marked seen via REST should never emit or trigger onLiveMessage.
    const restMessage: Message = { ...message(4, 'peer-rest', 'already loaded', peerId), id: 'rest-preloaded-1' }
    socket.server({ type: 'message.created', message: restMessage })
    expect(h.onLiveMessage).not.toHaveBeenCalled()
    expect(h.onMessage).toHaveBeenCalledTimes(3)

    // Own ACK never triggers onLiveMessage.
    const ownId = h.connection.send(conversationId, 'my own message')
    const ownSend = socket.last('message.send')
    socket.server({ type: 'message.ack', request_id: ownSend.request_id, message: message(5, ownId, 'my own message', userId), replayed: false })
    expect(h.onLiveMessage).not.toHaveBeenCalled()

    // Fresh live message.created while ready fires onLiveMessage exactly once.
    const livePeer = message(6, 'peer-6', 'hello live', peerId)
    socket.server({ type: 'message.created', message: livePeer })
    expect(h.onLiveMessage).toHaveBeenCalledExactlyOnceWith(livePeer)

    // Duplicate message.created is ignored.
    socket.server({ type: 'message.created', message: livePeer })
    expect(h.onLiveMessage).toHaveBeenCalledTimes(1)
  })

  it('forwards valid read_state.updated frames to onReadUpdate without halting connection', async () => {
    const onReadUpdate = vi.fn()
    const h = harness({ onReadUpdate })
    const socket = start(h, 2, 0)

    socket.server({
      type: 'read_state.updated',
      conversation_id: conversationId,
      reader_id: peerId,
      last_read_seq: 18,
    })

    expect(onReadUpdate).toHaveBeenCalledExactlyOnceWith({
      conversationId,
      readerId: peerId,
      lastReadSeq: 18,
    })
    expect(h.onError).not.toHaveBeenCalled()
  })
})
