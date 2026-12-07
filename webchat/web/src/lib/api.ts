export interface PublicUser {
  id: string
  username: string
}

export interface Credentials {
  username: string
  password: string
}

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  user: PublicUser
}

export interface DirectConversation {
  id: string
  type: 'direct'
  peer: PublicUser
  created_at: string
}

export type FriendRequestStatus = 'pending' | 'accepted' | 'declined' | 'cancelled'
export type FriendRequestDecision = Exclude<FriendRequestStatus, 'pending'>

export interface FriendRequest {
  id: string
  sender: PublicUser
  recipient: PublicUser
  status: FriendRequestStatus
  created_at: string
}

export type Conversation =
  | DirectConversation
  | {
      id: string
      type: 'group'
      name: string
      created_by: PublicUser
      member_count: number
      created_at: string
    }

export interface Attachment {
  id: string
  kind: 'audio' | 'file'
  file_name: string
  media_type: string
  byte_size: number
  duration_ms?: number
}

export interface Message {
  id: string
  conversation_id: string
  seq: number
  sender: PublicUser
  created_at: string
  client_message_id: string
  content: { type: 'text'; text: string } | { type: 'file' | 'audio'; attachment: Attachment }
}

export interface Page<T> {
  items: T[]
  next_cursor: string | null
}

export interface MessagePage {
  items: Message[]
  has_more: boolean
}

export interface ReadState {
  last_read_seq: number
  latest_seq: number
  unread_text_count: number
}

export interface UnreadSummary {
  status: 'ready' | 'empty'
  summary: string | null
  source_count: number
  omitted_count: number
  last_read_seq: number
  snapshot_seq: number
  source_from_seq: number | null
  source_to_seq: number | null
}

export interface ErrorField {
  field: string
  reason: string
}

export interface ErrorResponse {
  request_id: string
  error: { code: string; message: string; fields?: ErrorField[]; related_id?: string }
}

const messages: Record<string, string> = {
  INVALID_CREDENTIALS: 'Tên đăng nhập hoặc mật khẩu chưa đúng.',
  UNAUTHENTICATED: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.',
  USERNAME_TAKEN: 'Tên đăng nhập đã được sử dụng. Hãy chọn tên khác.',
  USER_NOT_FOUND: 'Không tìm thấy người dùng này.',
  SELF_INVITE: 'Bạn không thể gửi lời mời kết bạn cho chính mình.',
  ALREADY_FRIENDS: 'Hai bạn đã là bạn bè.',
  INCOMING_REQUEST_EXISTS: 'Người này đã gửi lời mời cho bạn. Hãy kiểm tra lời mời đã nhận.',
  ACTION_FORBIDDEN: 'Bạn không có quyền thực hiện thao tác này với lời mời.',
  REQUEST_NOT_FOUND: 'Không tìm thấy lời mời kết bạn này.',
  REQUEST_CLOSED: 'Lời mời đã được xử lý. Vui lòng tải lại danh sách.',
  FRIENDSHIP_REQUIRED: 'Hai bạn cần kết bạn trước khi bắt đầu trò chuyện.',
  SELF_CONVERSATION: 'Bạn không thể mở cuộc trò chuyện với chính mình.',
  VALIDATION_ERROR: 'Thông tin chưa hợp lệ. Vui lòng kiểm tra lại.',
  CONVERSATION_NOT_FOUND: 'Không tìm thấy cuộc trò chuyện này.',
  INVALID_CURSOR: 'Không thể tải trang tiếp theo. Vui lòng tải lại danh sách.',
  IDENTITY_UNAVAILABLE: 'Dịch vụ tài khoản đang bận. Vui lòng thử lại.',
  SOCIAL_UNAVAILABLE: 'Dịch vụ hội thoại đang bận. Vui lòng thử lại.',
  CHAT_UNAVAILABLE: 'Dịch vụ tin nhắn đang bận. Vui lòng thử lại.',
  READ_AHEAD: 'Mốc đọc vượt quá tin nhắn mới nhất. Vui lòng tải lại cuộc trò chuyện.',
  SUMMARY_UNAVAILABLE: 'Chưa thể tóm tắt tin chưa đọc. Vui lòng thử lại sau.',
  RATE_LIMITED: 'Bạn thao tác quá nhanh. Vui lòng thử lại sau ít giây.',
  INTERNAL_ERROR: 'Máy chủ gặp sự cố tạm thời. Vui lòng thử lại.',
  NOT_FOUND: 'Không tìm thấy tài nguyên yêu cầu.',
  UPLOAD_TOO_LARGE: 'Tệp tải lên vượt quá dung lượng cho phép.',
  CLIENT_MESSAGE_ID_CONFLICT: 'Mã tin nhắn đã được dùng cho nội dung khác.',
  IDEMPOTENCY_CONFLICT: 'Yêu cầu lặp lại không khớp dữ liệu ban đầu.',
  INVALID_RANGE: 'Phạm vi truy vấn tin nhắn không hợp lệ.',
  NETWORK_ERROR: 'Không kết nối được máy chủ. Kiểm tra kết nối và máy chủ API rồi thử lại.',
  INVALID_RESPONSE: 'Máy chủ trả về dữ liệu không hợp lệ. Vui lòng thử lại.',
}

export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly fields: ErrorField[]
  readonly requestId?: string
  readonly relatedId?: string

  constructor(code: string, status = 0, fallback?: string, fields: ErrorField[] = [], requestId?: string, relatedId?: string) {
    super(messages[code] ?? fallback ?? 'Đã có lỗi xảy ra. Vui lòng thử lại.')
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.fields = fields
    this.requestId = requestId
    this.relatedId = relatedId
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Đã có lỗi xảy ra. Vui lòng thử lại.'
}

export function isAbortError(error: unknown): boolean {
  // DOMException and errors from another window do not always share Error's prototype.
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

/** Environment value is the server origin, without /api/v1. An empty value uses the same origin. */
export const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL ?? 'http://127.0.0.1:8080').trim().replace(/\/+$/, '')

type UnauthorizedHandler = (accessToken: string) => void
let onUnauthorized: UnauthorizedHandler | undefined

/** Token is included so a late response cannot log out a newer session. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler): () => void {
  onUnauthorized = handler
  return () => {
    if (onUnauthorized === handler) onUnauthorized = undefined
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  accessToken?: string
  signal?: AbortSignal
}

async function request<T>(path: string, { method = 'GET', body, accessToken, signal }: RequestOptions = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${apiBaseUrl}/api/v1${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    throw new ApiError('NETWORK_ERROR')
  }

  // Invalidate even when an intermediary returns an empty/non-JSON 401 body.
  if (response.status === 401 && accessToken) onUnauthorized?.(accessToken)

  // DELETE friendship is idempotent and returns 204 without JSON.
  if (response.status === 204) return undefined as T

  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    throw new ApiError(response.ok ? 'INVALID_RESPONSE' : 'HTTP_ERROR', response.status)
  }

  if (!response.ok) {
    const failure = data as Partial<ErrorResponse> | null
    const detail = failure && typeof failure === 'object' ? failure.error : undefined
    throw new ApiError(
      typeof detail?.code === 'string' ? detail.code : 'HTTP_ERROR',
      response.status,
      typeof detail?.message === 'string' ? detail.message : undefined,
      Array.isArray(detail?.fields) ? detail.fields : [],
      typeof failure?.request_id === 'string' ? failure.request_id : undefined,
      typeof detail?.related_id === 'string' ? detail.related_id : undefined,
    )
  }
  return data as T
}

function validateUser(user: PublicUser): PublicUser {
  if (!user || typeof user.id !== 'string' || !user.id || typeof user.username !== 'string' || !user.username) {
    throw new ApiError('INVALID_RESPONSE')
  }
  return user
}

function queryString(query: Record<string, string | number | undefined>): string {
  const values = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) values.set(key, String(value))
  }
  const queryText = values.toString()
  return queryText ? `?${queryText}` : ''
}

export interface PageOptions {
  cursor?: string
  limit?: number
  signal?: AbortSignal
}

export interface FriendRequestOptions extends PageOptions {
  direction: 'incoming' | 'outgoing'
  status?: FriendRequestStatus
}

interface HistoryOptions {
  before_seq?: number
  after_seq?: number
  through_seq?: number
  limit?: number
  signal?: AbortSignal
}

export const api = {
  async register(credentials: Credentials, signal?: AbortSignal): Promise<PublicUser> {
    return validateUser(await request<PublicUser>('/auth/register', { method: 'POST', body: credentials, signal }))
  },

  async login(credentials: Credentials, signal?: AbortSignal): Promise<TokenResponse> {
    const result = await request<TokenResponse>('/auth/login', { method: 'POST', body: credentials, signal })
    if (
      !result ||
      typeof result.access_token !== 'string' ||
      !result.access_token ||
      result.token_type !== 'Bearer' ||
      !Number.isFinite(result.expires_in) ||
      result.expires_in <= 0
    ) throw new ApiError('INVALID_RESPONSE')
    return result
  },

  async getMe(accessToken: string, signal?: AbortSignal): Promise<PublicUser> {
    return validateUser(await request<PublicUser>('/users/me', { accessToken, signal }))
  },

  async getUserByUsername(accessToken: string, username: string, signal?: AbortSignal): Promise<PublicUser> {
    return validateUser(await request<PublicUser>(`/users/by-username/${encodeURIComponent(username)}`, { accessToken, signal }))
  },

  listFriends(accessToken: string, { signal, ...query }: PageOptions = {}): Promise<Page<PublicUser>> {
    return request(`/friends${queryString(query)}`, { accessToken, signal })
  },

  listFriendRequests(accessToken: string, { signal, ...query }: FriendRequestOptions): Promise<Page<FriendRequest>> {
    return request(`/friend-requests${queryString(query)}`, { accessToken, signal })
  },

  createFriendRequest(accessToken: string, recipientId: string, signal?: AbortSignal): Promise<FriendRequest> {
    return request('/friend-requests', { method: 'POST', body: { recipient_id: recipientId }, accessToken, signal })
  },

  decideFriendRequest(accessToken: string, requestId: string, status: FriendRequestDecision, signal?: AbortSignal): Promise<FriendRequest> {
    return request(`/friend-requests/${encodeURIComponent(requestId)}`, { method: 'PATCH', body: { status }, accessToken, signal })
  },

  deleteFriend(accessToken: string, friendId: string, signal?: AbortSignal): Promise<void> {
    return request(`/friends/${encodeURIComponent(friendId)}`, { method: 'DELETE', accessToken, signal })
  },

  putDirectConversation(accessToken: string, friendId: string, signal?: AbortSignal): Promise<DirectConversation> {
    return request(`/conversations/direct/${encodeURIComponent(friendId)}`, { method: 'PUT', accessToken, signal })
  },

  listConversations(accessToken: string, { signal, ...query }: PageOptions = {}): Promise<Page<Conversation>> {
    return request(`/conversations${queryString(query)}`, { accessToken, signal })
  },

  listMessages(accessToken: string, conversationId: string, { signal, ...query }: HistoryOptions = {}): Promise<MessagePage> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/messages${queryString(query)}`, { accessToken, signal })
  },

  getReadState(accessToken: string, conversationId: string, signal?: AbortSignal): Promise<ReadState> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state`, { accessToken, signal })
  },

  putReadState(accessToken: string, conversationId: string, throughSeq: number, signal?: AbortSignal): Promise<ReadState> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state`, {
      method: 'PUT', body: { through_seq: throughSeq }, accessToken, signal,
    })
  },

  createUnreadSummary(accessToken: string, conversationId: string, signal?: AbortSignal): Promise<UnreadSummary> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/unread-summary`, { method: 'POST', accessToken, signal })
  },
}
