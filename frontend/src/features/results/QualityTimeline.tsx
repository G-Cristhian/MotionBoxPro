import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { QUALITY_LOOK } from './appearance'
import { labelOf } from './panel'
import { frameAt } from './playback'
import type { Playback } from './playback'
import { Q, rigJointFor } from './quality'
import type { QualityTable } from './quality'
import type { TimelineMark } from './marks'
import { columnAt, columnBox, frameAtX, scaleTop, spikeBins, spikeHeight, worstSeries } from './timeline'
import { clockText } from './Transport'

const HEIGHT = 96
/** px per column: narrow enough for detail, wide enough that each spike can be seen */
const COLUMN_PX = 2
/** the strip under the spikes where moments with a filled-in or untracked joint are marked */
const UNSEEN_STRIP = 6

function spikeColour(error: number, good: number, bad: number): string {
  if (error > bad) return QUALITY_LOOK[Q.Bad].colour
  if (error >= good) return QUALITY_LOOK[Q.SoSo].colour
  return QUALITY_LOOK[Q.Good].colour
}

/**
 * The quality timeline (desktop port SPEC done check 10; Gianni, 2026-11-26, "1a"): a spike graph of the
 * worst joint's error at each moment, with the good and bad lines, that opens into a row per joint
 * (`children`, the per-joint panel). Clicking the graph jumps playback there and picks that moment's worst
 * joint. The graph is a pointer shortcut; keyboard users get the same from "Jump to the worst moment" and
 * from the per-joint rows, and the summary under the title says the worst moment in words.
 */
export function QualityTimeline({
  table,
  jointNames,
  playback,
  missingReason,
  open,
  onToggle,
  onJump,
  marks = [],
  totalMarks = marks.length,
  onMark,
  children,
}: {
  table: QualityTable | null
  /** the skeleton file's joint names, by index */
  jointNames: string[]
  playback: Playback
  missingReason: string
  open: boolean
  onToggle: () => void
  onJump: (frame: number, jointIndex: number) => void
  /** stretches where a joint was lost or a camera disagreed (marks.ts, SPEC-wave2.md item 9) */
  marks?: TimelineMark[]
  /** how many marks there were before the longest were kept (marks.ts MAX_MARKS) */
  totalMarks?: number
  /** a mark was chosen: jump there and pick its joint (and camera) */
  onMark?: (mark: TimelineMark) => void
  children: ReactNode
}) {
  const [marksOpen, setMarksOpen] = useState(true)
  const graph = useRef<HTMLDivElement>(null)
  const nowLine = useRef<SVGLineElement>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState<{ x: number; text: string } | null>(null)

  useEffect(() => {
    const el = graph.current
    if (!el) return
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    setWidth(el.clientWidth)
    return () => observer.disconnect()
  }, [table])

  const series = useMemo(() => (table ? worstSeries(table, jointNames.length) : null), [table, jointNames.length])
  const bins = useMemo(
    () => (series && width > 0 ? spikeBins(series, Math.floor(width / COLUMN_PX)) : []),
    [series, width],
  )
  const good = table?.thresholds.good ?? 3
  const bad = table?.thresholds.bad ?? 10
  // log scale up to a round number that fits most of the take; anything above is drawn at the top
  const top = series ? scaleTop(series, bad) : bad * 3
  const plot = HEIGHT - UNSEEN_STRIP - 2
  const y = (px: number) => plot - spikeHeight(px, top) * plot

  const name = (j: number) => (j >= 0 && jointNames[j] ? labelOf(rigJointFor(jointNames[j])) : 'no joint')
  const worst = useMemo(() => {
    if (!series) return null
    let f = -1
    for (let i = 0; i < series.frames; i++) if (Number.isFinite(series.error[i]) && (f < 0 || series.error[i] > series.error[f])) f = i
    if (f < 0) return null
    let over = 0
    for (let i = 0; i < series.frames; i++) if (series.error[i] > bad) over++
    return { frame: f, error: series.error[f], joint: series.joint[f], over }
  }, [series, bad])

  // the "now" line follows the playhead without re-rendering React
  useEffect(() => {
    if (!series || width <= 0) return
    const move = () => {
      const f = frameAt(playback.get().time, playback.fps, series.frames)
      const x = series.frames > 1 ? ((f + 0.5) / series.frames) * width : 0
      nowLine.current?.setAttribute('transform', `translate(${x} 0)`)
    }
    move()
    return playback.subscribe(move)
  }, [playback, series, width])

  const frameUnder = (e: MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - box.left, frame: frameAtX(e.clientX - box.left, box.width, series?.frames ?? 0) }
  }
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    if (!series) return
    const { x, frame } = frameUnder(e)
    // the column under the pointer, so the read-out matches the spike drawn there
    const column = bins[columnAt(x, width, bins.length)]
    const f = column ? column.frame : frame
    const err = series.error[f]
    const text = Number.isFinite(err)
      ? `${clockText(f / playback.fps)}: worst ${name(series.joint[f])}, ${err.toFixed(1)} px${series.unseen[f] ? ', some joint not seen' : ''}`
      : `${clockText(f / playback.fps)}: no joint measured`
    setHover({ x, text })
  }
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!series) return
    const { x } = frameUnder(e)
    const column = bins[columnAt(x, width, bins.length)]
    if (column) onJump(column.frame, column.joint)
  }

  return (
    <section className="qtimeline" aria-labelledby="qtimeline-title">
      <div className="qtimeline__head">
        <div>
          <h2 id="qtimeline-title" className="qtimeline__title">
            Capture quality over the take
          </h2>
          <p className="qtimeline__sub">Worst joint at each moment, in pixels off (log scale). Click a spike to jump there.</p>
        </div>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          aria-expanded={open}
          aria-controls="qtimeline-joints"
          onClick={onToggle}
        >
          {open ? 'Hide joints' : 'Show joints'}
        </button>
      </div>

      {table && series ? (
        <>
          <p className="qtimeline__summary" role="status">
            {worst ? (
              <>
                Worst moment: {name(worst.joint)} at {clockText(worst.frame / playback.fps)}, {worst.error.toFixed(1)} px.{' '}
                {worst.over === 0
                  ? `No moment over ${bad} px.`
                  : `${worst.over.toLocaleString()} of ${series.frames.toLocaleString()} frames over ${bad} px.`}{' '}
                <button type="button" className="jsummary__jump" onClick={() => onJump(worst.frame, worst.joint)}>
                  Jump to the worst moment
                </button>
              </>
            ) : (
              'No joint was measured in this take.'
            )}
          </p>
          <div
            className="qtimeline__graph"
            ref={graph}
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            onClick={onClick}
          >
            {width > 0 && (
              <svg width={width} height={HEIGHT} aria-hidden="true" className="qtimeline__svg">
                {bins.map((b, i) =>
                  Number.isFinite(b.error) ? (
                    <rect
                      key={i}
                      x={columnBox(i, bins.length, width).x}
                      y={y(b.error)}
                      width={columnBox(i, bins.length, width).w}
                      height={Math.max(1, plot - y(b.error))}
                      fill={spikeColour(b.error, good, bad)}
                    />
                  ) : null,
                )}
                {bins.map((b, i) =>
                  b.unseen ? (
                    <rect key={`u${i}`} x={columnBox(i, bins.length, width).x} y={HEIGHT - UNSEEN_STRIP} width={columnBox(i, bins.length, width).w} height={UNSEEN_STRIP} className="qtimeline__unseen" />
                  ) : null,
                )}
                {[
                  { px: good, label: `${good} px good` },
                  { px: bad, label: `${bad} px bad` },
                ].map((line) => (
                  <g key={line.label}>
                    <line x1={0} x2={width} y1={y(line.px)} y2={y(line.px)} className="qtimeline__rule" />
                    <text x={4} y={y(line.px) - 3} className="qtimeline__rulelabel">
                      {line.label}
                    </text>
                  </g>
                ))}
                <text x={width - 4} y={11} textAnchor="end" className="qtimeline__rulelabel">
                  {top} px
                </text>
                <line ref={nowLine} x1={0} x2={0} y1={0} y2={HEIGHT} className="qtimeline__now" />
              </svg>
            )}
            {hover && (
              // shifted by the pointer's share of the width, so the text never runs past either edge
              <p
                className="qtimeline__hover"
                style={{ left: hover.x, transform: `translateX(-${width > 0 ? Math.round((hover.x / width) * 100) : 50}%)` }}
              >
                {hover.text}
              </p>
            )}
          </div>
          {marks.length > 0 && series.frames > 0 && (
            // where each mark lies, under the graph (pointer only; the list below does the same by keyboard)
            <div className="qtimeline__marks" aria-hidden="true">
              {marks.map((m, i) => (
                <span
                  key={i}
                  className={`qtimeline__mark qtimeline__mark--${m.kind}`}
                  style={{ left: `${(m.start / series.frames) * 100}%`, width: `${Math.max(0.4, ((m.end - m.start + 1) / series.frames) * 100)}%` }}
                  title={m.sentence}
                  onClick={() => onMark?.(m)}
                />
              ))}
            </div>
          )}
          <p className="qtimeline__key">
            <span className="qtimeline__swatch qtimeline__swatch--unseen" aria-hidden="true" /> Grey strip: some joint was
            filled in or not tracked.
            {marks.length > 0 && (
              <>
                {' '}
                <span className="qtimeline__swatch qtimeline__swatch--lost" aria-hidden="true" /> Joint lost.{' '}
                <span className="qtimeline__swatch qtimeline__swatch--camera" aria-hidden="true" /> A camera disagreed.
              </>
            )}
          </p>
          {marks.length > 0 ? (
            <div className="qtimeline__marklist">
              <button
                type="button"
                className="qtimeline__marktoggle"
                aria-expanded={marksOpen}
                aria-controls="qtimeline-marks"
                onClick={() => setMarksOpen((o) => !o)}
              >
                {marksOpen ? '▾' : '▸'}{' '}
                {totalMarks > marks.length
                  ? `The ${marks.length} longest of ${totalMarks} stretches to look at`
                  : `${marks.length} ${marks.length === 1 ? 'stretch' : 'stretches'} to look at`}
              </button>
              <ul id="qtimeline-marks" hidden={!marksOpen}>
                {marks.map((m, i) => (
                  <li key={i}>
                    <button type="button" className={`qtimeline__markitem qtimeline__markitem--${m.kind}`} onClick={() => onMark?.(m)}>
                      {m.sentence}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="qtimeline__key">No stretch longer than 0.2 s where a joint was lost or a camera disagreed.</p>
          )}
        </>
      ) : (
        <p className="results__muted" role="status">
          {missingReason}
        </p>
      )}

      <div id="qtimeline-joints" hidden={!open}>
        {open && children}
      </div>
    </section>
  )
}
