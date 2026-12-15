import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, apiBaseUrl, ApiError, setUnauthorizedHandler } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('API contract', () => {
  it('defaults apiBaseUrl to the live gateway origin http://127.0.0.1:8080', () => {
    expect(apiBaseUrl).toBe('http://127.0.0.1:8080')
  })

  it('preserves an explicit empty VITE_API_BASE_URL for same-origin builds', async () => {
    vi.stubEnv('VITE_API_BASE_URL', '')
    vi.resetModules()
    const { apiBaseUrl: sameOriginBaseUrl } = await import('./api')
    expect(sameOriginBaseUrl).toBe('')
  })

  it('sends the unchanged password as JSON and never authorizes the login request', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: 'opaque-token', token_type: 'Bearer', expires_in: 3600,
      user: { id: 'user-1', username: 'long' },
    })))
    vi.stubGlobal('fetch', fetch)
    await api.login({ username: 'long', password: '  password  ' })
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/auth/login`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ username: 'long', password: '  password  ' }),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('fetches the current user with the bearer token and caller cancellation signal', async () => {
    const user = { id: 'canonical-id', username: 'long' }
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(user)))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.getMe('opaque-token', controller.signal)).resolves.toEqual(user)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/users/me`, expect.objectContaining({
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token' }, signal: controller.signal,
    }))
  })

  it('branches on error.code and preserves field errors and request id', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      request_id: 'request-42', error: { code: 'USERNAME_TAKEN', message: 'Arbitrary server wording', fields: [{ field: 'username', reason: 'taken' }] },
    }), { status: 409 })))
    await expect(api.register({ username: 'long', password: 'Example123!' })).rejects.toMatchObject({
      code: 'USERNAME_TAKEN', status: 409, message: 'Tên đăng nhập đã được sử dụng. Hãy chọn tên khác.',
      requestId: 'request-42', fields: [{ field: 'username', reason: 'taken' }],
    })
  })

  it.each([
    ['RATE_LIMITED', 429, 'Bạn thao tác quá nhanh. Vui lòng thử lại sau ít giây.'],
    ['INTERNAL_ERROR', 500, 'Máy chủ gặp sự cố tạm thời. Vui lòng thử lại.'],
    ['NOT_FOUND', 404, 'Không tìm thấy tài nguyên yêu cầu.'],
    ['UPLOAD_TOO_LARGE', 413, 'Tệp tải lên vượt quá dung lượng cho phép.'],
    ['CLIENT_MESSAGE_ID_CONFLICT', 409, 'Mã tin nhắn đã được dùng cho nội dung khác.'],
    ['IDEMPOTENCY_CONFLICT', 409, 'Yêu cầu lặp lại không khớp dữ liệu ban đầu.'],
    ['INVALID_RANGE', 400, 'Phạm vi truy vấn tin nhắn không hợp lệ.'],
  ] as const)('maps live error code %s (HTTP %s) to a Vietnamese message', async (code, status, expectedMessage) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      request_id: 'req-live', error: { code, message: 'Raw backend message' },
    }), { status })))
    await expect(api.getMe('token')).rejects.toMatchObject({
      code, status, requestId: 'req-live', message: expectedMessage,
    })
  })

  it('invalidates protected sessions even for an empty 401 response', async () => {
    const unauthorized = vi.fn()
    const cleanup = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    try {
      await expect(api.getMe('expired-token')).rejects.toBeInstanceOf(ApiError)
      expect(unauthorized).toHaveBeenCalledWith('expired-token')
    } finally { cleanup() }
  })

  it('does not invalidate sessions when public login returns 401', async () => {
    const unauthorized = vi.fn()
    const cleanup = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'INVALID_CREDENTIALS', message: 'Wrong password' },
    }), { status: 401 })))
    try {
      await expect(api.login({ username: 'long', password: 'wrong' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' })
      expect(unauthorized).not.toHaveBeenCalled()
    } finally { cleanup() }
  })

  it('preserves AbortError instead of showing a misleading connectivity error', async () => {
    const abort = new DOMException('Aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort))
    await expect(api.getMe('token')).rejects.toBe(abort)
  })

  it('preserves cancellation while reading the response body', async () => {
    const abort = new DOMException('Aborted while reading', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => Promise.reject(abort) }))
    await expect(api.getMe('token')).rejects.toBe(abort)
  })

  it('provides a useful error when the backend is offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(api.getMe('token')).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 0 })
  })

  it('rejects malformed identity/token data before it can become an authenticated session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response('{}'))))
    await expect(api.getMe('token')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(api.login({ username: 'long', password: 'password' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  })

  it('encodes conversation ids and keeps sequence zero in history query parameters', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [], has_more: false })))
    vi.stubGlobal('fetch', fetch)
    await api.listMessages('token', 'conversation /1', { after_seq: 0, through_seq: 12, limit: 30 })
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v1/conversations/conversation%20%2F1/messages?after_seq=0&through_seq=12&limit=30`)
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('reads and updates v2 profile display_name independently from username and user id', async () => {
    const profile = {
      id: 'user-1',
      username: 'long_4821',
      display_name: 'Hoàng Long',
      auth_provider: 'google',
      created_at: '2026-04-01T10:00:00Z',
    }
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(profile)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...profile, display_name: 'Long Mới' })))
    vi.stubGlobal('fetch', fetch)

    await expect(api.getMeV2('tok')).resolves.toEqual(profile)
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v2/users/me`)

    await expect(api.updateProfileV2('tok', 'Long Mới')).resolves.toEqual({ ...profile, display_name: 'Long Mới' })
    expect(fetch.mock.calls[1][0]).toBe(`${apiBaseUrl}/api/v2/users/me`)
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ display_name: 'Long Mới' }),
    })
  })

  it('checks google oauth start and exchanges callback code with flow cookie credentials', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ type: 'opaqueredirect', status: 0, ok: false, url: '' } as Response)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'GOOGLE_DISABLED', message: 'Disabled' },
      }), { status: 501, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: 'google-jwt',
        token_type: 'Bearer',
        expires_in: 3600,
      })))
    vi.stubGlobal('fetch', fetch)

    await expect(api.checkGoogleAuthStart()).resolves.toBe(`${apiBaseUrl}/api/v1/auth/google/start`)
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'GET', credentials: 'include', redirect: 'manual' })

    await expect(api.checkGoogleAuthStart()).rejects.toMatchObject({ code: 'GOOGLE_DISABLED', status: 501 })

    const token = await api.googleExchange('auth-code', 'auth-state')
    expect(token.access_token).toBe('google-jwt')
    expect(fetch.mock.calls[2][0]).toBe(`${apiBaseUrl}/api/v1/auth/google/exchange`)
    expect(fetch.mock.calls[2][1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ code: 'auth-code', state: 'auth-state' }),
    })
  })
})
