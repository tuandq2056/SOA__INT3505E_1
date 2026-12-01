import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadState, UnreadSummary } from './api'

const conversationId = 'c1000000-0000-4000-8000-000000000001'
const emptyConversationId = 'c1000000-0000-4000-8000-000000000003'
const unread: ReadState = { last_read_seq: 10, latest_seq: 12, unread_text_count: 1 }
const caughtUp: ReadState = { last_read_seq: 12, latest_seq: 12, unread_text_count: 0 }
const summary: UnreadSummary = {
  status: 'ready', summary: 'lam đang chuẩn bị slide và phần giao diện Telegram.',
  source_count: 1, omitted_count: 0, last_read_seq: 10, snapshot_seq: 12,
  source_from_seq: 11, source_to_seq: 11,
}

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('VITE_API_MODE', 'mock')
  vi.stubEnv('VITE_API_BASE_URL', 'http://localhost:4010')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function respondWith(value: unknown, status = 200) {
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(value), { status })))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('chat REST contract', () => {
  it('loads the other-person unread count with a bearer token and cancellation signal', async () => {
    const { api, apiBaseUrl } = await import('./api')
    const fetch = respondWith(unread)
    const controller = new AbortController()
    await expect(api.getReadState('opaque-token', conversationId, controller.signal)).resolves.toEqual(unread)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/read-state`, {
      method: 'GET', body: undefined, signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token', Prefer: 'example=longUnread' },
    })
  })

  it('updates the read marker using only through_seq in a JSON PUT', async () => {
    const { api, apiBaseUrl } = await import('./api')
    const fetch = respondWith(caughtUp)
    const controller = new AbortController()
    await expect(api.putReadState('opaque-token', conversationId, 12, controller.signal)).resolves.toEqual(caughtUp)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/read-state`, {
      method: 'PUT', body: JSON.stringify({ through_seq: 12 }), signal: controller.signal,
      headers: {
        Accept: 'application/json', Authorization: 'Bearer opaque-token',
        'Content-Type': 'application/json', Prefer: 'example=longCaughtUp',
      },
    })
  })

  it('creates a summary with a bodyless POST and preserves its source range without marking read', async () => {
    const { api, apiBaseUrl } = await import('./api')
    const fetch = respondWith(summary)
    const controller = new AbortController()
    await expect(api.createUnreadSummary('opaque-token', conversationId, controller.signal)).resolves.toEqual(summary)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/unread-summary`, {
      method: 'POST', body: undefined, signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token', Prefer: 'example=longReady' },
    })
  })

  it('encodes conversation IDs and keeps through_seq zero for an empty conversation', async () => {
    const { api, apiBaseUrl } = await import('./api')
    const empty: ReadState = { last_read_seq: 0, latest_seq: 0, unread_text_count: 0 }
    const fetch = respondWith(empty)
    await api.getReadState('token', 'conversation /1')
    await api.putReadState('token', emptyConversationId, 0)
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v1/conversations/conversation%20%2F1/read-state`)
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe('example=emptyReadState')
    expect(fetch.mock.calls[1][1]).toMatchObject({ body: '{"through_seq":0}', headers: { Prefer: 'example=emptyReadState' } })
  })

  it('keeps nullable empty-summary fields from the server', async () => {
    const { api } = await import('./api')
    const emptySummary: UnreadSummary = {
      status: 'empty', summary: null, source_count: 0, omitted_count: 0,
      last_read_seq: 12, snapshot_seq: 12, source_from_seq: null, source_to_seq: null,
    }
    const fetch = respondWith(emptySummary)
    await expect(api.createUnreadSummary('token', emptyConversationId)).resolves.toEqual(emptySummary)
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe('example=empty')
  })

  it('preserves READ_AHEAD and SUMMARY_UNAVAILABLE codes with useful Vietnamese messages', async () => {
    const { api } = await import('./api')
    respondWith({ request_id: 'read-request', error: { code: 'READ_AHEAD', message: 'Arbitrary upstream text' } }, 422)
    await expect(api.putReadState('token', conversationId, 13)).rejects.toMatchObject({
      code: 'READ_AHEAD', status: 422, requestId: 'read-request',
      message: 'Mốc đọc vượt quá tin nhắn mới nhất. Vui lòng tải lại cuộc trò chuyện.',
    })
    respondWith({ request_id: 'summary-request', error: { code: 'SUMMARY_UNAVAILABLE', message: 'Arbitrary upstream text' } }, 503)
    await expect(api.createUnreadSummary('token', conversationId)).rejects.toMatchObject({
      code: 'SUMMARY_UNAVAILABLE', status: 503, requestId: 'summary-request',
      message: 'Chưa thể tóm tắt tin chưa đọc. Vui lòng thử lại sau.',
    })
  })

  it('does not turn cancelled summary requests into connection errors', async () => {
    const { api } = await import('./api')
    const controller = new AbortController()
    const abort = new DOMException('Cancelled', 'AbortError')
    const fetch = vi.fn().mockRejectedValue(abort)
    vi.stubGlobal('fetch', fetch)
    controller.abort()
    await expect(api.createUnreadSummary('token', conversationId, controller.signal)).rejects.toBe(abort)
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it('propagates cancellation during read-state response parsing', async () => {
    const { api } = await import('./api')
    const abort = new DOMException('Cancelled while reading', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => Promise.reject(abort) }))
    await expect(api.getReadState('token', conversationId)).rejects.toBe(abort)
  })

  it('invalidates the protected session when the read-state endpoint returns an empty 401', async () => {
    const { api, setUnauthorizedHandler } = await import('./api')
    const unauthorized = vi.fn()
    const cleanup = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    try {
      await expect(api.getReadState('expired-token', conversationId)).rejects.toMatchObject({ status: 401 })
      expect(unauthorized).toHaveBeenCalledWith('expired-token')
    } finally { cleanup() }
  })

  it('sends no mock preferences to a live backend, even when sequence numbers exceed mock fixtures', async () => {
    vi.stubEnv('VITE_API_MODE', 'live')
    const { api } = await import('./api')
    const fetch = respondWith(caughtUp)
    await api.getReadState('token', conversationId)
    await api.putReadState('token', conversationId, 42)
    await api.createUnreadSummary('token', emptyConversationId)
    expect(fetch.mock.calls).toHaveLength(3)
    for (const [, options] of fetch.mock.calls) expect(options.headers).not.toHaveProperty('Prefer')
    expect(fetch.mock.calls[1][1].body).toBe('{"through_seq":42}')
  })
})
