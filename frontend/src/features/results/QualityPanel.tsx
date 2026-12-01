import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { useSettings } from '@/app/SettingsProvider'
import { chartFill, sceneBackground, SIDE_STYLE } from './appearance'
import type { Marker } from './appearance'
import { cameraClasses, frameAtX, moveCursor, readout } from './panel'
import type { Cursor, PanelRow } from './panel'
import { frameAt } from './playback'
import type { Playback } from './playback'
import { Q } from './quality'
import type { QualityClass, QualityTable } from './quality'
import type { QualityFile } from './qualityFile'

/** Row height, CSS pixels: 24, the WCAG 2.2 minimum target size (2.5.8), so a tap lands on the joint meant. */
const ROW_H = 24

function MarkerIcon({ marker }: { marker: Marker }) {
  // the label column follows the theme, so its side marks do too (scan 1, F6)
  const c = 'var(--ink-2)'
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      {marker === 'filled' && <circle cx="6" cy="6" r="4.5" fill={c} />}
      {marker === 'ring' && <circle cx="6" cy="6" r="3.8" fill="none" stroke={c} strokeWidth="1.8" />}
      {marker === 'diamond' && <path d="M6 1 11 6 6 11 1 6Z" fill={c} />}
    </svg>
  )
}

/**
 * Every skeleton joint against time, coloured as the limbs are (SPEC done check 7). Drawn once on
 * a canvas per data, camera or size change; during playback only the "now" line moves (a CSS
 * transform), so the panel never slows playback. Click a cell, or move the keyboard cursor and
 * press Enter, to jump the 3D view to that joint and moment. The cell under the pointer or cursor
 * is read out in words beside the panel.
 */
export function QualityPanel({
  rows,
  table,
  file,
  playback,
  missingReason,
  onJump,
  onPlaybackKey,
  cameraLabels,
  goTo,
}: {
  rows: PanelRow[]
  table: QualityTable | null
  file: QualityFile | null
  playback: Playback
  /** why there is no quality to show, when there is none */
  missingReason: string
  onJump: (row: PanelRow, frame: number) => void
  /** K, Space, J, L, comma and period work here too (SPEC: while the viewer or panel has focus) */
  onPlaybackKey: (e: KeyboardEvent<HTMLElement>) => void
  /** camera id -> the page's name for it ("Camera 2 · Left phone"), as in the scene and the camera list */
  cameraLabels: Record<string, string>
  /** a cell picked elsewhere (the whole-take table): the cursor and the read-out move there; `seq` repeats a pick */
  goTo?: { row: number; frame: number; seq: number } | null
}) {
  const [camera, setCamera] = useState('all')
  // light or dark with the site, like the 3D view above it (issue #258)
  const { theme } = useSettings()
  /** The colour a cell is filled with: the state's colour as the 3D view draws it, over the charts' background. */
  const fillOf = (q: QualityClass) => chartFill(q, theme)
  const [cursor, setCursor] = useState<Cursor>({ row: 0, frame: 0 })
  const [hover, setHover] = useState<Cursor | null>(null)
  const [focused, setFocused] = useState(false)
  const chart = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const nowLine = useRef<HTMLDivElement>(null)
  const frames = playback.frames
  const ready = table !== null && file !== null

  useEffect(() => {
    if (!goTo || goTo.row < 0 || goTo.row >= rows.length) return
    setCursor({ row: goTo.row, frame: Math.min(Math.max(goTo.frame, 0), Math.max(frames - 1, 0)) })
    setHover(null)
    // rows and frames only bound the pick; a new pick is a new seq
  }, [goTo?.seq])

  // each row's class on every frame, for the picked view (all cameras, or one)
  const classes = useMemo(() => {
    if (!table || !file) return null
    return rows.map((row) => {
      if (camera !== 'all') return cameraClasses(file, camera, file.rig_sources[row.rig] ?? [])
      const out = new Uint8Array(frames)
      for (let f = 0; f < frames; f++) out[f] = table.jointClass(f, row.jointIndex)
      return out
    })
  }, [table, file, rows, camera, frames])

  // draw the cells: runs of one class as one rectangle; filled-in striped, untracked as an outline
  useEffect(() => {
    const el = canvas.current
    const box = chart.current
    if (!el || !box || !classes) return
    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const width = box.clientWidth
      const height = rows.length * ROW_H
      el.width = Math.max(1, Math.round(width * dpr))
      el.height = Math.max(1, Math.round(height * dpr))
      el.style.height = `${height}px`
      const g = el.getContext('2d')
      if (!g) return
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.fillStyle = sceneBackground(theme)
      g.fillRect(0, 0, width, height)
      const x = (f: number) => (f / frames) * width
      const oneCamera = camera !== 'all'
      classes.forEach((row, r) => {
        const top = r * ROW_H + 1
        const h = ROW_H - 2
        let start = 0
        for (let f = 1; f <= frames; f++) {
          if (f < frames && row[f] === row[start]) continue
          const q = row[start] as QualityClass
          const x0 = x(start)
          const w = Math.max(x(f) - x0, 0.75)
          if (oneCamera && q === Q.Unknown) {
            // no error from this camera: left empty (the chart's background), as the key above says
          } else if (q === Q.Untracked) {
            g.strokeStyle = fillOf(q)
            g.lineWidth = 1
            g.strokeRect(x0 + 0.5, top + 0.5, Math.max(w - 1, 0.5), h - 1)
          } else {
            g.fillStyle = fillOf(q)
            g.fillRect(x0, top, w, h)
            if (q === Q.Filled) {
              // stripes, so filled-in reads as a pattern, not only a shade of grey
              g.save()
              g.beginPath()
              g.rect(x0, top, w, h)
              g.clip()
              g.strokeStyle = sceneBackground(theme)
              g.lineWidth = 1.5
              for (let s = x0 - h; s < x0 + w; s += 5) {
                g.beginPath()
                g.moveTo(s, top + h)
                g.lineTo(s + h, top)
                g.stroke()
              }
              g.restore()
            }
          }
          start = f
        }
        // bad moments on top, at least 1.5 px wide, so a single bad frame on a long take stays visible
        g.fillStyle = fillOf(Q.Bad)
        for (let f = 0; f < frames; f++) if (row[f] === Q.Bad) g.fillRect(x(f), top, Math.max(width / frames, 1.5), h)
      })
    }
    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(box)
    return () => observer.disconnect()
  }, [classes, rows, frames, camera, theme])

  // the "now" line follows the playhead without re-rendering React
  useEffect(() => {
    const move = () => {
      if (!nowLine.current) return
      const f = frameAt(playback.get().time, playback.fps, frames)
      // a percentage, so it stays on the right moment when the panel is resized while paused
      nowLine.current.style.left = `${((f + 0.5) / frames) * 100}%`
    }
    move()
    return playback.subscribe(move)
  }, [playback, frames, ready])

  const cellAt = (e: MouseEvent<HTMLDivElement>): Cursor => {
    const rect = e.currentTarget.getBoundingClientRect()
    const row = Math.min(Math.max(Math.floor((e.clientY - rect.top) / ROW_H), 0), rows.length - 1)
    return { row, frame: frameAtX(e.clientX - rect.left, rect.width, frames) }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === 'Enter') {
      e.preventDefault()
      onJump(rows[cursor.row], cursor.frame)
      return
    }
    const next = moveCursor(cursor, e.key, { rows: rows.length, frames, fps: playback.fps })
    if (next) {
      e.preventDefault()
      setCursor(next)
      setHover(null)
      return
    }
    onPlaybackKey(e)
  }

  const shown = hover ?? cursor
  const text = rows.length > 0 ? readout(table, file, rows[shown.row], shown.frame, camera, cameraLabels) : ''

  return (
    <section className="qpanel" aria-labelledby="qpanel-title">
      <div className="qpanel__head">
        <h2 id="qpanel-title" className="qpanel__title">
          Joint quality over time
        </h2>
        {ready && (
          <label className="qpanel__pick">
            Show{' '}
            <select className="select" value={camera} onChange={(e) => setCamera(e.target.value)}>
              <option value="all">All cameras (as the limbs are coloured)</option>
              {file.cameras.map((c) => (
                <option key={c} value={c}>
                  Only {cameraLabels[c] ?? c}: its own error
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {ready && camera !== 'all' && (
        <p className="qpanel__key">
          Each cell is this camera&apos;s own error for the joint, in the same colours. Empty cells: no error from
          this camera (it did not see the joint confidently, or nothing was triangulated).
        </p>
      )}
      {!ready ? (
        missingReason ? <p className="results__muted">{missingReason}</p> : null
      ) : (
        <>
          <div className="qpanel__scroll">
            <ul className="qpanel__labels" aria-hidden="true">
              {rows.map((row, r) => (
                <li key={row.rig} style={{ height: ROW_H }} className={focused && r === cursor.row ? 'is-current' : ''}>
                  <MarkerIcon marker={SIDE_STYLE[row.side]} />
                  {row.label}
                </li>
              ))}
            </ul>
            <div
              ref={chart}
              className="qpanel__chart"
              tabIndex={0}
              role="group"
              aria-roledescription="quality chart"
              aria-label="Joint quality over time. Arrow keys move between joints and moments, Page Up and Page Down one second, Enter jumps the 3D view there."
              aria-describedby="qpanel-readout"
              onKeyDown={onKeyDown}
              onFocus={() => {
                setFocused(true)
                // the cursor starts at the moment on screen
                setCursor((c) => ({ row: c.row, frame: frameAt(playback.get().time, playback.fps, frames) }))
              }}
              onBlur={() => setFocused(false)}
              onPointerMove={(e) => setHover(cellAt(e))}
              onPointerLeave={() => setHover(null)}
              onClick={(e) => {
                const at = cellAt(e)
                setCursor(at)
                onJump(rows[at.row], at.frame)
              }}
            >
              <canvas ref={canvas} className="qpanel__canvas" />
              <div ref={nowLine} className="qpanel__now" aria-hidden="true" />
              {focused && (
                <div
                  className="qpanel__cursor"
                  aria-hidden="true"
                  style={{
                    left: `${(cursor.frame / frames) * 100}%`,
                    top: cursor.row * ROW_H,
                    width: `max(4px, ${100 / frames}%)`,
                    height: ROW_H,
                  }}
                />
              )}
            </div>
          </div>
          <p id="qpanel-readout" className="qpanel__readout" aria-live="polite">
            {text}
          </p>
        </>
      )}
    </section>
  )
}
