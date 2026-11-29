import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { getVersionLog, type ApiMotionVersion } from '@/lib/motions'
import './renderPanels.css'

// while the render runs, the open panel asks for the log this often (the render saves it every 2 s)
const LOG_POLL_MS = 2000

/**
 * The run's log, in a panel at the bottom of the motion page, closed until opened (desktop port SPEC done
 * check 6; Gianni's "2A"): for any version, filling in while it renders. The server leaves out its folder
 * names and Python tracebacks. Scrolled to the newest line unless the reader has scrolled up.
 */
export function LogPanel({ motionId, version }: { motionId: string; version: ApiMotionVersion | null }) {
  const [open, setOpen] = useState(false)
  const [lines, setLines] = useState<string[] | null>(null)
  const [running, setRunning] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  // Try again stays on the page as "Trying…" until the answer, then focus goes to the log (issue #247)
  const [retrying, setRetrying] = useState(false)
  const retryFocus = useRetryFocus()
  const box = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  const number = version?.number
  const status = version?.status

  // a different version starts empty
  useEffect(() => {
    setLines(null)
    setProblem(null)
    atEnd.current = true
  }, [motionId, number])

  useEffect(() => {
    if (!open || number === undefined) return
    const controller = new AbortController()
    let timer: number | undefined
    const load = async () => {
      try {
        const log = await getVersionLog(motionId, number, controller.signal)
        if (controller.signal.aborted) return
        setLines(log.lines)
        setRunning(log.running)
        // a poll that works takes the message and its Try again away even when nobody pressed it: note whether the
        // button has focus, so the effect below can move it to the log
        retryFocus.pressed()
        setProblem(null)
        setRetrying(false)
        if (log.running) timer = window.setTimeout(load, LOG_POLL_MS)
      } catch (err) {
        if (controller.signal.aborted) return
        setProblem(err instanceof Error ? err.message : 'The log could not be loaded.')
        setRetrying(false)
        // a running render's log is asked for again; a finished one waits for "Try again"
        if (status === 'queued' || status === 'running') timer = window.setTimeout(load, LOG_POLL_MS)
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
    // status: a render that finishes while the panel is open is read once more, whole
  }, [open, motionId, number, status, attempt])

  // after a Try again pressed from the keyboard: the log (or its "no log" line) when it came, the button when it failed
  useEffect(() => {
    if (retrying) return
    const body = document.getElementById('logpanel-body')
    retryFocus.settle(problem ? null : body?.querySelector<HTMLElement>('.logpanel__text, .logpanel__empty'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  // after a running render's automatic poll worked and took a focused Try again away: the log
  useEffect(() => {
    if (problem) return
    retryFocus.settle(document.getElementById('logpanel-body')?.querySelector<HTMLElement>('.logpanel__text, .logpanel__empty'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problem])

  useLayoutEffect(() => {
    const el = box.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [lines])

  // open or closed, the page keeps room above the panel, so a control reached with Tab is never hidden behind it
  // (WCAG 2.2, 2.4.11 Focus Not Obscured; scan C-F10). The closed bar is 40 px tall, enough to cover a button whole
  // (the website checks of 2026-11-29); WCAG technique C43, scroll-padding
  const panel = useRef<HTMLElement>(null)
  const hasVersion = version !== null
  useLayoutEffect(() => {
    const root = document.documentElement
    if (!panel.current) return
    const set = () => {
      root.style.scrollPaddingBottom = `${(panel.current?.offsetHeight ?? 0) + 16}px`
    }
    set()
    const observer = new ResizeObserver(set)
    observer.observe(panel.current)
    // a control that gets focus while already on screen is not scrolled by the browser, so one that would sit
    // behind the panel is moved clear of it here
    const onFocus = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null
      const box = panel.current
      if (!el || !box || box.contains(el)) return
      // keyboard focus (and a text box, which browsers count as keyboard focus even when clicked: it is then moved
      // clear of the panel too, which does no harm), and never inside a dialog or menu
      if (!el.matches(':focus-visible') || el.closest('[role="dialog"], [role="menu"], #modal-root')) return
      const overlap = el.getBoundingClientRect().bottom - box.getBoundingClientRect().top
      if (overlap > 0) window.scrollBy({ top: overlap + 16 })
    }
    document.addEventListener('focusin', onFocus)
    return () => {
      observer.disconnect()
      document.removeEventListener('focusin', onFocus)
      root.style.scrollPaddingBottom = ''
    }
    // hasVersion: the panel is only on the page once there is a version
  }, [open, lines, hasVersion])

  if (!version) return null

  return (
    <section ref={panel} className={`logpanel${open ? ' logpanel--open' : ''}`} aria-label="Run log">
      <div className="logpanel__bar">
        <button
          type="button"
          className="logpanel__toggle"
          aria-expanded={open}
          aria-controls="logpanel-body"
          onClick={() => setOpen((o) => !o)}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> Log of version {version.number}
          {running && open ? ' (updating)' : ''}
        </button>
        {lines && open && <span className="logpanel__count">{lines.length.toLocaleString('en-US')} lines</span>}
      </div>
      <div id="logpanel-body" hidden={!open}>
        {open && (
          <>
            {problem && (
              <p className="logpanel__problem" role="alert">
                {problem}{' '}
                <RetryButton
                  focus={retryFocus}
                  busy={retrying}
                  onRetry={() => {
                    setRetrying(true)
                    setAttempt((n) => n + 1)
                  }}
                />
              </p>
            )}
            {lines === null && !problem ? (
              <p className="logpanel__empty" role="status">
                Loading the log…
              </p>
            ) : lines && lines.length === 0 ? (
              <p className="logpanel__empty" role="status">
                {running ? 'Nothing printed yet.' : 'This version has no log.'}
              </p>
            ) : lines ? (
              <pre
                ref={box}
                className="logpanel__text"
                tabIndex={0}
                role="log"
                aria-label={`Log of version ${version.number}`}
                onScroll={(e) => {
                  const el = e.currentTarget
                  atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
                }}
              >
                {lines.join('\n')}
              </pre>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
