export type Source = 'ai' | 'suit' | 'review'
export type Accent = 'purple' | 'blue' | 'pink' | 'orange' | 'amber'
export type Pose = 'stand' | 'walk' | 'run' | 'lunge' | 'serve' | 'arms-up'

/** A folder of motions for one subject, e.g. "Mario" or "Athlete training". */
export interface Project {
  id: string
  name: string
  category: string
  updated: string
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
}

export interface Camera {
  id: number
  label: string
  status: 'streaming' | 'offline'
  resolution: string
  fps: number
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
