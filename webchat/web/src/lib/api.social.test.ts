import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  api,
  apiBaseUrl,
  ApiError,
  setUnauthorizedHandler,
  type FriendRequestDecision,
  type GroupConversation,
} from './api'

const long = { id: 'a1000000-0000-4000-8000-000000000001', username: 'long' }
const lam = { id: 'a1000000-0000-4000-8000-000000000002', username: 'lam' }
const minh = { id: 'a1000000-0000-4000-8000-000000000003', username: 'minh' }
const pending = {
  id: 'f1000000-0000-4000-8000-000000000001',
  sender: long, recipient: lam, status: 'pending', created_at: '2026-11-26T02:00:00Z',
}
const groupConversation: GroupConversation = {
  id: 'g1000000-0000-4000-8000-000000000001',
  type: 'group',
  name: 'Nhóm Đồ Án',
  created_by: long,
  member_count: 3,
  created_at: '2026-12-01T08:00:00Z',
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Social API contract', () => {
  it('looks up a username with an authenticated cancellable GET and no Prefer header', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(lam))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.getUserByUsername('token', 'LaM', controller.signal)).resolves.toEqual(lam)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/users/by-username/LaM`, expect.objectContaining({
      method: 'GET', signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer token' },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it.each(['missing/user ?', 'constructor', '__proto__'])('encodes unknown username %s and surfaces 404 USER_NOT_FOUND without Prefer header', async (username) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ error: { code: 'USER_NOT_FOUND', message: 'No user' } }, 404))
    vi.stubGlobal('fetch', fetch)
    await expect(api.getUserByUsername('token', username)).rejects.toMatchObject({ code: 'USER_NOT_FOUND', status: 404 })
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v1/users/by-username/${encodeURIComponent(username)}`)
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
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
    expect(options.headers.Prefer).toBeUndefined()
  })

  it.each(['incoming', 'outgoing'] as const)('requests the %s friend request list with query params and no Prefer header', async (direction) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [], next_cursor: null }))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await api.listFriendRequests('token', { direction, status: 'pending', cursor: 'page 2', limit: 20, signal: controller.signal })
    const [url, options] = fetch.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/v1/friend-requests')
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ direction, status: 'pending', cursor: 'page 2', limit: '20' })
    expect(options).toMatchObject({ method: 'GET', signal: controller.signal })
    expect(options.headers.Prefer).toBeUndefined()
    expect(options.headers.Authorization).toBe('Bearer token')
  })

  it.each(['accepted', 'declined', 'cancelled'] as const)('forwards friend request status %s without Prefer headers', async (status) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse({ items: [], next_cursor: null }))
    vi.stubGlobal('fetch', fetch)
    await api.listFriendRequests('token', { direction: 'incoming', status })
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('status')).toBe(status)
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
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

  it.each(['accepted', 'declined', 'cancelled'] as const)('sends decision %s with PATCH and no Prefer header', async (status) => {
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
        Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer token',
      },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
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

  it('opens a direct conversation with PUT, encoded friend id, and no Prefer header', async () => {
    const conversation = { id: 'conversation-id', type: 'direct', peer: lam, created_at: pending.created_at }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(conversation))
    vi.stubGlobal('fetch', fetch)
    await expect(api.putDirectConversation('token', 'friend /1')).resolves.toEqual(conversation)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/direct/friend%20%2F1`, expect.objectContaining({
      method: 'PUT', body: undefined,
      headers: { Accept: 'application/json', Authorization: 'Bearer token' },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('omits Prefer headers across all social and conversation requests', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ ...lam, items: [], next_cursor: null })))
    vi.stubGlobal('fetch', fetch)
    await api.getUserByUsername('token', 'LoNg')
    await api.getUserByUsername('token', 'unknown-user')
    await api.listFriendRequests('token', { direction: 'incoming' })
    await api.listFriendRequests('token', { direction: 'outgoing', status: 'accepted' })
    await api.decideFriendRequest('token', 'request', 'accepted')
    await api.decideFriendRequest('token', 'request', 'declined')
    await api.decideFriendRequest('token', 'request', 'cancelled')
    await api.putDirectConversation('token', lam.id)
    await api.listConversations('token')
    await api.listMessages('token', 'c1000000-0000-4000-8000-000000000001')
    for (const [, options] of fetch.mock.calls) {
      expect(options.headers.Prefer).toBeUndefined()
      expect(options.headers.Authorization).toBe('Bearer token')
    }
  })

  it.each([201, 200])('creates or replays a group conversation (HTTP %s) with Idempotency-Key and JSON body', async (status) => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(groupConversation, status))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    const input = { name: 'Nhóm Đồ Án', member_ids: [lam.id, minh.id] }
    await expect(api.createGroupConversation('token', input, 'idem-group-1', controller.signal)).resolves.toEqual(groupConversation)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/groups`, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(input),
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
        'Idempotency-Key': 'idem-group-1',
      },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('surfaces 409 IDEMPOTENCY_CONFLICT and 422 INVALID_MEMBERS on group creation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      request_id: 'req-409',
      error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Conflict' },
    }, 409)))
    await expect(
      api.createGroupConversation('token', { name: 'Nhóm A', member_ids: [lam.id, minh.id] }, 'idem-1'),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
      requestId: 'req-409',
      message: 'Yêu cầu lặp lại không khớp dữ liệu ban đầu.',
    })

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      request_id: 'req-422',
      error: { code: 'INVALID_MEMBERS', message: 'Invalid members' },
    }, 422)))
    await expect(
      api.createGroupConversation('token', { name: 'Nhóm A', member_ids: [lam.id] }, 'idem-2'),
    ).rejects.toMatchObject({
      code: 'INVALID_MEMBERS',
      status: 422,
      requestId: 'req-422',
      message: 'Danh sách thành viên chưa hợp lệ (cần chọn ít nhất 2 người bạn).',
    })
  })

  it('fetches a conversation by ID with URL encoding and cancellation signal', async () => {
    const fetch = vi.fn().mockResolvedValue(jsonResponse(groupConversation))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(api.getConversation('token', 'group /1', controller.signal)).resolves.toEqual(groupConversation)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/group%20%2F1`, expect.objectContaining({
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer token' },
    }))
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('lists conversation members with cursor, limit, URL encoding, and cancellation signal', async () => {
    const membersPage = { items: [long, lam, minh], next_cursor: 'cursor-2' }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(membersPage))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(
      api.listConversationMembers('token', 'group /1', { cursor: 'opaque+/=', limit: 25, signal: controller.signal }),
    ).resolves.toEqual(membersPage)
    const [url, options] = fetch.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/v1/conversations/group%20%2F1/members')
    expect([...new URL(url).searchParams]).toEqual([['cursor', 'opaque+/='], ['limit', '25']])
    expect(options.method).toBe('GET')
    expect(options.signal).toBe(controller.signal)
    expect(options.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer token' })
    expect(options.headers.Prefer).toBeUndefined()
  })

  it('adds friends to an existing group conversation with Bearer auth and member_ids body', async () => {
    const updatedGroup: GroupConversation = {
      id: 'group /1',
      type: 'group',
      name: 'Nhóm Đồ Án',
      created_by: long,
      member_count: 4,
      created_at: '2026-12-08T00:00:00Z',
    }
    const fetch = vi.fn().mockResolvedValue(jsonResponse(updatedGroup))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()

    await expect(
      api.addGroupMembers('token', 'group /1', [minh.id], controller.signal),
    ).resolves.toEqual(updatedGroup)

    const [url, options] = fetch.mock.calls[0]
    expect(new URL(url).pathname).toBe('/api/v1/conversations/group%20%2F1/members')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body)).toEqual({ member_ids: [minh.id] })
    expect(options.signal).toBe(controller.signal)
    expect(options.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: 'Bearer token',
    })
  })
})
