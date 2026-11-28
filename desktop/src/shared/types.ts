/** Shapes shared by the Electron main process, the preload bridge and the renderer. */

export interface VideoFile {
  path: string
  name: string
  sizeMb: number
  /** Exact size and last change, so a file replaced under the same name counts as a different video. */
  bytes: number
  modifiedMs: number
}

export type Detector = 'mediapipe' | 'rtmpose'
export type Smoother = 'savgol' | 'butterworth'

export interface RunOptions {
  /** absolute paths, camera 0 first */
  videos: string[]
  heightM: number
  /** the take's own folder; out3d.json, calibration.json and the stage files go here */
  outDir: string
  detector: Detector
  /** stage 2c filter; both are kept so they can be compared on one take */
  smoother: Smoother
  /** horizontal field of view for non-iPhone cameras, degrees */
  fov: number
  /** multiplies how loud a clap must be against the room; 0.5 accepts a clap half as strong */
  clapThreshold: number
  /** clap time per video in seconds, camera 0 first; null = find them from the audio */
  clapTimes: number[] | null
  /** how many videos stage 1 detects at once, each in its own process; 0 = pick automatically */
  jobs: number
  recalibrate: boolean
  resume: boolean
}

export type Stage =
  | 'starting'
  | 'detecting'
  | 'syncing'
  | 'calibrating'
  | 'triangulating'
  | 'writing'
  | 'done'
  | 'failed'
  | 'cancelled'

export type VideoState = 'waiting' | 'detecting' | 'done' | 'reused' | 'failed' | 'cancelled'

/** Stage 1 as seen per video, so a failed file is named while the others carry on. */
export interface VideoProgress {
  name: string
  state: VideoState
  /** e.g. "frame 300 of 3600", "41 s", or the error text */
  detail: string
}

export interface Progress {
  stage: Stage
  /** 0..1 over the whole run */
  fraction: number
  /** what is being worked on right now, e.g. "Detecting joints in cam1.mp4, frame 300/3600" */
  detail: string
  videos: VideoProgress[]
}

export interface RunResult {
  ok: boolean
  exitCode: number | null
  bvhPath?: string
  jsonPath?: string
  metricsPath?: string
  error?: string
  /** the person pressed Cancel: not a failure, and shown as cancelled */
  cancelled?: boolean
  /** cancelled (by Cancel or Quit) before the pipeline started: nothing ran */
  notStarted?: boolean
  /** a plain-words note shown with a good result (a Cancel that came after the skeleton was saved) */
  note?: string
  /** Cancel may not have reached the detection workers (Windows: taskkill would not start, or failed): what to do */
  stopWarning?: string
}

/** What check_videos printed about one file. */
export interface CheckedVideo {
  name: string
  /** "1920x1080, 59.94 fps, 1800 frames, 30.0 s" */
  video?: string
  lens?: string
  /** clap time in seconds, when one was found */
  clapS?: number
  warnings: string[]
  failures: string[]
}

export interface CheckResult {
  /** exit code 0: every file is usable */
  ok: boolean
  videos: CheckedVideo[]
  /** the cross-camera warnings and the refined clap times */
  across: string[]
  /** everything check_videos printed, for the log */
  output: string
  /** set when the check itself could not run (no Python, no module) */
  error?: string
}

export type ComparisonVerdict = 'better' | 'worse' | 'slightly_better' | 'slightly_worse' | 'unclear'

/** One score of the triangulation comparison (backend/mocap_pipeline/compare_triangulation.py); lower is better. */
export interface ComparisonScore {
  A: number | null
  C: number | null
  /** C minus A */
  difference: number | null
  percent: number | null
  /** the middle 95% of C minus A over the block bootstrap; null when there is no range */
  low: number | null
  high: number | null
  verdict: ComparisonVerdict | null
  /** why there is no range: the take is too short, or the score was missing in too many resamples */
  rangeReason: 'short' | 'sparse' | null
  /** shown for information, never with a verdict (joints missing) */
  infoOnly: boolean
  /** joints missing: joint-frames C has and today's method lacks, and the reverse */
  cAdds: number | null
  cDrops: number | null
  /** bone length wobble: frames used */
  frames: number | null
}

export type ComparisonScoreKey = 'held_out_px' | 'jitter_mm' | 'bone_spread_mm' | 'missing_percent'

/** out3d.triangulation_comparison.json, the fields the page reads. */
export interface ComparisonReport {
  schema: number
  detector: string
  smoother: string
  cameras: string[]
  frames: number
  resamples: number
  /** the size a difference needs for "C better" or "C worse", in percent */
  minEffectPercent: number
  scores: Record<ComparisonScoreKey, ComparisonScore>
  heldOut: {
    available: boolean
    reason: string | null
    /** per hidden phone: mean pixel error with each method */
    perCamera: { camera: string; A: number | null; C: number | null; points: number }[]
  }
  methods: Record<'A' | 'C', { label: string; reprojectionPx: number | null; robustSkipped: boolean }>
  notes: string[]
}

export interface CompareResult {
  ok: boolean
  report?: ComparisonReport
  /** the comparison's own message when it could not run (a missing file, no Python), or "Cancelled" */
  error?: string
  /** after a Cancel: set when Windows could not stop it for sure (pipeline.ts, COMPARISON_MAY_BE_LEFT) */
  stopWarning?: string
}

/** What the preload script exposes to the page as window.backend. */
export interface Backend {
  chooseDirectory(): Promise<string | null>
  listVideos(dir: string): Promise<VideoFile[]>
  defaultOutDir(videoDir: string): Promise<string>
  /** the pre-flight check (mocap_pipeline.check_videos): seconds per take, no pose model */
  checkVideos(videos: string[], clapThreshold: number): Promise<CheckResult>
  run(options: RunOptions): Promise<RunResult>
  /** D-004: redo only the 3D step of the finished run in outDir with today's method and C, and compare */
  compareTriangulation(outDir: string, smoother: Smoother): Promise<CompareResult>
  /** stops a running comparison; it then resolves with error "Cancelled" (and stopWarning, if any) */
  cancelComparison(): Promise<void>
  cancel(): Promise<void>
  onLog(callback: (line: string) => void): () => void
  onProgress(callback: (progress: Progress) => void): () => void
  readText(path: string): Promise<string>
  openFolder(path: string): Promise<void>
}
