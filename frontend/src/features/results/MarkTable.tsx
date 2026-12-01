import { useRef } from 'react'
import { useScrollFade } from '@/lib/scrollFade'
import { clock, MIN_MARK_S, type TimelineMark } from './marks'

/**
 * The flagged stretches (SPEC-wave2.md item 9, issue #241), as the "Flagged stretches" tab of the capture quality
 * card shows them (tab mock-ups, 2026-11-30): one row per mark with its time range and reason. The time range is a
 * button that jumps playback there and picks the joint (and the camera, in the Cameras tab), as the list did.
 */
export function MarkTable({
  marks,
  total,
  fps,
  hasQuality,
  qualityMissing,
  onMark,
}: {
  marks: TimelineMark[]
  /** how many marks there were before the longest were kept (marks.ts MAX_MARKS) */
  total: number
  fps: number
  /** false when the per-frame quality is missing or still loading, so nothing could be flagged */
  hasQuality: boolean
  /** the file is known to be missing (not still loading); the card says why above the tabs, so this tab only says
      there is nothing to list instead of repeating it (motion page review, 2026-11-30) */
  qualityMissing: boolean
  onMark: (mark: TimelineMark) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  // a fade on the right edge while the table goes on past it
  useScrollFade(scroller, hasQuality && marks.length > 0)
  if (!hasQuality) {
    // while it loads, the card's own line above the tabs says so
    // neutral: "missing" also covers a failed load or an ended sign-in, which the card's line names
    return qualityMissing ? <p className="results__muted">No stretches to list.</p> : null
  }
  if (marks.length === 0) {
    return <p className="results__muted">No stretch longer than {MIN_MARK_S} s where a joint was lost or a camera disagreed.</p>
  }
  const rate = fps > 0 ? fps : 30

  return (
    <div className="marktable">
      <p className="results__muted" id="marktable-note">
        {total > marks.length
          ? `${marks.length} longest flagged stretches of ${total}`
          : `${marks.length} flagged ${marks.length === 1 ? 'stretch' : 'stretches'}`}{' '}
        · Select a time range to jump to playback.
      </p>
      <div ref={scroller} className="jsummary__scroll" tabIndex={0} role="region" aria-label="Flagged stretches">
        <table className="jsummary__table marktable__table" aria-describedby="marktable-note">
          <thead>
            <tr>
              <th scope="col" className="jsummary__num">
                #
              </th>
              <th scope="col">Stretch</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {marks.map((m, i) => (
              <tr key={`${m.kind}-${m.start}-${m.end}-${m.camera ?? ''}-${m.joint}`}>
                <td className="jsummary__num">{i + 1}</td>
                <td className="marktable__when">
                  <button
                    type="button"
                    className={`jsummary__jump marktable__jump marktable__jump--${m.kind}`}
                    aria-label={`Jump to ${clock(m.start / rate)} to ${clock((m.end + 1) / rate)}: ${m.sentence}`}
                    onClick={() => onMark(m)}
                  >
                    {clock(m.start / rate)}–{clock((m.end + 1) / rate)}
                  </button>
                </td>
                {/* one line, as the mock-ups show it (it wraps on a phone, results.css); why it was lost is on hover and read by screen readers */}
                <td className="marktable__reason" title={m.why ? `${m.reason}: ${m.why}` : undefined}>
                  {m.reason}
                  {m.why && <span className="sr-only">: {m.why}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
