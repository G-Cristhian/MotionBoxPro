import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { ChevronDownIcon } from '@/components/ui/Icons'
import { getVersionLog, type ApiMotionVersion } from '@/lib/motions'
import './renderPanels.css'

// while the render runs, the open panel asks for the log this often (the render saves it every 2 s)
const LOG_POLL_MS = 2000

/**
 * The run's log, as a card in the motion page's main column (tab mock-ups, 2026-11-30: kept visible, under the player
 * and the capture quality card), closed until opened (desktop port SPEC done check 6; Gianni's "2A"): for any
 * version, filling in while it renders. The server leaves out its folder names and Python tracebacks. Scrolled to the
 * newest line unless the reader has scrolled up.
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

  if (!version) return null

  return (
    <section className={`tcard logpanel${open ? ' logpanel--open' : ''}`} aria-labelledby="logpanel-title">
      {/* the whole header opens and closes the log: the title, the version, and while open how many lines */}
      <h2 id="logpanel-title" className="logpanel__head">
        <button
          type="button"
          className="logpanel__toggle"
          aria-expanded={open}
          aria-controls="logpanel-body"
          onClick={() => setOpen((o) => !o)}
        >
          <span className="logpanel__title">Run log</span>
          <span className="logpanel__meta">
            version {version.number}
            {open && running ? ' · updating' : ''}
            {open && lines ? ` · ${lines.length.toLocaleString('en-US')} ${lines.length === 1 ? 'line' : 'lines'}` : ''}
          </span>
          <span className="logpanel__chevron" aria-hidden="true">
            <ChevronDownIcon size={18} />
          </span>
        </button>
      </h2>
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
