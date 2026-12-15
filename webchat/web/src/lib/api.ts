export interface PublicUser {
  id: string
  username: string
}

export interface PublicUserV2 {
  id: string
  username: string
  display_name: string
  auth_provider: 'local' | 'google'
  created_at: string
}

export interface Credentials {
  username: string
  password: string
  display_name?: string
}

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token?: string
  refresh_expires_in?: number
  user: PublicUser
}

export interface RevokeResponse {
  revoked: number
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

export interface GroupConversation {
  id: string
  type: 'group'
  name: string
  created_by: PublicUser
  member_count: number
  created_at: string
}

export type Conversation = DirectConversation | GroupConversation

export interface GroupCreateInput {
  name: string
  member_ids: string[]
}

export type AttachmentKind = 'audio' | 'file'

export type OutgoingContent =
  | { type: 'text'; text: string }
  | { type: AttachmentKind; attachment_id: string }

export interface SearchMessagesOptions {
  q: string
  limit?: number
  before_seq?: number
  signal?: AbortSignal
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

export interface OpenReadState extends ReadState {
  opened_unread_count: number
}

export interface PeerReadReceipt {
  peer_last_read_seq: number
}

export interface SummaryRange {
  start_at: string
  end_before: string
  limit?: number
}

export interface MessageSummary {
  status: 'ready' | 'empty'
  summary: string | null
  source_count: number
  omitted_count: number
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
  INVALID_MEMBERS: 'Danh sách thành viên chưa hợp lệ (cần chọn ít nhất 2 người bạn).',
  UNSUPPORTED_MEDIA_TYPE: 'Định dạng tệp hoặc bản ghi âm không được hỗ trợ.',
  GOOGLE_DISABLED: 'Đăng nhập Google chưa được bật trên máy chủ.',
  GOOGLE_UNAVAILABLE: 'Dịch vụ đăng nhập Google tạm thời không khả dụng. Vui lòng thử lại.',
  GOOGLE_CODE_INVALID: 'Mã xác thực Google không hợp lệ hoặc đã hết hạn.',
  OAUTH_STATE_INVALID: 'Phiên xác thực Google không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.',
  INVALID_ATTACHMENT: 'Tệp đính kèm không hợp lệ hoặc bản ghi âm vượt quá 300 giây.',
  ATTACHMENT_NOT_FOUND: 'Không tìm thấy tệp đính kèm hoặc tệp đã hết hạn.',
  ATTACHMENT_KIND_MISMATCH: 'Loại tệp đính kèm không khớp với tin nhắn.',
  ATTACHMENT_IN_USE: 'Tệp đính kèm này đã được sử dụng.',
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
  apiVersion?: 'v1' | 'v2'
  body?: unknown
  accessToken?: string
  credentials?: RequestCredentials
  headers?: Record<string, string>
  signal?: AbortSignal
}

async function fetchApi(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted || isAbortError(error)) throw error
    throw new ApiError('NETWORK_ERROR')
  }
}

async function readErrorResponse(response: Response, signal?: AbortSignal): Promise<never> {
  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    throw new ApiError('HTTP_ERROR', response.status)
  }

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

async function request<T>(
  path: string,
  { method = 'GET', apiVersion = 'v1', body, accessToken, credentials, headers, signal }: RequestOptions = {},
): Promise<T> {
  const isFormData = body instanceof FormData
  const response = await fetchApi(`${apiBaseUrl}/api/${apiVersion}${path}`, {
    method,
    ...(credentials ? { credentials } : {}),
    headers: {
      Accept: 'application/json',
      ...(body === undefined || isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : isFormData ? body : JSON.stringify(body),
    signal,
  })

  // Invalidate even when an intermediary returns an empty/non-JSON 401 body.
  if (response.status === 401 && accessToken) onUnauthorized?.(accessToken)

  // DELETE friendship is idempotent and returns 204 without JSON.
  if (response.status === 204) return undefined as T

  if (!response.ok) return readErrorResponse(response, signal)

  try {
    return (await response.json()) as T
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    throw new ApiError('INVALID_RESPONSE', response.status)
  }
}

function validateUser(user: PublicUser): PublicUser {
  if (!user || typeof user.id !== 'string' || !user.id || typeof user.username !== 'string' || !user.username) {
    throw new ApiError('INVALID_RESPONSE')
  }
  return user
}

function validateTokenResponse(result: TokenResponse): TokenResponse {
  if (
    !result ||
    typeof result.access_token !== 'string' ||
    !result.access_token ||
    result.token_type !== 'Bearer' ||
    !Number.isFinite(result.expires_in) ||
    result.expires_in <= 0
  ) throw new ApiError('INVALID_RESPONSE')
  return result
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
    return validateTokenResponse(await request<TokenResponse>('/auth/login', { method: 'POST', body: credentials, signal }))
  },

  async checkGoogleAuthStart(signal?: AbortSignal): Promise<string> {
    const startUrl = `${apiBaseUrl}/api/v1/auth/google/start`
    const response = await fetchApi(startUrl, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      signal,
    })
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return startUrl
    }
    if (!response.ok) return readErrorResponse(response, signal)
    return response.url || startUrl
  },

  async googleExchange(code: string, state: string, signal?: AbortSignal): Promise<TokenResponse> {
    return validateTokenResponse(
      await request<TokenResponse>('/auth/google/exchange', {
        method: 'POST',
        credentials: 'include',
        body: { code, state },
        signal,
      }),
    )
  },

  async refreshSession(refreshToken: string, signal?: AbortSignal): Promise<TokenResponse> {
    return validateTokenResponse(
      await request<TokenResponse>('/auth/refresh', {
        method: 'POST',
        body: { refresh_token: refreshToken },
        signal,
      }),
    )
  },

  async logout(refreshToken: string, accessToken?: string, signal?: AbortSignal): Promise<void> {
    await request<void>('/auth/logout', {
      method: 'POST',
      body: { refresh_token: refreshToken },
      accessToken,
      signal,
    })
  },

  async revokeTokens(
    accessToken: string,
    { refreshToken, revokeAll }: { refreshToken?: string; revokeAll?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<RevokeResponse> {
    return request<RevokeResponse>('/auth/revoke', {
      method: 'POST',
      body: {
        ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
        ...(revokeAll !== undefined ? { revoke_all: revokeAll } : {}),
      },
      accessToken,
      signal,
    })
  },

  async getMe(accessToken: string, signal?: AbortSignal): Promise<PublicUser> {
    return validateUser(await request<PublicUser>('/users/me', { accessToken, signal }))
  },

  async getMeV2(accessToken: string, signal?: AbortSignal): Promise<PublicUserV2> {
    const profile = await request<PublicUserV2>('/users/me', { apiVersion: 'v2', accessToken, signal })
    validateUser(profile)
    if (typeof profile.display_name !== 'string' || !profile.display_name) {
      throw new ApiError('INVALID_RESPONSE')
    }
    return profile
  },

  async updateProfileV2(accessToken: string, displayName: string, signal?: AbortSignal): Promise<PublicUserV2> {
    const profile = await request<PublicUserV2>('/users/me', {
      method: 'PATCH',
      apiVersion: 'v2',
      body: { display_name: displayName },
      accessToken,
      signal,
    })
    validateUser(profile)
    if (typeof profile.display_name !== 'string' || !profile.display_name) {
      throw new ApiError('INVALID_RESPONSE')
    }
    return profile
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

  createGroupConversation(
    accessToken: string,
    input: GroupCreateInput,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<GroupConversation> {
    return request('/conversations/groups', {
      method: 'POST',
      body: { name: input.name, member_ids: input.member_ids },
      accessToken,
      headers: { 'Idempotency-Key': idempotencyKey },
      signal,
    })
  },

  getConversation(accessToken: string, conversationId: string, signal?: AbortSignal): Promise<Conversation> {
    return request(`/conversations/${encodeURIComponent(conversationId)}`, { accessToken, signal })
  },

  listConversationMembers(
    accessToken: string,
    conversationId: string,
    { signal, ...query }: PageOptions = {},
  ): Promise<Page<PublicUser>> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/members${queryString(query)}`, {
      accessToken,
      signal,
    })
  },

  addGroupMembers(
    accessToken: string,
    conversationId: string,
    memberIds: string[],
    signal?: AbortSignal,
  ): Promise<GroupConversation> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/members`, {
      method: 'POST',
      body: { member_ids: memberIds },
      accessToken,
      signal,
    })
  },

  listConversations(accessToken: string, { signal, ...query }: PageOptions = {}): Promise<Page<Conversation>> {
    return request(`/conversations${queryString(query)}`, { accessToken, signal })
  },

  listMessages(accessToken: string, conversationId: string, { signal, ...query }: HistoryOptions = {}): Promise<MessagePage> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/messages${queryString(query)}`, { accessToken, signal })
  },

  searchMessages(
    accessToken: string,
    conversationId: string,
    { signal, ...query }: SearchMessagesOptions,
  ): Promise<MessagePage> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/messages/search${queryString(query)}`, {
      accessToken,
      signal,
    })
  },

  uploadAttachment(
    accessToken: string,
    conversationId: string,
    kind: AttachmentKind,
    file: Blob,
    fileName?: string,
    signal?: AbortSignal,
  ): Promise<Attachment> {
    const form = new FormData()
    form.append('kind', kind)
    const resolvedName =
      fileName ?? (file instanceof File && file.name ? file.name : kind === 'audio' ? 'recording.webm' : 'attachment.bin')
    // Backend MultiPartParser enforces max_files=1, max_fields=1, so only append kind and file.
    form.append('file', file, resolvedName)
    return request<Attachment>(`/conversations/${encodeURIComponent(conversationId)}/attachments`, {
      method: 'POST',
      body: form,
      accessToken,
      signal,
    })
  },

  async downloadAttachment(
    accessToken: string,
    conversationId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const response = await fetchApi(
      `${apiBaseUrl}/api/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal,
      },
    )
    if (response.status === 401 && accessToken) onUnauthorized?.(accessToken)
    if (!response.ok) return readErrorResponse(response, signal)
    try {
      return await response.blob()
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      throw new ApiError('INVALID_RESPONSE', response.status)
    }
  },

  async synthesizeSpeech(accessToken: string, text: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetchApi(`${apiBaseUrl}/api/v1/tts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ text }),
      signal,
    })
    if (response.status === 401 && accessToken) onUnauthorized?.(accessToken)
    if (!response.ok) return readErrorResponse(response, signal)
    try {
      return await response.blob()
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      throw new ApiError('INVALID_RESPONSE', response.status)
    }
  },

  openConversationReadState(
    accessToken: string,
    conversationId: string,
    visitId: string,
    signal?: AbortSignal,
  ): Promise<OpenReadState> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state/open`, {
      method: 'POST',
      body: { visit_id: visitId },
      accessToken,
      signal,
    })
  },

  getReadState(accessToken: string, conversationId: string, signal?: AbortSignal): Promise<ReadState> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state`, { accessToken, signal })
  },

  getPeerReadReceipt(accessToken: string, conversationId: string, signal?: AbortSignal): Promise<PeerReadReceipt> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state/receipt`, { accessToken, signal })
  },

  putReadState(accessToken: string, conversationId: string, throughSeq: number, signal?: AbortSignal): Promise<ReadState> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/read-state`, {
      method: 'PUT', body: { through_seq: throughSeq }, accessToken, signal,
    })
  },

  createUnreadSummary(
    accessToken: string,
    conversationId: string,
    signal?: AbortSignal,
    visitId?: string,
  ): Promise<UnreadSummary> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/unread-summary`, {
      method: 'POST',
      body: visitId ? { visit_id: visitId } : undefined,
      accessToken,
      signal,
    })
  },

  createConversationSummary(
    accessToken: string,
    conversationId: string,
    range: SummaryRange,
    signal?: AbortSignal,
  ): Promise<MessageSummary> {
    return request(`/conversations/${encodeURIComponent(conversationId)}/summary`, {
      method: 'POST',
      body: range,
      accessToken,
      signal,
    })
  },
}
