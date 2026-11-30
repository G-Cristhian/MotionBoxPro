import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { recordingThumbnailUrl } from '@/lib/recordings'
import { CheckIcon } from './Icons'
// the check badge's look is shared with the motion page's picker
import '@/features/motions/AddRecordingDialog.css'
import type { Recording } from '@/types'
import './cards.css'

/**
 * One camera's video: its preview image, or a film frame with a play button if no preview can be made.
 * The image is requested every time, so the server makes the preview for recordings that don't have one yet.
 */
/** How many motion tags a card shows before "+N more" */
const CARD_TAGS = 3

/**
 * With `select`, the card is a toggle for picking recordings (the Recordings page's Select mode) instead of
 * a link to the recording's page.
 */
export function RecordingCard({
  recording,
  select,
  actions,
}: {
  recording: Recording
  select?: { on: boolean; onToggle: () => void; disabled?: boolean }
  /** the recording's "…" menu (RecordingActions), shown beside the name when the card is a link */
  actions?: ReactNode
}) {
  const [noPreview, setNoPreview] = useState(false)

  const inner = (
    <>
      <div className="rcard__frame">
        {noPreview ? (
          <span className="rcard__play" aria-hidden="true" />
        ) : (
          <img
            className="rcard__image"
            src={recordingThumbnailUrl(recording.id)}
            crossOrigin="use-credentials"
            loading="lazy"
            alt=""
            onError={() => setNoPreview(true)}
          />
        )}
        <span className="rcard__time">{recording.duration}</span>
        {select?.on && (
          <span className="pick__check rcard__check" aria-hidden="true">
            <CheckIcon size={14} />
          </span>
        )}
      </div>
      <p className="rcard__name">{recording.name}</p>
      {/* the motions it is in, as tags (Gianni, 2026-11-29); plain text, since the whole card is already a link */}
      {recording.motions.length === 0 ? (
        <p className="rcard__project">Not in a motion yet</p>
      ) : (
        <ul className="tags tags--small" aria-label="In motions">
          {recording.motions.slice(0, CARD_TAGS).map((m) => (
            <li key={m.id} className="tag" title={m.name}>
              {m.name}
            </li>
          ))}
          {recording.motions.length > CARD_TAGS && <li className="tag tag--more">+{recording.motions.length - CARD_TAGS} more</li>}
        </ul>
      )}
    </>
  )

  if (select) {
    return (
      <button
        type="button"
        className={select.on ? 'rcard rcard--select rcard--on' : 'rcard rcard--select'}
        aria-pressed={select.on}
        disabled={select.disabled}
        onClick={select.onToggle}
      >
        {inner}
      </button>
    )
  }

  const link = (
    <Link className="rcard" to={`/recordings/${recording.id}`}>
      {inner}
    </Link>
  )
  if (!actions) return link

  // the "…" menu sits beside the link, not inside it (a button can't be inside a link), level with the name
  return (
    <div className="rcard-holder">
      {link}
      <div className="rcard__actions">{actions}</div>
    </div>
  )
}
