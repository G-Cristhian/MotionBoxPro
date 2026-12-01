import { useEffect, useMemo, useRef, useState } from 'react'
import { useSettings } from '@/app/SettingsProvider'
import { useScrollFade } from '@/lib/scrollFade'
import { QUALITY_LOOK, qualityLook } from './appearance'
import type { PanelRow } from './panel'
import { Q } from './quality'
import type { QualityClass, QualityTable } from './quality'
import { gapText, percent, rowsFromSummary, rowsFromTable } from './summary'
import type { QualitySummary, Shares, SummaryRow } from './summary'

const COLUMNS: { key: keyof Shares; q: QualityClass }[] = [
  { key: 'good', q: Q.Good },
  { key: 'soso', q: Q.SoSo },
  { key: 'bad', q: Q.Bad },
  { key: 'filled', q: Q.Filled },
  { key: 'untracked', q: Q.Untracked },
  { key: 'unknown', q: Q.Unknown },
]

const seconds = (frame: number, fps: number) => `${(frame / fps).toFixed(2)} s`

/** A small square in the state's colour, so a column reads with the legend and the panel. */
function Swatch({ q }: { q: QualityClass }) {
  // the 3D view's colours in the site's theme, as the key shows them (scan 3, A-F8)
  const look = qualityLook(q, useSettings().theme)
  return (
    <span
      className="jsummary__swatch"
      aria-hidden="true"
      style={{ background: look.colour, opacity: look.opacity }}
    />
  )
}

/**
 * The whole-take table (SPEC done check 14): per skeleton joint, the share of frames in each state
 * and its mean error, with buttons that jump the 3D view and the panel to that joint's largest error
 * and its longest gap. From the per-frame table when the page has it; otherwise from the stored
 * summary, without the jump buttons, because the frames are not known then.
 */
export function JointSummary({
  table,
  rows,
  summary,
  fps,
  onJump,
  onShowPlayer,
}: {
  table: QualityTable | null
  rows: PanelRow[]
  summary: QualitySummary | null
  fps: number
  onJump: (row: PanelRow, frame: number) => void
  /** scrolls the player into view and focuses it, for after a jump (check round 1, finding 6) */
  onShowPlayer: () => void
}) {
  const lines: SummaryRow[] = useMemo(() => {
    if (table) return rowsFromTable(table, rows)
    if (summary) return rowsFromSummary(summary, rows.length > 0 ? rows : null)
    return []
  }, [table, rows, summary])
  // where the last jump went, said next to the table: the player and panel that moved are above it
  const [jumped, setJumped] = useState<string | null>(null)
  useEffect(() => setJumped(null), [table, summary])
  const scroller = useRef<HTMLDivElement>(null)
  // a fade on the right edge while the table goes on past it (a phone)
  useScrollFade(scroller, lines.length > 0)
  if (lines.length === 0) return null

  const jump = (target: PanelRow, frame: number, what: string) => {
    onJump(target, frame)
    setJumped(`Jumped to ${target.label}, ${what}, at ${seconds(frame, fps)}. The player and the panel above show it.`)
  }

  const perFrame = table !== null
  // columns for states no joint is ever in would only add width, except the five the legend always shows
  const columns = COLUMNS.filter((c) => c.key !== 'unknown' || lines.some((l) => l.shares.unknown > 0))

  return (
    <section className="jsummary">
      <h2 id="jsummary-title" className="qpanel__title">
        Whole take, per joint
      </h2>
      <p className="results__muted">
        {perFrame
          ? 'Select an error or gap to jump to the frame and highlight the joint.'
          : 'The share of frames each joint spent in each state, from the take’s stored summary. The per-frame data is not available, so there is nothing to jump to.'}
      </p>
      <div ref={scroller} className="jsummary__scroll" tabIndex={0} role="region" aria-labelledby="jsummary-title">
        <table className="jsummary__table" aria-labelledby="jsummary-title">
          <thead>
            <tr>
              <th scope="col">Joint</th>
              {columns.map((c) => (
                <th scope="col" key={c.key} className="jsummary__num">
                  <Swatch q={c.q} />
                  {QUALITY_LOOK[c.q].name}
                </th>
              ))}
              <th scope="col" className="jsummary__num">
                Mean error
              </th>
              {perFrame && (
                <>
                  <th scope="col">Largest error</th>
                  <th scope="col">Longest gap</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const target = line.panelRow
              return (
                <tr key={line.rig}>
                  <th scope="row">{line.label}</th>
                  {columns.map((c) => (
                    <td key={c.key} className="jsummary__num">
                      {percent(line.shares[c.key])}
                    </td>
                  ))}
                  <td className="jsummary__num">
                    {line.meanError === null ? 'none' : `${line.meanError.toFixed(1)} px`}
                  </td>
                  {perFrame && (
                    <>
                      <td className="jsummary__jumpcell">
                        {line.largestError && target ? (
                          <button
                            type="button"
                            className="jsummary__jump"
                            onClick={() => jump(target, line.largestError!.frame, 'its largest error')}
                            // the name starts with the visible text, so speech control finds it (WCAG 2.5.3)
                            aria-label={`${line.largestError.error.toFixed(1)} px, ${seconds(line.largestError.frame, fps)}: ${line.label}, largest error. Jump there.`}
                          >
                            {line.largestError.error.toFixed(1)} px, {seconds(line.largestError.frame, fps)}
                          </button>
                        ) : (
                          'never measured'
                        )}
                      </td>
                      <td className="jsummary__jumpcell">
                        {line.longestGap && target ? (
                          <button
                            type="button"
                            className="jsummary__jump"
                            onClick={() => jump(target, line.longestGap!.frame, 'the start of its longest gap')}
                            aria-label={`${gapText(line.longestGap)}, ${seconds(line.longestGap.frame, fps)}: ${line.label}, longest gap. Jump there.`}
                          >
                            {gapText(line.longestGap)}, {seconds(line.longestGap.frame, fps)}
                          </button>
                        ) : (
                          'none'
                        )}
                      </td>
                    </>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {perFrame && (
        <div className="jsummary__status" role="status">
          {jumped && (
            <>
              <span>{jumped}</span>
              <button type="button" className="btn btn--ghost btn--sm" onClick={onShowPlayer}>
                Go to the player
              </button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
