export const sessionKey = 'webchat.session.v1'

export interface Session {
  accessToken: string
  expiresAt: number
}

// A tab session keeps the login across reloads without writing a token to localStorage.
export function loadSession(now = Date.now()): Session | null {
  try {
    const raw = sessionStorage.getItem(sessionKey)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (
      typeof value === 'object' && value !== null &&
      'accessToken' in value && typeof value.accessToken === 'string' && value.accessToken.length > 0 &&
      'expiresAt' in value && typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) && value.expiresAt > now
    ) return { accessToken: value.accessToken, expiresAt: value.expiresAt }
    sessionStorage.removeItem(sessionKey)
  } catch {
    // Storage can be disabled by the browser; login still works in memory.
    removeSession()
  }
  return null
}

export function saveSession(session: Session): void {
  try {
    sessionStorage.setItem(sessionKey, JSON.stringify(session))
  } catch {
    // Do not prevent an in-memory login when storage is unavailable.
  }
}

export function removeSession(): void {
  try {
    sessionStorage.removeItem(sessionKey)
  } catch {
    // In-memory state is cleared independently by AuthProvider.
  }
}
