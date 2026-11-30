import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { formatSize } from '@/lib/plans'
import { updatedText } from '@/lib/projects'
import { recordingThumbnailUrl } from '@/lib/recordings'
import type { Recording } from '@/types'

function Thumb({ id }: { id: string }) {
  const [broken, setBroken] = useState(false)

  return (
    <div className="mtable__thumb" aria-hidden="true">
      {!broken && (
        <img
          className="mtable__thumbimg"
          src={recordingThumbnailUrl(id)}
          crossOrigin="use-credentials"
          loading="lazy"
          alt=""
          onError={() => setBroken(true)}
        />
      )}
    </div>
  )
}

/**
 * The Recordings page's list view: one row per recording, styled like the Motions page's (MotionTable.tsx). With
 * `select`, each row has a checkbox for Select mode instead of the name being a link.
 */
export function RecordingTable({
  recordings,
  select,
  actions,
}: {
  recordings: Recording[]
  select?: { selected: string[]; onToggle: (id: string) => void }
  /** each row's "…" menu (RecordingActions); left out in Select mode */
  actions?: (recording: Recording) => ReactNode
}) {
  const showActions = actions !== undefined && !select

  return (
    <table className="mtable">
      <thead>
        <tr>
          {select && (
            <th>
              <span className="sr-only">Selected</span>
            </th>
          )}
          <th className="mtable__thumbcol">
            <span className="sr-only">Preview</span>
          </th>
          <th>Name</th>
          <th>Motions</th>
          <th>Length</th>
          <th className="mtable__optional">Video</th>
          <th className="mtable__optional">Size</th>
          <th className="mtable__optional">Uploaded</th>
          {showActions && (
            <th>
              <span className="sr-only">Actions</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {recordings.map((r) => {
          const on = select?.selected.includes(r.id) ?? false
          return (
            <tr key={r.id} onClick={select ? () => select.onToggle(r.id) : undefined} style={select ? { cursor: 'pointer' } : undefined}>
              {select && (
                <td>
                  <input
                    type="checkbox"
                    checked={on}
                    aria-label={`Select ${r.name}`}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => select.onToggle(r.id)}
                  />
                </td>
              )}
              <td className="mtable__thumbcol">
                <Thumb id={r.id} />
              </td>
              <td>
                {select ? (
                  <span className="mtable__name">{r.name}</span>
                ) : (
                  <Link className="mtable__name" to={`/recordings/${r.id}`}>
                    {r.name}
                  </Link>
                )}
              </td>
              <td className="mtable__muted">
                {r.motions.length === 0 ? 'Not in a motion' : r.motions.map((m) => m.name).join(', ')}
              </td>
              <td className="mtable__muted mtable__num">{r.duration}</td>
              <td className="mtable__optional mtable__muted mtable__num">
                {r.width && r.height ? `${r.width}×${r.height}` : '—'}
                {r.fps ? ` · ${Math.round(r.fps)} fps` : ''}
              </td>
              <td className="mtable__optional mtable__muted mtable__num">{r.sizeBytes ? formatSize(r.sizeBytes) : '—'}</td>
              <td className="mtable__optional mtable__muted">{r.createdAt ? updatedText(r.createdAt) : '—'}</td>
              {showActions && <td className="mtable__actions">{actions(r)}</td>}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
