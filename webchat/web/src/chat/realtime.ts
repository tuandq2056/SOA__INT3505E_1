import {
  isAbortError,
  type Attachment,
  type Message,
  type MessagePage,
  type OutgoingContent,
} from '../lib/api'

export interface ChatSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: EventListener): void
  removeEventListener(type: string, listener: EventListener): void
}

export type SocketFactory = (url: string) => ChatSocket
export interface ConnectionState {
  status: 'connecting' | 'authenticating' | 'syncing' | 'connected' | 'reconnecting' | 'offline' | 'error'
  conversationId: string | null
  latestSeq: number
  error?: string
}

export interface PendingMessage {
  clientMessageId: string
  conversationId: string
  text: string
  content?: OutgoingContent
  attachment?: Attachment
  createdAt: string
  status: 'sending' | 'failed'
  error?: string
  retryable?: boolean
}

export interface RealtimeError {
  code: string
  message: string
  retryable: boolean
}

export interface BackfillOptions {
  after_seq: number
  through_seq: number
  limit: number
  signal: AbortSignal
}

export interface ReadStateUpdateEvent {
  conversationId: string
  readerId: string
  lastReadSeq: number
}

export interface ChatConnectionOptions {
  accessToken: string
  userId: string
  url: string
  fetchMessages: (conversationId: string, options: BackfillOptions) => Promise<MessagePage>
  onMessage?: (message: Message) => void
  onMessages?: (messages: Message[]) => void
  onLiveMessage?: (message: Message) => void
  onBackfill?: (messages: Message[]) => void
  onReadUpdate?: (event: ReadStateUpdateEvent) => void
  onState: (state: ConnectionState) => void
  onPending: (pending: PendingMessage[]) => void
  onError: (error: RealtimeError) => void
  onUnauthorized?: () => void
  socketFactory?: SocketFactory
}

type Timer = ReturnType<typeof setTimeout>
type RequestKind = 'authenticate' | 'subscribe' | 'unsubscribe' | 'send'
interface Request {
  kind: RequestKind
  conversationId?: string
  clientMessageId?: string
  timer: Timer
}
interface Room {
  id: string
  lastSeenSeq: number
  latestSeq: number
  status: 'idle' | 'subscribing' | 'syncing' | 'ready' | 'failed'
  buffer: Map<string, Message>
  controller?: AbortController
  subscribeRequestId?: string
}
interface PendingRecord extends PendingMessage {
  content: OutgoingContent
  canRetry: boolean
  needsReplay: boolean
  requestId?: string
}

const AUTH_TIMEOUT = 5_000
const REQUEST_TIMEOUT = 10_000
const ACK_TIMEOUT = 12_000
const RECONNECT_DELAYS = [1_000, 2_000, 4_000, 8_000, 15_000]
const MAX_BACKFILL_PAGES = 100
const MAX_FRAME_BYTES = 32 * 1024

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isMessage(value: unknown): value is Message {
  if (!object(value) || typeof value.id !== 'string' || !value.id ||
    typeof value.conversation_id !== 'string' || !sequence(value.seq) || value.seq < 1 ||
    typeof value.client_message_id !== 'string' || !value.client_message_id ||
    typeof value.created_at !== 'string' || !Number.isFinite(Date.parse(value.created_at)) ||
    !object(value.sender) || typeof value.sender.id !== 'string' || typeof value.sender.username !== 'string' ||
    !object(value.content)) return false
  if (value.content.type === 'text') return typeof value.content.text === 'string'
  return (value.content.type === 'audio' || value.content.type === 'file') &&
    object(value.content.attachment) &&
    typeof value.content.attachment.id === 'string' &&
    value.content.attachment.id.length > 0 &&
    typeof value.content.attachment.file_name === 'string'
}

function matchesPendingContent(message: Message, expected: OutgoingContent): boolean {
  if (expected.type === 'text') {
    return message.content.type === 'text' && message.content.text === expected.text
  }
  return message.content.type === expected.type && message.content.attachment.id === expected.attachment_id
}

/** One instance belongs to one authenticated tab. close() cancels all asynchronous work. */
export class ChatConnection {
  private readonly options: ChatConnectionOptions
  private socket?: ChatSocket
  private detach?: () => void
  private generation = 0
  private stopped = true
  private unauthorized = false
  private authenticated = false
  private reconnectAttempt = 0
  private exhausted = false
  private reconnectTimer?: Timer
  private expiryTimer?: Timer
  private expiresAt = 0
  private readonly requests = new Map<string, Request>()
  private readonly rooms = new Map<string, Room>()
  private readonly pending = new Map<string, PendingRecord>()
  private readonly seen = new Set<string>()
  private activeConversation: string | null = null

  constructor(options: ChatConnectionOptions) {
    this.options = options
  }

  connect(): void {
    if (this.unauthorized || this.socket || this.reconnectTimer) return
    if (this.exhausted) {
      this.reconnectAttempt = 0
      this.exhausted = false
    }
    this.stopped = false
    this.openSocket(false)
  }

  subscribe(conversationId: string, lastSeenSeq: number, options?: { active?: boolean }): void {
    if (!sequence(lastSeenSeq)) throw new Error('Mốc tin nhắn không hợp lệ.')
    const active = options?.active ?? true
    if (active || this.activeConversation === null) this.activeConversation = conversationId
    let room = this.rooms.get(conversationId)
    if (!room) {
      room = { id: conversationId, lastSeenSeq, latestSeq: lastSeenSeq, status: 'idle', buffer: new Map() }
      this.rooms.set(conversationId, room)
    } else {
      room.lastSeenSeq = Math.max(room.lastSeenSeq, lastSeenSeq)
      room.latestSeq = Math.max(room.latestSeq, room.lastSeenSeq)
    }
    if (this.authenticated && (room.status === 'idle' || room.status === 'failed')) this.subscribeRoom(room)
    else if (room.status === 'ready' && this.activeConversation === conversationId) this.state('connected')
  }

  setActiveConversation(conversationId: string | null): void {
    this.activeConversation = conversationId
    if (!this.authenticated) return
    if (!conversationId) {
      this.state('connected')
      return
    }
    const room = this.rooms.get(conversationId)
    if (!room) return
    if (room.status === 'ready') this.state('connected')
    else if (room.status === 'subscribing' || room.status === 'syncing') this.state('syncing')
    else if (room.status === 'failed') this.state('error')
  }

  unsubscribe(conversationId: string): void {
    const room = this.rooms.get(conversationId)
    if (!room) return
    room.controller?.abort()
    if (room.subscribeRequestId) this.finishRequest(room.subscribeRequestId)
    this.rooms.delete(conversationId)
    if (this.activeConversation === conversationId) this.activeConversation = [...this.rooms.keys()].at(-1) ?? null
    if (this.authenticated) this.writeRequest('unsubscribe', {
      type: 'conversation.unsubscribe', conversation_id: conversationId,
    }, { conversationId })
  }

  markSeen(messageIds: Iterable<string>): void {
    for (const id of messageIds) {
      if (id) this.seen.add(id)
    }
  }

  send(conversationId: string, text: string): string {
    if ([...text].length < 1 || [...text].length > 4000) throw new Error('Tin nhắn cần có 1–4000 ký tự.')
    const record: PendingRecord = {
      clientMessageId: crypto.randomUUID(),
      conversationId,
      text,
      content: { type: 'text', text },
      createdAt: new Date().toISOString(),
      status: 'sending',
      canRetry: true,
      needsReplay: true,
    }
    return this.enqueuePending(record)
  }

  sendAttachment(conversationId: string, attachment: Attachment): string {
    if (!attachment || typeof attachment.id !== 'string' || !attachment.id.trim() ||
      (attachment.kind !== 'audio' && attachment.kind !== 'file')) {
      throw new Error('Tệp đính kèm không hợp lệ.')
    }
    const record: PendingRecord = {
      clientMessageId: crypto.randomUUID(),
      conversationId,
      text: attachment.file_name,
      content: { type: attachment.kind, attachment_id: attachment.id },
      attachment,
      createdAt: new Date().toISOString(),
      status: 'sending',
      canRetry: true,
      needsReplay: true,
    }
    return this.enqueuePending(record)
  }

  private enqueuePending(record: PendingRecord): string {
    this.pending.set(record.clientMessageId, record)
    const room = this.rooms.get(record.conversationId)
    if (!room || this.stopped || this.exhausted || room.status === 'failed') {
      this.failPending(record, 'Chưa kết nối với cuộc trò chuyện. Hãy kết nối rồi thử lại.', true)
    } else {
      this.notifyPending()
      this.flushPending(record.conversationId)
    }
    return record.clientMessageId
  }

  /** Retry is explicit after an ACK timeout or retryable server error; content and client id are unchanged. */
  retry(clientMessageId: string): void {
    const record = this.pending.get(clientMessageId)
    if (!record || record.status === 'sending') return
    if (!record.canRetry) {
      this.options.onError({ code: 'ACTION_FORBIDDEN', message: record.error ?? 'Tin nhắn này không thể thử lại.', retryable: false })
      return
    }
    const room = this.rooms.get(record.conversationId)
    if (!room || this.stopped || this.exhausted || room.status === 'failed') {
      this.failPending(record, 'Hãy kết nối lại cuộc trò chuyện trước khi thử gửi lại.', true)
      return
    }
    record.status = 'sending'
    record.error = undefined
    record.needsReplay = true
    this.notifyPending()
    this.flushPending(record.conversationId)
  }

  reconnect(): void {
    if (this.unauthorized) return
    this.stopped = false
    this.reconnectAttempt = 0
    this.exhausted = false
    this.teardownTransport()
    this.openSocket(true)
  }

  close(): void {
    this.stopped = true
    this.teardownTransport()
    this.rooms.clear()
    this.pending.clear()
    this.seen.clear()
    this.activeConversation = null
  }

  private state(status: ConnectionState['status'], error?: string): void {
    const room = this.activeConversation ? this.rooms.get(this.activeConversation) : undefined
    this.options.onState({ status, conversationId: this.activeConversation, latestSeq: room?.latestSeq ?? 0, ...(error ? { error } : {}) })
  }

  private notifyPending(): void {
    this.options.onPending([...this.pending.values()].map(({
      clientMessageId, conversationId, text, content, attachment, createdAt, status, error, canRetry,
    }) => ({
      clientMessageId,
      conversationId,
      text,
      content,
      ...(attachment ? { attachment } : {}),
      createdAt,
      status,
      retryable: canRetry,
      ...(error ? { error } : {}),
    })))
  }

  private failPending(record: PendingRecord, message: string, retryable: boolean): void {
    if (record.requestId) this.finishRequest(record.requestId)
    record.requestId = undefined
    record.status = 'failed'
    record.error = message
    record.canRetry = retryable
    record.needsReplay = false
    this.notifyPending()
  }

  private openSocket(reconnecting: boolean): void {
    if (this.stopped || this.unauthorized) return
    let parsed: URL
    try {
      parsed = new URL(this.options.url)
      if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.search || parsed.username || parsed.password) throw new Error('Invalid socket URL')
    } catch {
      this.halt({ code: 'INVALID_FRAME', message: 'Địa chỉ WebSocket không hợp lệ; không đặt token trong URL.', retryable: false })
      return
    }
    this.state(reconnecting ? 'reconnecting' : 'connecting')
    const generation = ++this.generation
    try {
      const socket = (this.options.socketFactory ?? ((url: string) => new WebSocket(url)))(parsed.href)
      this.socket = socket
      const current = () => !this.stopped && this.socket === socket && this.generation === generation
      const onOpen: EventListener = () => {
        if (!current()) return
        this.state('authenticating')
        this.writeRequest('authenticate', { type: 'session.authenticate', access_token: this.options.accessToken })
      }
      const onMessage: EventListener = event => {
        if (current()) this.receive((event as MessageEvent<unknown>).data)
      }
      const onClose: EventListener = () => {
        if (!current()) return
        if (this.expiresAt && this.expiresAt <= Date.now()) this.haltUnauthorized()
        else this.scheduleReconnect()
      }
      const onError: EventListener = () => { if (current()) this.scheduleReconnect() }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('message', onMessage)
      socket.addEventListener('close', onClose)
      socket.addEventListener('error', onError)
      this.detach = () => {
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('message', onMessage)
        socket.removeEventListener('close', onClose)
        socket.removeEventListener('error', onError)
      }
      // A socket that never opens is also bounded. Authentication itself is sent immediately on open.
      const timer = setTimeout(() => { if (current() && !this.authenticated) this.scheduleReconnect() }, REQUEST_TIMEOUT)
      this.requests.set('opening', { kind: 'authenticate', timer })
      if (socket.readyState === 1) onOpen(new Event('open'))
    } catch {
      this.scheduleReconnect()
    }
  }

  private writeRequest(kind: RequestKind, frame: Record<string, unknown>, context: { conversationId?: string; clientMessageId?: string } = {}): string | undefined {
    if (!this.socket || this.socket.readyState !== 1 || this.stopped) return undefined
    const requestId = crypto.randomUUID()
    const timer = setTimeout(() => {
      this.requests.delete(requestId)
      if (kind === 'send' && context.clientMessageId) {
        const record = this.pending.get(context.clientMessageId)
        if (record?.requestId === requestId) this.failPending(record, 'Chưa nhận được xác nhận. Bạn có thể thử gửi lại.', true)
      } else if (kind !== 'unsubscribe') this.scheduleReconnect()
    }, kind === 'authenticate' ? AUTH_TIMEOUT : kind === 'send' ? ACK_TIMEOUT : REQUEST_TIMEOUT)
    this.requests.set(requestId, { kind, ...context, timer })
    if (context.clientMessageId) {
      const record = this.pending.get(context.clientMessageId)
      if (record) record.requestId = requestId
    }
    try {
      const text = JSON.stringify({ ...frame, request_id: requestId })
      if (new TextEncoder().encode(text).byteLength > MAX_FRAME_BYTES) throw new Error('Frame too large')
      this.socket.send(text)
      return requestId
    } catch {
      this.scheduleReconnect()
      return undefined
    }
  }

  private finishRequest(id: string): Request | undefined {
    const request = this.requests.get(id)
    if (request) clearTimeout(request.timer)
    this.requests.delete(id)
    return request
  }

  private receive(data: unknown): void {
    let frame: Record<string, unknown>
    try {
      if (typeof data !== 'string' || new TextEncoder().encode(data).byteLength > MAX_FRAME_BYTES) throw new Error('Invalid text frame')
      const value: unknown = JSON.parse(data)
      if (!object(value) || typeof value.type !== 'string') throw new Error('Invalid frame')
      frame = value
    } catch {
      this.halt({ code: 'INVALID_FRAME', message: 'Máy chủ gửi khung tin nhắn không hợp lệ.', retryable: false })
      return
    }
    const requestId = typeof frame.request_id === 'string' ? frame.request_id : undefined
    const request = requestId ? this.requests.get(requestId) : undefined
    if (frame.type === 'error') {
      if (typeof frame.code !== 'string' || typeof frame.message !== 'string' || typeof frame.retryable !== 'boolean' ||
        (frame.request_id !== null && typeof frame.request_id !== 'string')) return this.invalidFrame()
      if (requestId && !request) return
      const error = { code: frame.code, message: frame.message, retryable: frame.retryable }
      if (frame.code === 'UNAUTHENTICATED') return this.haltUnauthorized()
      if (requestId) this.finishRequest(requestId)
      if (request?.kind === 'send' && request.clientMessageId) {
        const record = this.pending.get(request.clientMessageId)
        if (record) this.failPending(record, error.message, error.retryable)
      } else if (request?.kind === 'authenticate') {
        if (error.retryable) this.scheduleReconnect()
        else this.halt(error)
        return
      } else if (request?.kind === 'subscribe' && request.conversationId) {
        const room = this.rooms.get(request.conversationId)
        if (room) this.failRoom(room, error.message, error.retryable)
        if (!this.activeConversation || this.activeConversation === request.conversationId) {
          this.state('error', error.message)
        }
      }
      this.options.onError(error)
      return
    }
    if (frame.type === 'session.ready') {
      if (request?.kind !== 'authenticate' || !requestId) return
      if (typeof frame.session_id !== 'string' || typeof frame.expires_at !== 'string' || typeof frame.user_id !== 'string') return this.invalidFrame()
      if (frame.user_id !== this.options.userId) return this.haltUnauthorized()
      const expiresAt = Date.parse(frame.expires_at)
      if (!Number.isFinite(expiresAt)) return this.invalidFrame()
      if (expiresAt <= Date.now()) return this.haltUnauthorized()
      this.finishRequest(requestId)
      this.finishRequest('opening')
      this.authenticated = true
      this.expiresAt = expiresAt
      this.expiryTimer = setTimeout(() => this.haltUnauthorized(), Math.min(expiresAt - Date.now(), 2_147_483_647))
      if (!this.rooms.size) this.markConnected()
      for (const room of this.rooms.values()) this.subscribeRoom(room)
      return
    }
    if (!this.authenticated) return this.invalidFrame()
    if (frame.type === 'conversation.subscribed') {
      if (request?.kind !== 'subscribe' || !requestId || frame.conversation_id !== request.conversationId) return
      if (!sequence(frame.latest_seq)) return this.invalidFrame()
      this.finishRequest(requestId)
      const room = this.rooms.get(request.conversationId!)
      if (!room || room.subscribeRequestId !== requestId) return
      room.status = 'syncing'
      room.latestSeq = Math.max(room.latestSeq, room.lastSeenSeq, frame.latest_seq)
      if (!this.activeConversation || this.activeConversation === room.id) this.state('syncing')
      void this.backfill(room, frame.latest_seq, this.generation)
      return
    }
    if (frame.type === 'conversation.unsubscribed') {
      if (request?.kind === 'unsubscribe' && requestId && frame.conversation_id === request.conversationId) this.finishRequest(requestId)
      return
    }
    if (frame.type === 'message.ack') {
      if (request?.kind !== 'send' || !requestId) return
      if (!isMessage(frame.message) || typeof frame.replayed !== 'boolean' ||
        frame.message.client_message_id !== request.clientMessageId || frame.message.conversation_id !== request.conversationId ||
        frame.message.sender.id !== this.options.userId) return this.invalidFrame()
      const pending = this.pending.get(request.clientMessageId!)
      if (pending && !matchesPendingContent(frame.message, pending.content)) return this.invalidFrame()
      this.finishRequest(requestId)
      this.deliverBatch([frame.message])
      this.markConnected()
      return
    }
    if (frame.type === 'message.created') {
      if (!isMessage(frame.message)) return this.invalidFrame()
      const room = this.rooms.get(frame.message.conversation_id)
      if (!room) return
      if (room.status !== 'ready') {
        room.buffer.set(frame.message.id, frame.message)
        room.latestSeq = Math.max(room.latestSeq, frame.message.seq)
      } else {
        const isFreshLive = !this.seen.has(frame.message.id)
        this.deliverBatch([frame.message])
        if (!this.activeConversation || this.rooms.get(this.activeConversation)?.status === 'ready') {
          this.state('connected')
        }
        if (isFreshLive && this.seen.has(frame.message.id)) {
          this.options.onLiveMessage?.(frame.message)
        }
      }
      return
    }
    if (frame.type === 'read_state.updated') {
      if (
        typeof frame.conversation_id !== 'string' ||
        typeof frame.reader_id !== 'string' ||
        !sequence(frame.last_read_seq)
      ) {
        return this.invalidFrame()
      }
      this.options.onReadUpdate?.({
        conversationId: frame.conversation_id,
        readerId: frame.reader_id,
        lastReadSeq: frame.last_read_seq,
      })
      return
    }
    this.invalidFrame()
  }

  private invalidFrame(): void {
    this.halt({ code: 'INVALID_FRAME', message: 'Phản hồi WebSocket không đúng hợp đồng.', retryable: false })
  }

  private subscribeRoom(room: Room): void {
    room.controller?.abort()
    room.controller = undefined
    room.status = 'subscribing'
    room.buffer.clear()
    if (!this.activeConversation || this.activeConversation === room.id) this.state('syncing')
    room.subscribeRequestId = this.writeRequest('subscribe', { type: 'conversation.subscribe', conversation_id: room.id }, { conversationId: room.id })
  }

  private async backfill(room: Room, snapshot: number, generation: number): Promise<void> {
    const controller = new AbortController()
    room.controller = controller
    const current = () => !this.stopped && !controller.signal.aborted && generation === this.generation && this.rooms.get(room.id) === room
    let cursor = room.lastSeenSeq
    let pages = 0
    const collected = new Map<string, Message>()
    try {
      while (cursor < snapshot) {
        if (++pages > MAX_BACKFILL_PAGES) throw new Error('Lịch sử quá dài để đồng bộ. Vui lòng tải lại cuộc trò chuyện.')
        const page = await this.options.fetchMessages(room.id, { after_seq: cursor, through_seq: snapshot, limit: 100, signal: controller.signal })
        if (!current()) return
        if (!page || !Array.isArray(page.items) || typeof page.has_more !== 'boolean' ||
          page.items.some(item => !isMessage(item) || item.conversation_id !== room.id)) throw new Error('Lịch sử trả về không hợp lệ.')
        const items = page.items.filter(item => item.seq > cursor && item.seq <= snapshot)
        if (items.length > 0) {
          for (const item of items) collected.set(item.id, item)
          cursor = Math.max(...items.map(item => item.seq))
        }
        if (page.has_more) {
          if (items.length === 0) throw new Error('Chưa tải đủ phần lịch sử bị thiếu. Hãy thử kết nối lại.')
        } else {
          room.lastSeenSeq = Math.max(room.lastSeenSeq, snapshot, cursor)
          break
        }
      }
      if (!current()) return
      for (const item of room.buffer.values()) collected.set(item.id, item)
      room.buffer.clear()
      const merged = [...collected.values()].sort((a, b) => a.seq - b.seq)
      this.deliverBatch(merged)
      if (merged.length > 0) this.options.onBackfill?.(merged)
      room.status = 'ready'
      room.controller = undefined
      this.markConnected()
      this.flushPending(room.id)
    } catch (error) {
      if (!current() || isAbortError(error)) return
      const message = error instanceof Error ? error.message : 'Không thể đồng bộ lịch sử. Vui lòng thử kết nối lại.'
      this.failRoom(room, message, true)
      if (!this.activeConversation || this.activeConversation === room.id) this.state('error', message)
      this.options.onError({ code: 'CHAT_UNAVAILABLE', message, retryable: true })
    }
  }

  private failRoom(room: Room, message: string, retryable: boolean): void {
    room.status = 'failed'
    for (const record of this.pending.values()) {
      if (record.conversationId === room.id && record.status === 'sending') this.failPending(record, message, retryable)
    }
  }

  private deliverBatch(messages: Message[]): void {
    if (messages.length === 0) return
    const sorted = [...new Map(messages.map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq)
    const deliverable: Message[] = []
    let pendingRemoved = false
    for (const message of sorted) {
      const record = this.pending.get(message.client_message_id)
      if (record && message.sender.id === this.options.userId && record.conversationId === message.conversation_id) {
        if (!matchesPendingContent(message, record.content)) {
          const conflictMessage = 'Mã tin nhắn đã được dùng cho nội dung khác.'
          this.failPending(record, conflictMessage, false)
          this.options.onError({ code: 'CLIENT_MESSAGE_ID_CONFLICT', message: conflictMessage, retryable: false })
          continue
        }
        if (record.requestId) this.finishRequest(record.requestId)
        this.pending.delete(record.clientMessageId)
        pendingRemoved = true
      }
      const room = this.rooms.get(message.conversation_id)
      if (room) {
        room.lastSeenSeq = Math.max(room.lastSeenSeq, message.seq)
        room.latestSeq = Math.max(room.latestSeq, message.seq)
      }
      if (this.seen.has(message.id)) continue
      this.seen.add(message.id)
      deliverable.push(message)
    }
    if (pendingRemoved) this.notifyPending()
    if (deliverable.length > 0) {
      this.options.onMessages?.(deliverable)
      if (this.options.onMessage) {
        for (const message of deliverable) this.options.onMessage(message)
      }
    }
  }

  private flushPending(conversationId: string): void {
    if (!this.authenticated || this.rooms.get(conversationId)?.status !== 'ready') return
    for (const record of this.pending.values()) {
      if (record.conversationId !== conversationId || record.status !== 'sending' || !record.needsReplay || record.requestId) continue
      record.needsReplay = false
      this.writeRequest('send', {
        type: 'message.send', conversation_id: conversationId,
        client_message_id: record.clientMessageId, content: record.content,
      }, { conversationId, clientMessageId: record.clientMessageId })
    }
  }

  private markConnected(): void {
    if (this.activeConversation) {
      const activeRoom = this.rooms.get(this.activeConversation)
      if (activeRoom && activeRoom.status !== 'ready') return
    } else if ([...this.rooms.values()].some(room => room.status !== 'ready')) {
      return
    }
    this.reconnectAttempt = 0
    this.state('connected')
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.unauthorized || this.reconnectTimer) return
    this.teardownTransport()
    if (this.reconnectAttempt >= RECONNECT_DELAYS.length) {
      this.exhausted = true
      this.state('offline', 'Không thể kết nối. Vui lòng thử lại.')
      for (const record of this.pending.values()) if (record.status === 'sending') this.failPending(record, 'Chưa kết nối được máy chủ. Hãy kết nối lại rồi thử gửi lại.', true)
      return
    }
    this.state('reconnecting')
    const delay = RECONNECT_DELAYS[this.reconnectAttempt++]
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.openSocket(true)
    }, delay)
  }

  private teardownTransport(): void {
    this.generation += 1
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.expiryTimer)
    this.reconnectTimer = undefined
    this.expiryTimer = undefined
    this.detach?.()
    this.detach = undefined
    const socket = this.socket
    this.socket = undefined
    this.authenticated = false
    for (const request of this.requests.values()) clearTimeout(request.timer)
    this.requests.clear()
    for (const room of this.rooms.values()) {
      room.controller?.abort()
      room.controller = undefined
      room.status = 'idle'
      room.buffer.clear()
    }
    for (const record of this.pending.values()) {
      record.requestId = undefined
      if (record.status === 'sending') record.needsReplay = true
    }
    try { socket?.close(1000, 'Client reconnect or cleanup') } catch { /* Already closed. */ }
  }

  private halt(error: RealtimeError): void {
    this.stopped = true
    this.teardownTransport()
    for (const record of this.pending.values()) if (record.status === 'sending') this.failPending(record, error.message, error.retryable)
    this.state('error', error.message)
    this.options.onError(error)
  }

  private haltUnauthorized(): void {
    if (this.unauthorized) return
    this.unauthorized = true
    this.halt({ code: 'UNAUTHENTICATED', message: 'Phiên đăng nhập đã hết hạn hoặc không khớp tài khoản. Vui lòng đăng nhập lại.', retryable: false })
    this.options.onUnauthorized?.()
  }
}
