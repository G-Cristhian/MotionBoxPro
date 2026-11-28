import { GRADE_WORD, glanceRows } from './glance'
import type { ApiGlance } from './glance'

/**
 * The desktop tester's "at a glance" numbers for a version (desktop port SPEC done check 12), each with
 * its grade in words and its rule on hover or focus, so colour is never the only signal.
 */
export function AtAGlance({
  glance,
  loading,
  failed = false,
  onRetry,
  retrying = false,
}: {
  glance: ApiGlance | null
  loading: boolean
  failed?: boolean
  onRetry?: () => void
  retrying?: boolean
}) {
  return (
    <section className="glance" aria-labelledby="glance-title">
      <h2 id="glance-title" className="eyebrow">
        At a glance
      </h2>
      {glance ? (
        <dl className="glance__list">
          {glanceRows(glance).map((row) => (
            <div key={row.label} className={`glance__row${row.grade ? ` glance__row--${row.grade}` : ''}`}>
              <dt>{row.label}</dt>
              <dd>
                <span className="mono">{row.value}</span>
                {row.grade && (
                  <span className="glance__grade" title={row.rule}>
                    {GRADE_WORD[row.grade]}
                    <span className="sr-only"> ({row.rule})</span>
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="results__muted" role="status">
          <p>
            {loading
              ? 'Loading the numbers…'
              : failed
                ? 'The numbers could not be loaded.'
                : 'This version has no measurements to show.'}
          </p>
          {failed && onRetry && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry} disabled={retrying}>
              {retrying ? 'Trying…' : 'Try again'}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
