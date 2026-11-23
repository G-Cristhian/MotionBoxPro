import { Outlet, ScrollRestoration } from 'react-router-dom'
import { TopNav } from '@/components/layout/TopNav'
import { useStudio } from '@/app/StudioProvider'

export function AppShell() {
  const { studioStatus, studioError, reloadStudio } = useStudio()

  // Pages render only once the projects and motions are in, so none of them says "not found" while loading
  let content
  if (studioStatus === 'error') {
    content = (
      <div className="page">
        <h1 className="page-title">Couldn't load your data</h1>
        <p className="page-sub" role="alert">
          {studioError}
        </p>
        <p style={{ marginTop: 20 }}>
          <button type="button" className="btn btn--primary" onClick={reloadStudio}>
            Try again
          </button>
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
