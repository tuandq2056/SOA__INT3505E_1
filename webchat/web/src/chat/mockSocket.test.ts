import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockSocketFactory } from './mockSocket'
import type { ChatSocket } from './realtime'

const user = { id: 'a1000000-0000-4000-8000-000000000001', username: 'long' }
const conversationId = 'c1000000-0000-4000-8000-000000000001'
const sockets: ChatSocket[] = []

function open(factory = createMockSocketFactory({ user })) {
  const socket = factory('ws://mock/ws/v1/chat')
  sockets.push(socket)
  const frames: Record<string, any>[] = []
  socket.addEventListener('message', event => frames.push(JSON.parse((event as MessageEvent<string>).data)))
  return { socket, factory, frames }
}

async function authenticate(socket: ChatSocket) {
  await vi.advanceTimersByTimeAsync(0)
  socket.send(JSON.stringify({ type: 'session.authenticate', request_id: crypto.randomUUID(), access_token: 'illustrative-token' }))
  await vi.advanceTimersByTimeAsync(15)
}

async function subscribe(socket: ChatSocket, id = conversationId) {
  socket.send(JSON.stringify({ type: 'conversation.subscribe', request_id: crypto.randomUUID(), conversation_id: id }))
  await vi.advanceTimersByTimeAsync(15)
}

function send(socket: ChatSocket, clientId: string, text = 'A real own draft') {
  socket.send(JSON.stringify({ type: 'message.send', request_id: crypto.randomUUID(), conversation_id: conversationId,
    client_message_id: clientId, content: { type: 'text', text } }))
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { sockets.splice(0).forEach(socket => socket.close()); vi.useRealTimers() })

describe('explicit mock WebSocket transport', () => {
  it('reports the canonical user and fixture sequence bounds', async () => {
    const h = open()
    await authenticate(h.socket)
    expect(h.frames[0]).toMatchObject({ type: 'session.ready', user_id: user.id })
    await subscribe(h.socket)
    expect(h.frames.at(-1)).toMatchObject({ type: 'conversation.subscribed', conversation_id: conversationId, latest_seq: 12 })
    await subscribe(h.socket, 'c1000000-0000-4000-8000-000000000003')
    expect(h.frames.at(-1)?.latest_seq).toBe(0)
  })

  it('ACKs only the tab\'s own messages and exposes their bounded in-memory backfill', async () => {
    const h = open()
    await authenticate(h.socket); await subscribe(h.socket)
    send(h.socket, 'client-1')
    await vi.advanceTimersByTimeAsync(15)
    const ack = h.frames.at(-1)!
    expect(ack).toMatchObject({ type: 'message.ack', replayed: false, message: { seq: 13, sender: user, client_message_id: 'client-1' } })
    expect(h.frames.filter(frame => frame.type === 'message.created')).toEqual([])
    expect(h.factory.readMessages(conversationId, { after_seq: 12, through_seq: 13, limit: 100 })).toEqual({ items: [ack.message], has_more: false })
    expect(h.factory.readMessages(conversationId, { after_seq: 13, through_seq: 13, limit: 100 }).items).toEqual([])
  })

  it('recovers a commit made before a lost ACK and replays the same stored id after reconnect', async () => {
    const h = open()
    await authenticate(h.socket); await subscribe(h.socket)
    send(h.socket, 'lost-client-id')
    h.socket.close()
    expect(h.frames.some(frame => frame.type === 'message.ack')).toBe(false)
    const stored = h.factory.readMessages(conversationId, { after_seq: 12, through_seq: 13, limit: 100 }).items[0]
    const next = open(h.factory)
    await authenticate(next.socket); await subscribe(next.socket)
    expect(next.frames.at(-1)?.latest_seq).toBe(13)
    send(next.socket, 'lost-client-id')
    await vi.advanceTimersByTimeAsync(15)
    expect(next.frames.at(-1)).toMatchObject({ type: 'message.ack', replayed: true, message: { id: stored.id, seq: 13 } })
    send(next.socket, 'lost-client-id', 'different content')
    await vi.advanceTimersByTimeAsync(15)
    expect(next.frames.at(-1)).toMatchObject({ type: 'error', code: 'CLIENT_MESSAGE_ID_CONFLICT', retryable: false })
  })

  it('keeps separate factories independent and rejects sending before session.ready', async () => {
    const first = open(), second = open()
    await authenticate(first.socket); await subscribe(first.socket)
    send(first.socket, 'only-first-tab')
    expect(second.factory.readMessages(conversationId, { after_seq: 12, through_seq: 13, limit: 100 }).items).toEqual([])
    await vi.advanceTimersByTimeAsync(0)
    second.socket.send(JSON.stringify({ type: 'conversation.subscribe', request_id: crypto.randomUUID(), conversation_id: conversationId }))
    await vi.advanceTimersByTimeAsync(15)
    expect(second.frames.at(-1)).toMatchObject({ type: 'error', code: 'UNAUTHENTICATED', retryable: false })
    expect(second.socket.readyState).toBe(3)
  })

  it('closes an unauthenticated socket after the five-second deadline and cancels queued replies on close', async () => {
    const h = open()
    await vi.advanceTimersByTimeAsync(5_015)
    expect(h.frames.at(-1)).toMatchObject({ type: 'error', code: 'UNAUTHENTICATED' })
    expect(h.socket.readyState).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })
})
