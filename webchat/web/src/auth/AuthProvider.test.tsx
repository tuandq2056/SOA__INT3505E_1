// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../lib/api'
import { AuthProvider, useAuth } from './AuthProvider'
import { sessionKey } from './session'

const currentUser = { id: 'canonical-user-id', username: 'long' }
const credentials = { username: 'long', password: '  example123  ' }
const token = (accessToken = 'access-token', expiresIn = 3600) => ({
  access_token: accessToken, token_type: 'Bearer', expires_in: expiresIn,
  user: { id: 'untrusted-login-user-id', username: 'untrusted-login-user' },
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { promise, resolve }
}

beforeEach(() => {
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('authentication lifecycle', () => {
  it('uses /users/me as the canonical identity instead of token.user', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(token()))
      .mockResolvedValueOnce(response(currentUser))
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    expect(result.current.status).toBe('authenticated')
    expect(result.current.user).toEqual(currentUser)
    expect(fetch.mock.calls[1][0]).toMatch(/\/api\/v1\/users\/me$/)
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer access-token')
    const saved = JSON.parse(sessionStorage.getItem(sessionKey)!)
    expect(saved.accessToken).toBe('access-token')
    expect(saved.user).toBeUndefined()
    expect(saved.password).toBeUndefined()
  })

  it('registers, logs in, and fetches the profile in that order', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(currentUser, 201))
      .mockResolvedValueOnce(response(token()))
      .mockResolvedValueOnce(response(currentUser))
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.register(credentials) })
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/v1/auth/register', '/api/v1/auth/login', '/api/v1/users/me',
    ])
    expect(result.current.user).toEqual(currentUser)
  })

  it('explains that an account was created if subsequent login fails', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response(currentUser, 201))
      .mockRejectedValueOnce(new TypeError('Offline')))
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => {
      await expect(result.current.register(credentials)).rejects.toMatchObject({
        code: 'REGISTRATION_LOGIN_FAILED', message: expect.stringContaining('Tài khoản đã được tạo'),
      })
    })
    expect(result.current.status).toBe('anonymous')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('rechecks /users/me on reload rather than trusting a persisted profile', async () => {
    sessionStorage.setItem(sessionKey, JSON.stringify({
      accessToken: 'restored-token', expiresAt: Date.now() + 60_000, user: { id: 'forged' },
    }))
    const fetch = vi.fn().mockResolvedValue(response(currentUser))
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    expect(result.current.status).toBe('loading')
    await waitFor(() => expect(result.current.status).toBe('authenticated'))
    expect(result.current.user).toEqual(currentUser)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer restored-token')
  })

  it('does not restore an expired token or issue a protected request for it', () => {
    sessionStorage.setItem(sessionKey, JSON.stringify({ accessToken: 'expired', expiresAt: Date.now() - 1 }))
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    expect(result.current.status).toBe('anonymous')
    expect(fetch).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('restores safely when React StrictMode repeats effect setup', async () => {
    sessionStorage.setItem(sessionKey, JSON.stringify({ accessToken: 'restored-token', expiresAt: Date.now() + 60_000 }))
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(response(currentUser))))
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode><AuthProvider>{children}</AuthProvider></StrictMode>
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('authenticated'))
    expect(result.current.user).toEqual(currentUser)
  })

  it('clears identity and storage when any protected request returns 401', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response(token()))
      .mockResolvedValueOnce(response(currentUser))
      .mockResolvedValueOnce(response({ error: { code: 'UNAUTHENTICATED', message: 'Expired' } }, 401)))
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    await act(async () => {
      await expect(api.listConversations('access-token')).rejects.toMatchObject({ status: 401 })
    })
    expect(result.current.status).toBe('anonymous')
    expect(result.current.user).toBeNull()
    expect(result.current.sessionMessage).toContain('hết hạn')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('ignores an old token 401 that arrives after a new user session is established', async () => {
    const oldRequest = deferred<Response>()
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(token('old-token')))
      .mockResolvedValueOnce(response(currentUser))
      .mockReturnValueOnce(oldRequest.promise)
      .mockResolvedValueOnce(response(token('new-token')))
      .mockResolvedValueOnce(response(currentUser))
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    const outdated = api.listConversations('old-token').catch((error: unknown) => error)
    act(() => result.current.logout())
    await act(async () => { await result.current.login(credentials) })
    await act(async () => {
      oldRequest.resolve(response({ error: { code: 'UNAUTHENTICATED' } }, 401))
      expect(await outdated).toBeInstanceOf(ApiError)
    })
    expect(result.current.status).toBe('authenticated')
    expect(result.current.accessToken).toBe('new-token')
  })

  it('prevents a delayed /users/me response from restoring a logged-out session', async () => {
    const profile = deferred<Response>()
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(token()))
      .mockReturnValueOnce(profile.promise)
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    let loginAttempt!: Promise<unknown>
    act(() => { loginAttempt = result.current.login(credentials).catch((error: unknown) => error) })
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    act(() => result.current.logout())
    await act(async () => {
      profile.resolve(response(currentUser))
      expect(await loginAttempt).toMatchObject({ name: 'AbortError' })
    })
    expect(result.current.status).toBe('anonymous')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('clears a restored session if /users/me rejects its token', async () => {
    sessionStorage.setItem(sessionKey, JSON.stringify({ accessToken: 'invalid', expiresAt: Date.now() + 60_000 }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ error: { code: 'UNAUTHENTICATED' } }, 401)))
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await waitFor(() => expect(result.current.status).toBe('anonymous'))
    expect(result.current.user).toBeNull()
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('cancels an unfinished login when the provider unmounts', async () => {
    const profile = deferred<Response>()
    const fetch = vi.fn().mockResolvedValueOnce(response(token())).mockReturnValueOnce(profile.promise)
    vi.stubGlobal('fetch', fetch)
    const { result, unmount } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    let loginAttempt!: Promise<unknown>
    act(() => { loginAttempt = result.current.login(credentials).catch((error: unknown) => error) })
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    unmount()
    profile.resolve(response(currentUser))
    expect(await loginAttempt).toMatchObject({ name: 'AbortError' })
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('expires a session while the app is open', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response(token('short-lived', 1)))
      .mockResolvedValueOnce(response(currentUser)))
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    expect(result.current.status).toBe('authenticated')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(result.current.status).toBe('anonymous')
    expect(result.current.sessionMessage).toContain('hết hạn')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
  })

  it('updates display_name via v2 profile endpoint and stores profile state', async () => {
    const updatedV2 = {
      id: 'canonical-user-id',
      username: 'long',
      display_name: 'Hoàng Long',
      auth_provider: 'local',
      created_at: '2026-04-01T10:00:00Z',
    }
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(token()))
      .mockResolvedValueOnce(response(currentUser))
      .mockResolvedValueOnce(response(updatedV2))
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    await act(async () => {
      const saved = await result.current.updateDisplayName('Hoàng Long')
      expect(saved).toEqual(updatedV2)
    })
    expect(result.current.profile).toEqual(updatedV2)
    expect(fetch.mock.calls[2][0]).toMatch(/\/api\/v2\/users\/me$/)
    expect(fetch.mock.calls[2][1].method).toBe('PATCH')
  })

  it('exchanges google callback query parameters once even under StrictMode and signs the user in', async () => {
    window.history.replaceState(null, '', '/auth/google/callback?code=g-code&state=g-state')
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(token('google-token')))
      .mockResolvedValueOnce(response(currentUser))
    vi.stubGlobal('fetch', fetch)

    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode><AuthProvider>{children}</AuthProvider></StrictMode>
    )
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('authenticated'))
    expect(result.current.accessToken).toBe('google-token')
    expect(result.current.user).toEqual(currentUser)
    expect(window.location.pathname).toBe('/')
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0][0]).toMatch(/\/api\/v1\/auth\/google\/exchange$/)
  })

  it('surfaces a friendly message on #/login when google login is cancelled', async () => {
    window.history.replaceState(null, '', '/?error=access_denied')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await waitFor(() => expect(result.current.status).toBe('anonymous'))
    expect(result.current.sessionMessage).toContain('hủy đăng nhập bằng Google')
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('#/login')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('calls POST /api/v1/auth/logout with refresh_token and Bearer token on logout', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ ...token('access-1'), refresh_token: 'rt-1', refresh_expires_in: 86400 }))
      .mockResolvedValueOnce(response(currentUser))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })

    act(() => { result.current.logout() })

    expect(result.current.status).toBe('anonymous')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    expect(fetch.mock.calls[2][0]).toMatch(/\/api\/v1\/auth\/logout$/)
    expect(fetch.mock.calls[2][1].method).toBe('POST')
    expect(fetch.mock.calls[2][1].headers.Authorization).toBe('Bearer access-1')
    expect(JSON.parse(fetch.mock.calls[2][1].body as string)).toEqual({ refresh_token: 'rt-1' })
  })

  it('calls POST /api/v1/auth/revoke with revoke_all=true on revokeAllSessions', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ ...token('access-2'), refresh_token: 'rt-2', refresh_expires_in: 86400 }))
      .mockResolvedValueOnce(response(currentUser))
      .mockResolvedValueOnce(response({ revoked: 2 }))
    vi.stubGlobal('fetch', fetch)

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await act(async () => { await result.current.login(credentials) })
    await act(async () => { await result.current.revokeAllSessions() })

    expect(result.current.status).toBe('anonymous')
    expect(sessionStorage.getItem(sessionKey)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[2][0]).toMatch(/\/api\/v1\/auth\/revoke$/)
    expect(fetch.mock.calls[2][1].method).toBe('POST')
    expect(fetch.mock.calls[2][1].headers.Authorization).toBe('Bearer access-2')
    expect(JSON.parse(fetch.mock.calls[2][1].body as string)).toEqual({ revoke_all: true })
  })

  it('refreshes an expired access token on reload using stored refreshToken', async () => {
    sessionStorage.setItem(sessionKey, JSON.stringify({
      accessToken: 'expired-access',
      expiresAt: Date.now() - 1000,
      refreshToken: 'rt-old',
      refreshExpiresAt: Date.now() + 86_400_000,
    }))
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ ...token('refreshed-access', 3600), refresh_token: 'rt-new', refresh_expires_in: 86400 }))
      .mockResolvedValueOnce(response(currentUser))
    vi.stubGlobal('fetch', fetch)

    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider })
    await waitFor(() => expect(result.current.status).toBe('authenticated'))

    expect(result.current.accessToken).toBe('refreshed-access')
    expect(fetch.mock.calls[0][0]).toMatch(/\/api\/v1\/auth\/refresh$/)
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ refresh_token: 'rt-old' })
    const saved = JSON.parse(sessionStorage.getItem(sessionKey)!)
    expect(saved.accessToken).toBe('refreshed-access')
    expect(saved.refreshToken).toBe('rt-new')
  })
})
