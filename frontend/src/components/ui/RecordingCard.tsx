import { useState } from 'react'
import { Link } from 'react-router-dom'
import { recordingThumbnailUrl } from '@/lib/recordings'
import type { Recording } from '@/types'
import './cards.css'

/**
 * One camera's video: its preview image, or a film frame with a play button if no preview can be made.
 * The image is requested every time, so the server makes the preview for recordings that don't have one yet.
 */
/** How many motion tags a card shows before "+N more" */
const CARD_TAGS = 3

export function RecordingCard({ recording }: { recording: Recording }) {
  const [noPreview, setNoPreview] = useState(false)

  return (
    <Link className="rcard" to={`/recordings/${recording.id}`}>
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
    </Link>
  )
}
