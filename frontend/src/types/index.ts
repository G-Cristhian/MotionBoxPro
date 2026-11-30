export type Source = 'ai' | 'suit' | 'review'
export type Accent = 'purple' | 'blue' | 'pink' | 'orange' | 'amber'
export type Pose = 'stand' | 'walk' | 'run' | 'lunge' | 'serve' | 'arms-up'

/** A folder of motions for one subject, e.g. "Mario" or "Athlete training". */
export interface Project {
  id: string
  name: string
  /** a short line about the project, shown under its name; empty when none */
  description: string
  updated: string
  /** when it last changed, as the server's ISO time; for sorting and for a fresh "3 hours ago" */
  updatedAt: string
}

/** A project a motion is in. */
export interface MotionProject {
  id: string
  name: string
}

/** One processed skeleton, built from 2 to 4 recordings. It can be in several projects, or none. */
export interface Motion {
  id: string
  name: string
  projects: MotionProject[]
  duration: string
  source: Source
  accent: Accent
  pose: Pose
  /** The server's status: draft until rendered, then its latest render's (queued, running, done, failed) */
  status: string
  /** When the motion was made (ISO time); absent for motions from mock data */
  createdAt?: string
  /** When the motion or any of its versions last changed (ISO time); absent for motions from mock data */
  lastEdited?: string
  // Where to download the BVH file
  fileUrl?: string
}

/** One video from one camera. Attached to a motion, or not yet. */
export interface Recording {
  id: string
  name: string
  /** The motions this recording is a camera of, oldest first; empty when it is in none */
  motions: { id: string; name: string }[]
  duration: string
  camera: string
  origin: 'upload' | 'stream'
  /** The performer chosen in the API; empty for recordings from the mock data */
  performerId?: number | null
  /** The recording's own height in metres, used when it has no performer */
  performerHeight?: number | null
  /** True when the server has a preview image for this recording */
  hasThumbnail?: boolean
  /** The video's width and height in pixels, as the server measured them; null when it could not */
  width?: number | null
  height?: number | null
  /** The video's frame rate as the server measured it (it can be fractional, like 59.94); null when unknown */
  fps?: number | null
  /** How many bytes the video takes up, as the server measured it; null for mock data */
  sizeBytes?: number | null
  /** When it was uploaded (ISO time); absent for recordings from mock data */
  createdAt?: string
  /** The video's length in seconds, for sorting (duration is the same, for reading); null when unknown */
  durationS?: number | null
}

export type RigStatus = Source

export interface RigPart {
  id: string
  name: string
  status: RigStatus
  confidence: number
  origin: string
  joints: string[]
}
