import { useState } from 'react'
import { Link } from 'react-router-dom'
import { recordingThumbnailUrl } from '@/lib/recordings'
import type { Recording } from '@/types'
import './cards.css'

/**
 * One camera's video: its preview image, or a film frame with a play button if no preview can be made.
 * The image is requested every time, so the server makes the preview for recordings that don't have one yet.
 */
/** "Walk", "Walk and 1 more", or null for a recording in no motion */
export function motionNames(motions: Recording['motions']): string | null {
  if (motions.length === 0) return null
  return motions.length === 1 ? motions[0].name : `${motions[0].name} and ${motions.length - 1} more`
}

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
      <p className="rcard__project">{motionNames(recording.motions) ?? 'Not in a motion yet'}</p>
    </Link>
  )
}
