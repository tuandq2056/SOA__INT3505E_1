import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { api, apiBaseUrl, ApiError, setUnauthorizedHandler, type FriendRequestDecision } from './api'

const long = { id: 'a1000000-0000-4000-8000-000000000001', username: 'long' }
const lam = { id: 'a1000000-0000-4000-8000-000000000002', username: 'lam' }
const pending = {
  id: 'f1000000-0000-4000-8000-000000000001',
  sender: long, recipient: lam, status: 'pending', created_at: '2026-11-26T02:00:00Z',
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('Social API contract', () => {
  it('looks up a username case-insensitively with an authenticated cancellable GET', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(lam))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.getUserByUsername('token', 'LaM', controller.signal)).resolves.toEqual(lam)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/users/by-username/LaM`, expect.objectContaining({
      method: 'GET', signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer token', Prefer: 'example=lam' },
    }))
  })

  it.each(['long', 'lam', 'nghia', 'tuan', 'minh'])('selects the known %s mock profile instead of always returning Lam', async (username) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ id: 'profile-id', username }))
    vi.stubGlobal('fetch', fetch)
    await api.getUserByUsername('token', username.toUpperCase())
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe(`example=${username}`)
  })

  it.each(['missing/user ?', 'constructor', '__proto__'])('encodes unknown username %s and lets Prism return an actual 404 response', async (username) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'USER_NOT_FOUND', message: 'No user' } }, 404))
    vi.stubGlobal('fetch', fetch)
    await expect(api.getUserByUsername('token', username)).rejects.toMatchObject({ code: 'USER_NOT_FOUND', status: 404 })
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v1/users/by-username/${encodeURIComponent(username)}`)
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe('code=404')
  })

  it('forwards the friends cursor and limit without exposing the signal in the URL', async () => {
    const page = { items: [lam], next_cursor: 'next' }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(page))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.listFriends('token', { cursor: 'opaque+/=', limit: 15, signal: controller.signal })).resolves.toEqual(page)
    const [url, options] = fetch.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/v1/friends')
    expect([...new URL(url).searchParams]).toEqual([['cursor', 'opaque+/='], ['limit', '15']])
    expect(options.signal).toBe(controller.signal)
    expect(options.headers.Authorization).toBe('Bearer token')
    expect(options.headers['Content-Type']).toBeUndefined()
  })

  it.each([
    ['incoming', 'incomingPending'], ['outgoing', 'outgoingPending'],
  ] as const)('requests the %s list with the matching Prism example', async (direction, example) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [], next_cursor: null }))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await api.listFriendRequests('token', { direction, status: 'pending', cursor: 'page 2', limit: 20, signal: controller.signal })
    const [url, options] = fetch.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/v1/friend-requests')
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ direction, status: 'pending', cursor: 'page 2', limit: '20' })
    expect(options).toMatchObject({ method: 'GET', signal: controller.signal })
    expect(options.headers.Prefer).toBe(`example=${example}`)
    expect(options.headers.Authorization).toBe('Bearer token')
  })

  it.each(['accepted', 'declined', 'cancelled'] as const)('does not show pending mock requests for status %s', async (status) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [], next_cursor: null }))
    vi.stubGlobal('fetch', fetch)
    await api.listFriendRequests('token', { direction: 'incoming', status })
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('status')).toBe(status)
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe('example=emptyRequests')
  })

  it.each([201, 200])('accepts new and replayed invitations (HTTP %s) without inventing state', async (status) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(pending, status))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.createFriendRequest('token', lam.id, controller.signal)).resolves.toEqual(pending)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/friend-requests`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ recipient_id: lam.id }), signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    }))
  })

  it.each([
    ['accepted', 'acceptedIncoming'], ['declined', 'declinedIncoming'], ['cancelled', 'cancelledOutgoing'],
  ] as const)('sends decision %s with PATCH and its matching mock response', async (status, example) => {
    expectTypeOf<Parameters<typeof api.decideFriendRequest>[2]>().toEqualTypeOf<FriendRequestDecision>()
    expectTypeOf<FriendRequestDecision>().toEqualTypeOf<'accepted' | 'declined' | 'cancelled'>()
    const decision = { ...pending, status }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(decision))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.decideFriendRequest('token', 'request /1', status, controller.signal)).resolves.toEqual(decision)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/friend-requests/request%20%2F1`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ status }), signal: controller.signal,
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer token', Prefer: `example=${example}`,
      },
    }))
  })

  it('removes a friend with DELETE and accepts 204 without trying to decode JSON', async () => {
    const response = new Response(null, { status: 204 })
    const json = vi.spyOn(response, 'json')
    const fetch = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.deleteFriend('token', 'friend /1', controller.signal)).resolves.toBeUndefined()
    expect(json).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/friends/friend%20%2F1`, expect.objectContaining({
      method: 'DELETE', body: undefined, signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer token' },
    }))
  })

  it('cancels the newly sent Lam invitation using its own mock request id', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ ...pending, status: 'cancelled' }))
    vi.stubGlobal('fetch', fetch)
    await api.decideFriendRequest('token', pending.id, 'cancelled')
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe('example=cancelledLam')
  })

  it('keeps related_id on a reverse invitation conflict so the UI can open incoming requests', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      request_id: 'request-409',
      error: { code: 'INCOMING_REQUEST_EXISTS', message: 'Server wording', related_id: 'incoming-request-id' },
    }, 409)))
    await expect(api.createFriendRequest('token', lam.id)).rejects.toMatchObject({
      name: 'ApiError', code: 'INCOMING_REQUEST_EXISTS', status: 409,
      requestId: 'request-409', relatedId: 'incoming-request-id',
      message: 'Người này đã gửi lời mời cho bạn. Hãy kiểm tra lời mời đã nhận.',
    })
  })

  it('preserves cancellation for an in-flight social mutation', async () => {
    const abort = new DOMException('Cancelled', 'AbortError')
    const fetch = vi.fn().mockRejectedValue(abort)
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.createFriendRequest('token', lam.id, controller.signal)).rejects.toBe(abort)
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it('invalidates a session when a social mutation returns 401', async () => {
    const unauthorized = vi.fn()
    const removeHandler = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'UNAUTHENTICATED' } }, 401)))
    try {
      await expect(api.deleteFriend('expired', lam.id)).rejects.toBeInstanceOf(ApiError)
      expect(unauthorized).toHaveBeenCalledWith('expired')
    } finally { removeHandler() }
  })

  it.each([
    ['a1000000-0000-4000-8000-000000000002', 'longOpens'],
    ['a1000000-0000-4000-8000-000000000003', 'longOpensNghia'],
    ['a1000000-0000-4000-8000-000000000004', 'longOpensTuan'],
    ['a1000000-0000-4000-8000-000000000005', 'longOpensMinh'],
  ])('selects a direct conversation example matching friend %s', async (friendId, example) => {
    const conversation = { id: 'conversation-id', type: 'direct', peer: { id: friendId, username: 'peer' }, created_at: pending.created_at }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(conversation))
    vi.stubGlobal('fetch', fetch)
    await expect(api.putDirectConversation('token', friendId)).resolves.toEqual(conversation)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/direct/${friendId}`, expect.objectContaining({
      method: 'PUT', body: undefined,
      headers: { Accept: 'application/json', Authorization: 'Bearer token', Prefer: `example=${example}` },
    }))
  })

  it.each([
    ['c1000000-0000-4000-8000-000000000001', 'identityDemo'],
    ['c1000000-0000-4000-8000-000000000003', 'emptyHistory'],
  ])('does not show another peer\'s fixture history in conversation %s', async (conversationId, example) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [], has_more: false }))
    vi.stubGlobal('fetch', fetch)
    await api.listMessages('token', conversationId)
    expect(fetch.mock.calls[0][1].headers.Prefer).toBe(`example=${example}`)
  })

  it('omits every Prism preference in live mode, including requests, decisions, direct chats and history', async () => {
    vi.stubEnv('VITE_API_MODE', 'live')
    vi.resetModules()
    const live = await import('./api')
    expect(live.apiMode).toBe('live')
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ ...lam, items: [], next_cursor: null })))
    vi.stubGlobal('fetch', fetch)
    await live.api.getUserByUsername('token', 'LoNg')
    await live.api.getUserByUsername('token', 'unknown-user')
    await live.api.listFriendRequests('token', { direction: 'incoming' })
    await live.api.listFriendRequests('token', { direction: 'outgoing', status: 'accepted' })
    await live.api.decideFriendRequest('token', 'request', 'accepted')
    await live.api.decideFriendRequest('token', 'request', 'declined')
    await live.api.decideFriendRequest('token', 'request', 'cancelled')
    await live.api.putDirectConversation('token', lam.id)
    await live.api.putDirectConversation('token', 'a1000000-0000-4000-8000-000000000003')
    await live.api.listMessages('token', 'c1000000-0000-4000-8000-000000000001')
    await live.api.listMessages('token', 'c1000000-0000-4000-8000-000000000003')
    for (const [, options] of fetch.mock.calls) {
      expect(options.headers.Prefer).toBeUndefined()
      expect(options.headers.Authorization).toBe('Bearer token')
    }
  })
})
