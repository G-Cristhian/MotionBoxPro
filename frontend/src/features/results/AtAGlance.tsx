import { useEffect, useRef } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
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
  // after a Try again pressed from the keyboard: the numbers when they came, the section's heading when the answer
  // had none ("no measurements"), the button when it failed (issue #247)
  const retryFocus = useRetryFocus()
  const list = useRef<HTMLDListElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (!retrying) retryFocus.settle(glance ? list.current : failed ? null : heading.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  return (
    <section className="glance" aria-labelledby="glance-title">
      <h2 ref={heading} id="glance-title" className="eyebrow">
        At a glance
      </h2>
      {glance ? (
        <dl ref={list} className="glance__list">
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
            <RetryButton focus={retryFocus} busy={retrying} onRetry={onRetry} />
          )}
        </div>
      )}
    </section>
  )
}
