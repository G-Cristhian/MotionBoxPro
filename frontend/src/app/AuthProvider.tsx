import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import * as auth from '@/lib/auth'
import { AuthError } from '@/lib/auth'
import type { AuthUser, SignUpInput } from '@/lib/auth'
import { onSessionLost } from '@/lib/django'

interface AuthContextValue {
  user: AuthUser | null
  /** true until we know whether the browser already has a live session */
  loading: boolean
  /** The login could not be checked (no answer, or a server error). Pages that need a login show an error with a retry. */
  checkFailed: boolean
  retryCheck: () => void
  login: (email: string, password: string) => Promise<void>
  /** Resolves with the message to show: check your email. Does not log the user in. */
  register: (input: SignUpInput) => Promise<string>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

/** Only the server answering "not logged in" ends a session. A call that got no answer, or a server error, does not. */
function sessionEnded(error: unknown): boolean {
  return error instanceof AuthError && (error.status === 401 || error.status === 403)
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  // The login could not be checked at all. The user is not sent to log in then; they can try again.
  const [checkFailed, setCheckFailed] = useState(false)
  const [checkAttempt, setCheckAttempt] = useState(0)

  useEffect(() => {
    let current = true
    setLoading(true)
    setCheckFailed(false)
    // A session cookie from an earlier visit may still be valid. If not, Django answers 403.
    auth
      .fetchMe()
      .then((me) => {
        if (current) setUser(me)
      })
      .catch((err: unknown) => {
        if (!current) return
        if (sessionEnded(err)) setUser(null)
        else setCheckFailed(true)
      })
      .finally(() => {
        if (current) setLoading(false)
      })

    return () => {
      current = false
    }
  }, [checkAttempt])

  // Any API call answered 401/403: ask whether the login is still there. If not, the user goes back to log in.
  useEffect(() => {
    onSessionLost(() => {
      auth.fetchMe().catch((err: unknown) => {
        if (sessionEnded(err)) setUser(null)
      })
    })

    return () => onSessionLost(null)
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    setUser(await auth.login(email, password))
  }, [])

  const register = useCallback((input: SignUpInput) => auth.register(input), [])

  const logout = useCallback(async () => {
    try {
      await auth.logout()
    } catch {
      // The session is already gone, or the server is down. Clear the UI either way.
    }
    setUser(null)
  }, [])

  const retryCheck = useCallback(() => setCheckAttempt((n) => n + 1), [])

  const value = useMemo(
    () => ({ user, loading, checkFailed, retryCheck, login, register, logout }),
    [user, loading, checkFailed, retryCheck, login, register, logout],
  )

  // Public pages (landing, login, pricing) render whatever the login check says; RequireAuth shows the error
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>

}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>')

  return context
}
