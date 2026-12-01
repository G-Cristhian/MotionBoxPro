import { useEffect, useRef, useState } from 'react'
import { RetryButton, useRetryFocus } from '@/components/ui/RetryButton'
import { glanceRows, GRADE_WORD } from '@/features/results/glance'
import { listCompareRows, POSE_LABEL, type ApiCompareRow } from '@/lib/motions'
import { useScrollFade } from '@/lib/scrollFade'
import { normalise, settingsWords, SMOOTHER_LABEL } from './renderSettings'
import './renderPanels.css'

// rows by motion and finished count, so choosing a row (which redraws the results around this table) shows them at
// once, and the row that was chosen, so it gets focus back (fix plan item 18, second-half scan finding 10)
const cache = new Map<string, ApiCompareRow[]>()
let focusAfterSelect: string | null = null

/** the at-a-glance columns when a row has no numbers to name them (glanceRows' labels, in order) */
const GLANCE_HEADS = ['Calibration error, worst camera', 'Triangulation error, mean', 'Bone length spread', 'Joints missing', 'Upright frames for height', 'Total time']

/**
 * "Compare versions" (SPEC-wave2.md item 8, issue #240; Gianni, 2026-11-28: "6a", on the motion page above the
 * results): with two or more finished renders, one row each with its pose model, smoother, other settings and the
 * at-a-glance numbers graded as the results grade them. A row's version button opens that render. Reloaded when
 * the number of finished renders changes.
 */
export function CompareVersions({
  motionId,
  doneCount,
  doneKey,
  currentUuid,
  onSelect,
}: {
  motionId: string
  /** how many renders are finished; the table reloads when it changes and shows from two */
  doneCount: number
  /** the finished renders' ids; the table reloads when they change */
  doneKey: string
  currentUuid: string | null
  onSelect: (uuid: string) => void
}) {
  const key = `${motionId}:${doneKey}`
  const [rows, setRows] = useState<ApiCompareRow[] | null>(() => cache.get(key) ?? null)
  // another render finished or was deleted while this stays on screen: a deleted render's row goes at once (it
  // could still be clicked), the rows still in the set stay, so a row button with keyboard focus keeps it, and a
  // new render's row comes with the answer. The new set's cached rows, when there are some, are shown instead;
  // the held room only when no row is left
  const [shownKey, setShownKey] = useState(key)
  if (shownKey !== key) {
    setShownKey(key)
    const kept = new Set(doneKey.split(','))
    const left = (rows ?? []).filter((row) => kept.has(row.uuid))
    setRows(cache.get(key) ?? (left.length ? left : null))
  }
  const [problem, setProblem] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  // Try again keeps the message and its button on the page, as "Trying…", until the answer comes, so keyboard focus
  // stays on it; the rows then take focus (issue #247)
  const [retrying, setRetrying] = useState(false)
  const retryFocus = useRetryFocus()
  const region = useRef<HTMLDivElement>(null)
  // a fade on the right edge while the table goes on past it (a phone)
  // ready follows the box itself: it unmounts below two finished versions and comes back as a new box
  useScrollFade(region, rows !== null && doneCount >= 2)

  useEffect(() => {
    if (doneCount < 2) return
    const controller = new AbortController()
    if (!retrying) setProblem(null)
    listCompareRows(motionId, controller.signal)
      .then((list) => {
        cache.set(key, list)
        setRows(list)
        setProblem(null)
        setRetrying(false)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setProblem(err instanceof Error ? err.message : 'Could not load the comparison.')
        setRetrying(false)
      })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [motionId, doneKey, attempt])

  // after a Try again pressed from the keyboard: the table when the rows came, the button again when it failed again
  useEffect(() => {
    if (!retrying) retryFocus.settle(problem ? null : region.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrying])

  useEffect(() => {
    if (!rows || !focusAfterSelect) return
    const target = document.querySelector(`[data-compare-row="${focusAfterSelect}"]`) as HTMLElement | null
    focusAfterSelect = null
    target?.focus()
  }, [rows])

  if (doneCount < 2) return null
  const heads = rows && rows[0]?.glance ? glanceRows(rows[0].glance).map((r) => r.label) : null

  return (
    <section className="compare" aria-labelledby="compare-title">
      <h2 id="compare-title" className="eyebrow">
        Compare versions
      </h2>
      {problem && (
        <p role="alert" className="compare__problem">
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
      {/* while loading, the table's room is held (one empty row per finished render), so the player below does
          not jump down when the rows arrive (the website checks of 2026-11-29: layout shift 0.13 on desktop) */}
      {!rows && !problem && (
        <div className="compare__scroll compare__scroll--loading">
          <p className="sr-only" role="status">
            Loading the finished versions…
          </p>
          <table className="compare__table" aria-hidden="true">
            <thead>
              <tr>
                {['Version', 'Pose model', 'Smoother', 'Other settings', ...GLANCE_HEADS].map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: doneCount }, (_, i) => (
                <tr key={i}>
                  <th scope="row">{i === 0 ? 'Loading…' : '\u00a0'}</th>
                  <td colSpan={3 + GLANCE_HEADS.length}>{'\u00a0'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows && (
        <div ref={region} className="compare__scroll" role="region" aria-label="Compare versions table" tabIndex={0}>
          <table className="compare__table">
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Pose model</th>
                <th scope="col">Smoother</th>
                <th scope="col">Other settings</th>
                {(heads ?? GLANCE_HEADS).map((h) => (
                  <th key={h} scope="col">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const s = normalise(row.settings)
                const showing = row.uuid === currentUuid
                return (
                  <tr key={row.uuid} aria-current={showing ? 'true' : undefined} className={showing ? 'compare__row--current' : ''}>
                    <th scope="row">
                      <button
                        type="button"
                        className="compare__open"
                        data-compare-row={row.uuid}
                        // the name starts with the words on the button ("v3"), so voice control finds it (WCAG 2.5.3)
                        aria-label={showing ? `v${row.number}, shown below` : `v${row.number}: show it`}
                        onClick={() => {
                          focusAfterSelect = row.uuid
                          onSelect(row.uuid)
                        }}
                      >
                        v{row.number}
                      </button>
                      {showing && <span className="compare__showing"> shown</span>}
                    </th>
                    <td>{POSE_LABEL[row.pose_model] ?? row.pose_model}</td>
                    <td>{SMOOTHER_LABEL[s.smoother] ?? s.smoother}</td>
                    <td>{settingsWords(row.settings)}</td>
                    {row.glance
                      ? glanceRows(row.glance).map((g) => (
                          <td key={g.label} className={g.grade ? `compare__cell--${g.grade}` : ''} title={g.rule || undefined}>
                            {g.value}
                            {g.grade && <span className="compare__grade"> {GRADE_WORD[g.grade]}</span>}
                          </td>
                        ))
                      : Array.from({ length: 6 }, (_, i) => <td key={i}>–</td>)}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
