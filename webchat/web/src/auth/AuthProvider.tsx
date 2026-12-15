import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, errorMessage, isAbortError, setUnauthorizedHandler, type Credentials, type PublicUser, type PublicUserV2, type TokenResponse } from '../lib/api'
import { loadSession, removeSession, saveSession, type Session } from './session'

interface GoogleCallback {
  kind: 'exchange' | 'error'
  code?: string
  state?: string
  error?: string
}

const inflightGoogleExchanges = new Map<string, Promise<TokenResponse>>()

function readGoogleCallback(): GoogleCallback | null {
  const params = new URLSearchParams(window.location.search)
  const code = params.get('code')?.trim()
  const state = params.get('state')?.trim()
  const oauthError = params.get('error')?.trim()
  const isCallbackPath =
    window.location.pathname === '/auth/google/callback' ||
    window.location.pathname === '/api/v1/auth/google/callback'
  if (code && state) return { kind: 'exchange', code, state }
  if (oauthError) return { kind: 'error', error: oauthError }
  if (isCallbackPath) return { kind: 'error', error: 'missing_params' }
  return null
}

function clearGoogleCallbackUrl(targetHash = ''): void {
  const isCallbackPath =
    window.location.pathname === '/auth/google/callback' ||
    window.location.pathname === '/api/v1/auth/google/callback'
  if (window.location.search || isCallbackPath) {
    const basePath = isCallbackPath ? '/' : window.location.pathname
    window.history.replaceState(null, '', `${basePath}${targetHash}`)
  }
}

function exchangeGoogleOnce(code: string, state: string): Promise<TokenResponse> {
  const key = `${state}:${code}`
  const existing = inflightGoogleExchanges.get(key)
  if (existing) return existing
  const promise = api.googleExchange(code, state).finally(() => {
    inflightGoogleExchanges.delete(key)
  })
  inflightGoogleExchanges.set(key, promise)
  return promise
}

interface AuthState {
  user: PublicUser | null
  profile: PublicUserV2 | null
  accessToken: string | null
  status: 'loading' | 'authenticated' | 'anonymous'
  sessionMessage: string | null
}

interface AuthContextValue extends AuthState {
  login: (credentials: Credentials) => Promise<void>
  register: (credentials: Credentials) => Promise<void>
  startGoogleLogin: () => Promise<void>
  updateDisplayName: (displayName: string) => Promise<PublicUserV2>
  setProfile: (profile: PublicUserV2 | null) => void
  logout: () => void
  revokeAllSessions: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)
const anonymous: AuthState = { user: null, profile: null, accessToken: null, status: 'anonymous', sessionMessage: null }

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ ...anonymous, status: 'loading' })
  const [session, setSession] = useState<Session | null>(null)
  const activeSession = useRef<Session | null>(null)
  const pending = useRef<AbortController | null>(null)
  const refreshInFlight = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const googleCallbackRef = useRef<GoogleCallback | null | undefined>(undefined)

  useEffect(() => () => {
    generation.current += 1
    pending.current?.abort()
    refreshInFlight.current?.abort()
  }, [])

  const clearSession = useCallback((message: string | null = null) => {
    generation.current += 1
    pending.current?.abort()
    pending.current = null
    refreshInFlight.current?.abort()
    refreshInFlight.current = null
    activeSession.current = null
    removeSession()
    setSession(null)
    setState({ ...anonymous, sessionMessage: message })
  }, [])

  useEffect(() => {
    const removeHandler = setUnauthorizedHandler((token) => {
      if (activeSession.current?.accessToken === token) clearSession(new ApiError('UNAUTHENTICATED').message)
    })
    return removeHandler
  }, [clearSession])

  const buildSessionFromToken = useCallback((token: TokenResponse): Session => {
    const now = Date.now()
    const expiresAt = now + token.expires_in * 1000
    const refreshToken = typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : undefined
    const refreshExpiresAt =
      refreshToken &&
      typeof token.refresh_expires_in === 'number' &&
      Number.isFinite(token.refresh_expires_in) &&
      token.refresh_expires_in > 0
        ? now + token.refresh_expires_in * 1000
        : undefined
    return {
      accessToken: token.access_token,
      expiresAt,
      ...(refreshToken ? { refreshToken } : {}),
      ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    }
  }, [])

  const applyTokenSession = useCallback(async (token: TokenResponse, operation: number, signal?: AbortSignal) => {
    const authenticatedSession = buildSessionFromToken(token)
    const user = await api.getMe(token.access_token, signal)
    if (generation.current !== operation || signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (authenticatedSession.expiresAt <= Date.now()) throw new ApiError('UNAUTHENTICATED', 401)
    activeSession.current = authenticatedSession
    saveSession(authenticatedSession)
    setSession(authenticatedSession)
    if (window.location.hash === '#/login' || window.location.hash === '#/register') {
      window.history.replaceState(null, '', window.location.pathname || '/')
    }
    setState({ user, profile: null, accessToken: token.access_token, status: 'authenticated', sessionMessage: null })
  }, [buildSessionFromToken])

  useEffect(() => {
    if (googleCallbackRef.current === undefined) {
      googleCallbackRef.current = readGoogleCallback()
    }
    const callback = googleCallbackRef.current
    if (callback) {
      if (callback.kind === 'error') {
        clearGoogleCallbackUrl('#/login')
        googleCallbackRef.current = null
        removeSession()
        activeSession.current = null
        setSession(null)
        setState({
          ...anonymous,
          sessionMessage:
            callback.error === 'access_denied'
              ? 'Bạn đã hủy đăng nhập bằng Google.'
              : 'Đăng nhập bằng Google không thành công. Vui lòng thử lại.',
        })
        return
      }
      clearGoogleCallbackUrl()
      const operation = ++generation.current
      const controller = new AbortController()
      pending.current = controller
      void exchangeGoogleOnce(callback.code!, callback.state!)
        .then((token) => applyTokenSession(token, operation, controller.signal))
        .then(() => {
          googleCallbackRef.current = null
        })
        .catch((error: unknown) => {
          if (generation.current !== operation || controller.signal.aborted || isAbortError(error)) return
          googleCallbackRef.current = null
          window.history.replaceState(null, '', '/#/login')
          clearSession(errorMessage(error))
        })
      return () => {
        controller.abort()
        generation.current += 1
      }
    }

    const stored = loadSession()
    if (!stored) {
      setState(anonymous)
      return
    }
    const operation = ++generation.current
    const controller = new AbortController()
    pending.current = controller
    activeSession.current = stored
    const restore =
      stored.expiresAt <= Date.now() && stored.refreshToken
        ? api.refreshSession(stored.refreshToken, controller.signal)
            .then((refreshed) => applyTokenSession(refreshed, operation, controller.signal))
        : api.getMe(stored.accessToken, controller.signal).then((user) => {
            if (generation.current !== operation || controller.signal.aborted) return
            if (stored.expiresAt <= Date.now()) {
              clearSession(new ApiError('UNAUTHENTICATED').message)
              return
            }
            setSession(stored)
            setState({ user, profile: null, accessToken: stored.accessToken, status: 'authenticated', sessionMessage: null })
          })
    void restore.catch((error: unknown) => {
      if (generation.current !== operation || controller.signal.aborted || isAbortError(error)) return
      clearSession(errorMessage(error))
    })
    return () => {
      controller.abort()
      generation.current += 1
    }
  }, [applyTokenSession, clearSession])

  useEffect(() => {
    if (!session) return
    const canRefresh =
      Boolean(session.refreshToken) &&
      (session.refreshExpiresAt === undefined || session.refreshExpiresAt > Date.now())

    const runRefresh = () => {
      if (activeSession.current !== session || !session.refreshToken || refreshInFlight.current) return
      const controller = new AbortController()
      refreshInFlight.current = controller
      const operation = generation.current
      void api.refreshSession(session.refreshToken, controller.signal)
        .then((refreshed) => {
          if (
            controller.signal.aborted ||
            generation.current !== operation ||
            activeSession.current !== session
          ) return
          const nextSession = buildSessionFromToken(refreshed)
          activeSession.current = nextSession
          saveSession(nextSession)
          setSession(nextSession)
          setState((previous) => (
            previous.accessToken === session.accessToken
              ? { ...previous, accessToken: nextSession.accessToken }
              : previous
          ))
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || isAbortError(error) || generation.current !== operation) return
          if (activeSession.current === session && session.expiresAt <= Date.now()) {
            clearSession(new ApiError('UNAUTHENTICATED').message)
          }
        })
        .finally(() => {
          if (refreshInFlight.current === controller) refreshInFlight.current = null
        })
    }

    const checkSession = () => {
      if (activeSession.current !== session) return
      const remaining = session.expiresAt - Date.now()
      if (canRefresh && remaining <= 30_000) {
        runRefresh()
        return
      }
      if (remaining <= 0) {
        clearSession(new ApiError('UNAUTHENTICATED').message)
      }
    }

    const remaining = Math.max(0, session.expiresAt - Date.now())
    const refreshDelay = canRefresh
      ? remaining > 60_000
        ? remaining - 30_000
        : Math.floor(remaining / 2)
      : remaining
    // Recheck on focus because inactive tabs may throttle their timers.
    const timeout = window.setTimeout(
      canRefresh ? runRefresh : checkSession,
      Math.min(refreshDelay, 2_147_483_647),
    )
    window.addEventListener('focus', checkSession)
    document.addEventListener('visibilitychange', checkSession)
    return () => {
      window.clearTimeout(timeout)
      window.removeEventListener('focus', checkSession)
      document.removeEventListener('visibilitychange', checkSession)
    }
  }, [session, buildSessionFromToken, clearSession])

  const authenticate = useCallback(async (credentials: Credentials, createAccount: boolean) => {
    const operation = ++generation.current
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setState((previous) => ({ ...previous, sessionMessage: null }))
    let accountCreated = false
    try {
      if (createAccount) {
        await api.register(credentials, controller.signal)
        accountCreated = true
      }
      const token = await api.login(credentials, controller.signal)
      await applyTokenSession(token, operation, controller.signal)
    } catch (error) {
      if (generation.current === operation && !controller.signal.aborted) {
        activeSession.current = null
        removeSession()
        setSession(null)
        setState(anonymous)
      }
      if (accountCreated && !controller.signal.aborted && !isAbortError(error)) {
        throw new ApiError(
          'REGISTRATION_LOGIN_FAILED', error instanceof ApiError ? error.status : 0,
          `Tài khoản đã được tạo. Hãy chuyển sang Đăng nhập và thử lại. ${errorMessage(error)}`,
        )
      }
      throw error
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }, [applyTokenSession])

  const login = useCallback((credentials: Credentials) => authenticate(credentials, false), [authenticate])
  const register = useCallback((credentials: Credentials) => authenticate(credentials, true), [authenticate])
  const startGoogleLogin = useCallback(async () => {
    const url = await api.checkGoogleAuthStart()
    window.location.assign(url)
  }, [])
  const setProfile = useCallback((profile: PublicUserV2 | null) => {
    setState((previous) => ({ ...previous, profile }))
  }, [])
  const updateDisplayName = useCallback(async (displayName: string): Promise<PublicUserV2> => {
    const token = activeSession.current?.accessToken
    if (!token) throw new ApiError('UNAUTHENTICATED', 401)
    const updated = await api.updateProfileV2(token, displayName)
    setState((previous) => (
      previous.accessToken === token ? { ...previous, profile: updated } : previous
    ))
    return updated
  }, [])
  const logout = useCallback(() => {
    const current = activeSession.current
    clearSession()
    if (current?.refreshToken) {
      void api.logout(current.refreshToken, current.accessToken).catch(() => {})
    }
  }, [clearSession])

  const revokeAllSessions = useCallback(async () => {
    const current = activeSession.current
    if (!current?.accessToken) {
      clearSession()
      return
    }
    try {
      await api.revokeTokens(current.accessToken, { revokeAll: true })
    } finally {
      clearSession()
    }
  }, [clearSession])

  return <AuthContext.Provider value={{ ...state, login, register, startGoogleLogin, updateDisplayName, setProfile, logout, revokeAllSessions }}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('useAuth must be used inside AuthProvider')
  return auth
}
