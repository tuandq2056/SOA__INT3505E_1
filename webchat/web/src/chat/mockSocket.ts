import type { Message, MessagePage, PublicUser } from '../lib/api'
import type { BackfillOptions, ChatSocket, SocketFactory } from './realtime'

export interface MockSocketFactory extends SocketFactory {
  /** Only messages committed by this tab's simulation, for merging with the static Prism history. */
  readMessages: (conversationId: string, options: Pick<BackfillOptions, 'after_seq' | 'through_seq' | 'limit'>) => MessagePage
}

/** Explicit mock-mode transport: no peer replies, external socket, storage, or cross-tab state. */
export function createMockSocketFactory({ user }: { user: PublicUser }): MockSocketFactory {
  const committed = new Map<string, Message>()
  const latest = (conversationId: string) => Math.max(
    conversationId === 'c1000000-0000-4000-8000-000000000001' ? 12 : 0,
    ...[...committed.values()].filter(message => message.conversation_id === conversationId).map(message => message.seq),
  )

  class MockChatSocket implements ChatSocket {
    private state = 0
    private authenticated = false
    private readonly rooms = new Set<string>()
    private readonly listeners = new Map<string, Set<EventListener>>()
    private readonly timers = new Set<ReturnType<typeof setTimeout>>()
    private authDeadline?: ReturnType<typeof setTimeout>

    constructor() {
      this.later(() => {
        this.state = 1
        this.authDeadline = this.later(() => {
          if (!this.authenticated) this.error(null, 'UNAUTHENTICATED', 'Chưa xác thực phiên mô phỏng.', false, true)
        }, 5_000)
        this.emit('open', new Event('open'))
      }, 0)
    }

    get readyState(): number { return this.state }

    addEventListener(type: string, listener: EventListener): void {
      const listeners = this.listeners.get(type) ?? new Set<EventListener>()
      listeners.add(listener)
      this.listeners.set(type, listeners)
    }

    removeEventListener(type: string, listener: EventListener): void {
      this.listeners.get(type)?.delete(listener)
    }

    close(_code?: number, _reason?: string): void {
      if (this.state === 3) return
      this.state = 3
      for (const timer of this.timers) clearTimeout(timer)
      this.timers.clear()
      this.emit('close', new Event('close'))
    }

    send(data: string): void {
      if (this.state !== 1) throw new DOMException('Socket chưa mở.', 'InvalidStateError')
      let frame: Record<string, unknown>
      try {
        if (new TextEncoder().encode(data).byteLength > 32 * 1024) throw new Error('Frame too large')
        const parsed: unknown = JSON.parse(data)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid frame')
        frame = parsed as Record<string, unknown>
      } catch {
        this.error(null, 'INVALID_FRAME', 'Khung tin nhắn không hợp lệ.', false)
        return
      }
      const requestId = typeof frame.request_id === 'string' ? frame.request_id : null
      if (!requestId || typeof frame.type !== 'string') return this.error(requestId, 'INVALID_FRAME', 'Thiếu request_id hoặc type.', false)
      if (frame.type === 'session.authenticate') {
        if (this.authenticated) return this.error(requestId, 'ALREADY_AUTHENTICATED', 'Phiên đã được xác thực.', false)
        if (typeof frame.access_token !== 'string' || !frame.access_token) return this.error(requestId, 'UNAUTHENTICATED', 'Thiếu token cho phiên mô phỏng.', false, true)
        this.later(() => {
          this.authenticated = true
          clearTimeout(this.authDeadline)
          if (this.authDeadline) this.timers.delete(this.authDeadline)
          this.replyNow({
            type: 'session.ready', request_id: requestId, session_id: crypto.randomUUID(),
            user_id: user.id, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          })
        })
        return
      }
      if (!this.authenticated) return this.error(requestId, 'UNAUTHENTICATED', 'Cần xác thực trước khi gửi tin.', false, true)
      const conversationId = typeof frame.conversation_id === 'string' ? frame.conversation_id : ''
      if (!conversationId) return this.error(requestId, 'INVALID_FRAME', 'Thiếu conversation_id.', false)
      if (frame.type === 'conversation.subscribe') {
        this.rooms.add(conversationId)
        this.reply({ type: 'conversation.subscribed', request_id: requestId, conversation_id: conversationId, latest_seq: latest(conversationId) })
        return
      }
      if (frame.type === 'conversation.unsubscribe') {
        this.rooms.delete(conversationId)
        this.reply({ type: 'conversation.unsubscribed', request_id: requestId, conversation_id: conversationId })
        return
      }
      if (frame.type !== 'message.send') return this.error(requestId, 'INVALID_FRAME', 'Loại khung tin nhắn không hợp lệ.', false)
      if (!this.rooms.has(conversationId)) return this.error(requestId, 'NOT_SUBSCRIBED', 'Chưa tham gia cuộc trò chuyện.', false)
      const content = frame.content as { type?: unknown; text?: unknown } | null
      if (!content || content.type !== 'text' || typeof content.text !== 'string' ||
        [...content.text].length < 1 || [...content.text].length > 4000 || typeof frame.client_message_id !== 'string') {
        return this.error(requestId, 'INVALID_FRAME', 'Mô phỏng chỉ hỗ trợ tin nhắn văn bản 1–4000 ký tự.', false)
      }
      const replay = committed.get(frame.client_message_id)
      if (replay) {
        if (replay.conversation_id !== conversationId || replay.content.type !== 'text' || replay.content.text !== content.text) {
          return this.error(requestId, 'CLIENT_MESSAGE_ID_CONFLICT', 'Mã tin nhắn đã được dùng cho nội dung khác.', false)
        }
        this.reply({ type: 'message.ack', request_id: requestId, message: replay, replayed: true })
        return
      }
      const message: Message = {
        id: crypto.randomUUID(), conversation_id: conversationId, seq: latest(conversationId) + 1,
        sender: { ...user }, created_at: new Date().toISOString(), client_message_id: frame.client_message_id,
        content: { type: 'text', text: content.text },
      }
      // Commit before ACK delivery; a reconnect can recover a message whose ACK was interrupted.
      committed.set(message.client_message_id, message)
      this.reply({ type: 'message.ack', request_id: requestId, message, replayed: false })
    }

    private later(callback: () => void, delay = 15): ReturnType<typeof setTimeout> {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        if (this.state !== 3) callback()
      }, delay)
      this.timers.add(timer)
      return timer
    }

    private emit(type: string, event: Event): void {
      for (const listener of [...this.listeners.get(type) ?? []]) listener(event)
    }

    private replyNow(frame: Record<string, unknown>): void {
      this.emit('message', new MessageEvent('message', { data: JSON.stringify(frame) }))
    }

    private reply(frame: Record<string, unknown>): void {
      this.later(() => this.replyNow(frame))
    }

    private error(requestId: string | null, code: string, message: string, retryable: boolean, close = false): void {
      this.later(() => {
        this.replyNow({ type: 'error', request_id: requestId, code, message, retryable })
        if (close) this.close(1008, 'Authentication required')
      })
    }
  }

  const readMessages: MockSocketFactory['readMessages'] = (conversationId, options) => {
    const messages = [...committed.values()]
      .filter(message => message.conversation_id === conversationId && message.seq > options.after_seq && message.seq <= options.through_seq)
      .sort((a, b) => a.seq - b.seq)
    return { items: messages.slice(0, options.limit), has_more: messages.length > options.limit }
  }
  return Object.assign((_url: string) => new MockChatSocket(), { readMessages })
}
