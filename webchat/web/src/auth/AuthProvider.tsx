import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, errorMessage, isAbortError, setUnauthorizedHandler, type Credentials, type PublicUser, type PublicUserV2 } from '../lib/api'
import { loadSession, removeSession, saveSession, type Session } from './session'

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
  updateDisplayName: (displayName: string) => Promise<PublicUserV2>
  setProfile: (profile: PublicUserV2 | null) => void
  logout: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)
const anonymous: AuthState = { user: null, profile: null, accessToken: null, status: 'anonymous', sessionMessage: null }

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ ...anonymous, status: 'loading' })
  const [session, setSession] = useState<Session | null>(null)
  const activeSession = useRef<Session | null>(null)
  const pending = useRef<AbortController | null>(null)
  const generation = useRef(0)

  useEffect(() => () => {
    generation.current += 1
    pending.current?.abort()
  }, [])

  const clearSession = useCallback((message: string | null = null) => {
    generation.current += 1
    pending.current?.abort()
    pending.current = null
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

  useEffect(() => {
    const stored = loadSession()
    if (!stored) {
      setState(anonymous)
      return
    }
    const operation = ++generation.current
    const controller = new AbortController()
    pending.current = controller
    activeSession.current = stored
    void api.getMe(stored.accessToken, controller.signal).then((user) => {
      if (generation.current !== operation || controller.signal.aborted) return
      if (stored.expiresAt <= Date.now()) {
        clearSession(new ApiError('UNAUTHENTICATED').message)
        return
      }
      setSession(stored)
      setState({ user, profile: null, accessToken: stored.accessToken, status: 'authenticated', sessionMessage: null })
    }).catch((error: unknown) => {
      if (generation.current !== operation || controller.signal.aborted || isAbortError(error)) return
      clearSession(errorMessage(error))
    })
    return () => {
      controller.abort()
      generation.current += 1
    }
  }, [clearSession])

  useEffect(() => {
    if (!session) return
    const expire = () => {
      if (activeSession.current === session && session.expiresAt <= Date.now()) {
        clearSession(new ApiError('UNAUTHENTICATED').message)
      }
    }
    // Recheck on focus because inactive tabs may throttle their timers.
    const timeout = window.setTimeout(expire, Math.min(Math.max(0, session.expiresAt - Date.now()), 2_147_483_647))
    window.addEventListener('focus', expire)
    document.addEventListener('visibilitychange', expire)
    return () => {
      window.clearTimeout(timeout)
      window.removeEventListener('focus', expire)
      document.removeEventListener('visibilitychange', expire)
    }
  }, [session, clearSession])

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
      const expiresAt = Date.now() + token.expires_in * 1000
      const user = await api.getMe(token.access_token, controller.signal)
      if (generation.current !== operation || controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      if (expiresAt <= Date.now()) throw new ApiError('UNAUTHENTICATED', 401)
      const authenticatedSession = { accessToken: token.access_token, expiresAt }
      activeSession.current = authenticatedSession
      saveSession(authenticatedSession)
      setSession(authenticatedSession)
      setState({ user, profile: null, accessToken: token.access_token, status: 'authenticated', sessionMessage: null })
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
  }, [])

  const login = useCallback((credentials: Credentials) => authenticate(credentials, false), [authenticate])
  const register = useCallback((credentials: Credentials) => authenticate(credentials, true), [authenticate])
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
  const logout = useCallback(() => clearSession(), [clearSession])

  return <AuthContext.Provider value={{ ...state, login, register, updateDisplayName, setProfile, logout }}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('useAuth must be used inside AuthProvider')
  return auth
}
