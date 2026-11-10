import { useMemo } from 'react'
import { QUALITY_LOOK } from './appearance'
import type { PanelRow } from './panel'
import { Q } from './quality'
import type { QualityClass, QualityTable } from './quality'
import { percent, rowsFromSummary, rowsFromTable } from './summary'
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
  const look = QUALITY_LOOK[q]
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
}: {
  table: QualityTable | null
  rows: PanelRow[]
  summary: QualitySummary | null
  fps: number
  onJump: (row: PanelRow, frame: number) => void
}) {
  const lines: SummaryRow[] = useMemo(() => {
    if (table) return rowsFromTable(table, rows)
    if (summary) return rowsFromSummary(summary, rows.length > 0 ? rows : null)
    return []
  }, [table, rows, summary])
  if (lines.length === 0) return null

  const perFrame = table !== null
  // columns for states no joint is ever in would only add width, except the five the legend always shows
  const columns = COLUMNS.filter((c) => c.key !== 'unknown' || lines.some((l) => l.shares.unknown > 0))

  return (
    <section className="jsummary" aria-labelledby="jsummary-title">
      <h2 id="jsummary-title" className="qpanel__title">
        Whole take, per joint
      </h2>
      <p className="results__muted">
        {perFrame
          ? 'The share of frames each joint spent in each state. The buttons jump the player to that moment and pick the joint.'
          : 'The share of frames each joint spent in each state, from the take’s stored summary. The per-frame data is not available, so there is nothing to jump to.'}
      </p>
      <div className="jsummary__scroll" tabIndex={0} role="region" aria-labelledby="jsummary-title">
        <table className="jsummary__table">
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
                    <td key={c.key} className="jsummary__num mono">
                      {percent(line.shares[c.key])}
                    </td>
                  ))}
                  <td className="jsummary__num mono">
                    {line.meanError === null ? 'none' : `${line.meanError.toFixed(1)} px`}
                  </td>
                  {perFrame && (
                    <>
                      <td>
                        {line.largestError && target ? (
                          <button
                            type="button"
                            className="jsummary__jump"
                            onClick={() => onJump(target, line.largestError!.frame)}
                            aria-label={`${line.label}: largest error, ${line.largestError.error.toFixed(1)} px at ${seconds(line.largestError.frame, fps)}. Jump there.`}
                          >
                            {line.largestError.error.toFixed(1)} px at {seconds(line.largestError.frame, fps)}
                          </button>
                        ) : (
                          'never measured'
                        )}
                      </td>
                      <td>
                        {line.longestGap && target ? (
                          <button
                            type="button"
                            className="jsummary__jump"
                            onClick={() => onJump(target, line.longestGap!.frame)}
                            aria-label={`${line.label}: longest gap, ${gapText(line.longestGap)} at ${seconds(line.longestGap.frame, fps)}. Jump there.`}
                          >
                            {gapText(line.longestGap)} at {seconds(line.longestGap.frame, fps)}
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
    </section>
  )
}

function gapText(gap: { frames: number; untracked: boolean }) {
  const what = gap.untracked ? 'not tracked or filled in' : 'filled in'
  return `${gap.frames} ${gap.frames === 1 ? 'frame' : 'frames'} ${what}`
}
