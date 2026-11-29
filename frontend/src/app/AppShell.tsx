import { useEffect, useRef, useState } from 'react'
import { Outlet, ScrollRestoration } from 'react-router-dom'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { TopNav } from '@/components/layout/TopNav'
import { useStudio } from '@/app/StudioProvider'

export function AppShell() {
  const { studioStatus, studioError, reloadStudio } = useStudio()
  // Try again keeps the error and its button ("Trying…") on screen until the answer, so keyboard focus stays on it;
  // the page's heading takes it once the data is in (issue #247)
  const [retrying, setRetrying] = useState(false)
  const lastError = useRef<string | null>(null)
  if (studioError) lastError.current = studioError
  const retryFocus = useRetryFocus()
  useEffect(() => {
    if (studioStatus === 'ready' || studioStatus === 'error') setRetrying(false)
  }, [studioStatus])
  useEffect(() => {
    if (retrying) return
    const main = document.getElementById('main')
    retryFocus.settle(studioStatus === 'ready' ? (main?.querySelector<HTMLElement>('h1') ?? main) : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  // Pages render only once the projects and motions are in, so none of them says "not found" while loading
  let content
  if (studioStatus === 'error' || (retrying && studioStatus === 'loading')) {
    content = (
      <div className="page">
        <h1 className="page-title">Couldn't load your data</h1>
        <p className="page-sub" role="alert">
          {studioError ?? lastError.current}
        </p>
        <p style={{ marginTop: 20 }}>
          <RetryButton
            className="btn btn--primary"
            focus={retryFocus}
            busy={retrying}
            onRetry={() => {
              setRetrying(true)
              reloadStudio()
            }}
          />
        </p>
      </div>
    )
  } else if (studioStatus === 'ready') {
    content = <Outlet />
  } else {
    content = (
      <div className="page">
        <p className="page-sub" role="status">
          Loading…
        </p>
      </div>
    )
  }

  return (
    <>
      <a className="sr-only" href="#main">
        Skip to content
      </a>
      <TopNav />
      <main id="main" aria-busy={studioStatus !== 'ready' && studioStatus !== 'error'}>
        {content}
      </main>
      <ScrollRestoration />
    </>
  )
}
