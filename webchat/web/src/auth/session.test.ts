import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadSession, removeSession, saveSession, sessionKey } from './session'

let values: Map<string, string>

beforeEach(() => {
  values = new Map()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('tab session persistence', () => {
  it('restores only the access token and expiry, without trusting a cached user', () => {
    values.set(sessionKey, JSON.stringify({ accessToken: 'token', expiresAt: 2000, user: { id: 'spoofed-id' } }))
    expect(loadSession(1000)).toEqual({ accessToken: 'token', expiresAt: 2000 })
  })

  it('rejects and removes a session exactly at expiration', () => {
    saveSession({ accessToken: 'token', expiresAt: 1000 })
    expect(loadSession(1000)).toBeNull()
    expect(values.has(sessionKey)).toBe(false)
  })

  it.each(['{}', 'null', '{"accessToken":"","expiresAt":9999}', '{"accessToken":"token","expiresAt":"9999"}', 'broken json'])(
    'safely handles invalid persisted data: %s', (value) => {
      values.set(sessionKey, value)
      expect(loadSession(1000)).toBeNull()
    },
  )

  it('clears the persisted token on logout', () => {
    saveSession({ accessToken: 'token', expiresAt: 2000 })
    removeSession()
    expect(loadSession(1000)).toBeNull()
  })

  it('allows in-memory login when browser storage is unavailable', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new Error('Storage blocked') },
      setItem: () => { throw new Error('Storage blocked') },
      removeItem: () => { throw new Error('Storage blocked') },
    })
    expect(() => saveSession({ accessToken: 'token', expiresAt: 2000 })).not.toThrow()
    expect(loadSession(1000)).toBeNull()
    expect(() => removeSession()).not.toThrow()
  })
})
