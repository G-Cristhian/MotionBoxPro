import { useCallback, useRef } from 'react'

/** Elements that take keyboard focus without a tabindex of their own. */
const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]'

/**
 * Keeps keyboard focus in place around a "Try again" (issue #247; WCAG 2.2 SC 2.4.3, Focus Order). Pressing Try
 * again usually swaps the message for a loading line, which takes the focused button off the page and drops focus
 * to the top of the document, so a keyboard or screen-reader user has to find their way back.
 *
 * `pressed()` notes whether the button had focus when it was pressed (call it too just before an automatic reload
 * takes the button away). Once the reload has finished, `settle(target)` puts focus on `target` (what replaced the
 * message), or, when there is none or the reload failed and the caller passes null, back on the Try again, or, when
 * the answer took the button away too ("not found", "login ended"), on the page's main heading or main region.
 * Nothing moves if the button did not have focus, or if the user has moved focus somewhere else in the meantime: only
 * focus that dropped to the page, or still sits on the Try again, is moved. Focus moves without scrolling: the target
 * stands where the button was, and a mouse user who scrolled away while it loaded keeps their place.
 */
export function useRetryFocus() {
  const button = useRef<HTMLButtonElement>(null)
  const pending = useRef(false)

  const pressed = useCallback(() => {
    pending.current = button.current !== null && document.activeElement === button.current
  }, [])

  const settle = useCallback((target: HTMLElement | null | undefined) => {
    if (!pending.current) return
    pending.current = false
    const active = document.activeElement
    const dropped = !active || active === document.body || !active.isConnected
    if (!dropped && active !== button.current) return // the user went somewhere else meanwhile
    const destination = target?.isConnected
      ? target
      : button.current?.isConnected
        ? button.current
        : (document.querySelector<HTMLElement>('#main h1') ?? document.getElementById('main'))
    if (!destination) return
    // a heading or a box of text can take focus from a script without joining the Tab order; the tabindex goes again
    // once focus moves elsewhere on the page, so a later click on blank space inside it does not move the Tab starting
    // point. Switching to another window also blurs it: then it keeps the tabindex, so it still has focus on return.
    if (!destination.matches(FOCUSABLE)) {
      destination.setAttribute('tabindex', '-1')
      const release = () => {
        if (!document.hasFocus()) return
        destination.removeAttribute('tabindex')
        destination.removeEventListener('blur', release)
      }
      destination.addEventListener('blur', release)
    }
    destination.focus({ preventScroll: true })
  }, [])

  return { button, pressed, settle }
}

export type RetryFocus = ReturnType<typeof useRetryFocus>

/**
 * "Try again" for something that could not be loaded. While `busy` it stays on the page as "Trying…", marked
 * aria-disabled rather than disabled (a focused button that becomes disabled loses focus in Chromium), and ignores
 * presses, so focus stays on it while the reload runs. Pass the `focus` of a useRetryFocus to keep focus sensible
 * when the button is taken off the page.
 */
export function RetryButton({
  onRetry,
  focus,
  busy = false,
  className = 'btn btn--ghost btn--sm',
  label = 'Try again',
}: {
  onRetry: () => void
  focus?: RetryFocus
  busy?: boolean
  className?: string
  /** The words on the button when it is not busy. */
  label?: string
}) {
  return (
    <button
      ref={focus?.button}
      type="button"
      className={className}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (busy) return
        focus?.pressed()
        onRetry()
      }}
    >
      {busy ? 'Trying…' : label}
    </button>
  )
}
