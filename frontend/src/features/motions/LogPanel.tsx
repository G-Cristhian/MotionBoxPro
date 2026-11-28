import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
        setProblem(null)
        if (log.running) timer = window.setTimeout(load, LOG_POLL_MS)
      } catch (err) {
        if (controller.signal.aborted) return
        setProblem(err instanceof Error ? err.message : 'The log could not be loaded.')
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

  useLayoutEffect(() => {
    const el = box.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [lines])

  if (!version) return null

  return (
    <section className={`logpanel${open ? ' logpanel--open' : ''}`} aria-label="Run log">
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
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </button>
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
