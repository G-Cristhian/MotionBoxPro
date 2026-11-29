import { useEffect, useState, type ReactNode } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '@/app/AuthProvider'

/** Shows its children only to a logged-in user. Anyone else goes to /login and comes back afterwards. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading, checkFailed, retryCheck } = useAuth()
  const location = useLocation()
  // Try again keeps this message and its button ("Trying…") until the answer, so keyboard focus stays on it; the
  // page's main area takes it once the login is known (issue #247)
  const [retrying, setRetrying] = useState(false)
  const retryFocus = useRetryFocus()
  useEffect(() => {
    if (!loading) setRetrying(false)
  }, [loading])
  useEffect(() => {
    if (retrying) return
    const main = document.getElementById('main')
    retryFocus.settle(checkFailed ? null : (main?.querySelector<HTMLElement>('h1') ?? main))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  // Wait until we know whether the session is live, or a logged-in user would bounce to /login
  if (loading && !retrying) return <main aria-busy="true" style={{ minHeight: '100vh' }} />

  // No answer about the login: don't send a logged-in user to the login form, offer a retry instead
  if (checkFailed || (loading && retrying)) {
    return (
      <div className="page">
        <p className="page-sub" role="alert">
          Something went wrong. Try again.
        </p>
        <p style={{ marginTop: 20 }}>
          <RetryButton
            className="btn btn--primary"
            focus={retryFocus}
            busy={retrying}
            onRetry={() => {
              setRetrying(true)
              retryCheck()
            }}
          />
        </p>
      </div>
    )
  }

  if (!user) return <Navigate to="/login" replace state={{ from: location }} />

  return <>{children}</>
}
