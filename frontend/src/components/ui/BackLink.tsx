import { Link } from 'react-router-dom'

/** A fixed route back to a detail page's library, including when opened directly. */
export function BackLink({ to, label }: { to: string; label: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <Link className="btn btn--ghost" to={to}>
        <span aria-hidden="true">←</span>
        {label}
      </Link>
    </div>
  )
}
