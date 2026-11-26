/**
 * Turns the pipeline's printed lines into a progress bar. Pure, so the main
 * process, the browser mock and the tests all use the same one.
 *
 * The lines come from backend/mocap_pipeline/run_pipeline.py (and detect.py's
 * "progress:" lines, printed when MOCAP_PROGRESS is set). Detection is most of
 * the wall time, so it gets most of the bar, split evenly across the videos.
 * Each video also gets its own state, so a file that fails is named while the
 * others carry on.
 */
import type { Progress, RunResult, Stage, VideoProgress, VideoState } from './types'

// Memory advice, put under the pipeline's own text. "Videos detected at once" only helps while more than
// one video is being detected, so the advice leaves it out once a later stage has started (pastDetection)
// and when the run was already detecting one video at a time (oneAtATime).
const MEMORY_KILLED =
  'A process was stopped abruptly, which usually means the computer ran out of memory (if other takes run on this computer, the setup is not the cause)'
// Python itself (or a library under it) said it ran out of memory: "MemoryError", NumPy's
// "_ArrayMemoryError: Unable to allocate 1.21 GiB ...", C++'s "std::bad_alloc", onnxruntime's "Failed to
// allocate memory for requested buffer", Windows' "The paging file is too small for this operation to
// complete", the system's "OSError: [Errno 12] Cannot allocate memory" (ENOMEM) and Windows' "Not enough
// memory resources are available". No process was stopped, so the line above would be wrong about how it
// happened.
const MEMORY_PYTHON = 'Python ran out of memory (if other takes run on this computer, the setup is not the cause)'
const PYTHON_OUT_OF_MEMORY =
  /MemoryError|Unable to allocate|Failed to allocate|Cannot allocate memory|bad_alloc|out of memory|not enough memory|paging file is too small/i

function memoryAdvice(how: string, settingCannotHelp: boolean): string {
  return settingCannotHelp
    ? `${how}: close other programs and run again.`
    : `${how}: close other programs, or set Videos detected at once to 1, and run again.`
}

/**
 * The per-video lines once a run has stopped without finishing. A video that was being detected did
 * not finish: "failed, stopped" after a failure, "cancelled" after a Cancel. A queued video never ran,
 * so after a failure it is "waiting, not run", not blamed; a video that never started stays as it was.
 */
export function videosAfterStop(videos: VideoProgress[], how: 'failed' | 'cancelled'): VideoProgress[] {
  return videos.map((v) => {
    if (how === 'cancelled') return v.state === 'detecting' || v.state === 'waiting' ? { ...v, state: 'cancelled', detail: '' } : v
    if (v.state === 'detecting') return { ...v, state: 'failed', detail: 'stopped' }
    if (v.state === 'waiting' && v.detail === 'queued') return { ...v, detail: 'not run' }
    return v
  })
}

const WEIGHTS = { detect: 0.75, sync: 0.05, calibrate: 0.08, triangulate: 0.05, write: 0.07 }

function baseName(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path
}

interface VideoTrack {
  fraction: number // 0..1
  state: VideoState
  detail: string
}

export class ProgressTracker {
  private readonly cameras: string[]
  private readonly videoPaths: string[]
  private atOnce = 1 // videos detected at the same time, from "Detecting N videos at once, M processes"
  private readonly jobs: number | undefined // the run's "Videos detected at once" setting (0 is automatic)
  private detectionListed = false // the "Detecting joints in" lines were printed
  private atOnceListed = false // and the "Detecting N videos at once" line after them
  private readonly videos = new Map<string, VideoTrack>() // basename -> state
  private stage: Stage = 'starting'
  private detail = 'Starting'
  private after = 0 // fraction of the non-detect stages completed, in WEIGHTS units
  readonly paths: { bvh?: string; json?: string; metrics?: string } = {}
  private message: string[] = [] // the pipeline's last message, one entry per line
  private inTraceback = false
  private inCleanupError = false // an "Exception ignored in ..." block printed while Python shuts down
  private lastFromStderr = false
  private pastDetection = false // a stage after detection has started: memory advice drops "Videos detected at once"

  constructor(videoPaths: string[], jobs?: number) {
    this.videoPaths = videoPaths
    this.jobs = jobs
    this.cameras = videoPaths.map(baseName)
    for (const c of this.cameras) this.videos.set(c, { fraction: 0, state: 'waiting', detail: '' })
  }

  /** Feed one stdout or stderr line. Returns the new progress when it changed, else null. */
  feed(line: string, fromStderr = false): Progress | null {
    const before = JSON.stringify(this.snapshot())
    this.apply(line.trimEnd(), fromStderr)
    const now = this.snapshot()
    return JSON.stringify(now) !== before ? now : null
  }

  snapshot(): Progress {
    const detect = this.cameras.length
      ? [...this.videos.values()].reduce((s, v) => s + v.fraction, 0) / this.cameras.length
      : 1
    const fraction = Math.min(1, WEIGHTS.detect * detect + this.after)
    const videos: VideoProgress[] = this.cameras.map((name) => {
      const v = this.videos.get(name)!
      return { name, state: v.state, detail: v.detail }
    })
    return { stage: this.stage, fraction, detail: this.detail, videos }
  }

  /**
   * True when "Videos detected at once" cannot help: the setting is already 1, or the pipeline listed the
   * videos it would detect and printed no "at once" line after them, which it does only when it detects
   * one at a time (one video left on a Resume, or the setting at 1). Before the list nothing is known.
   */
  private get oneAtATime(): boolean {
    return this.jobs === 1 || (this.detectionListed && !this.atOnceListed)
  }

  /** The result for a finished process. `signal` is set when the system stopped it (Node's 'close' event). */
  result(exitCode: number | null, cancelled = false, signal: string | null = null): RunResult {
    // a Cancel that came after the skeleton was saved (the pipeline was still writing its metrics) stops
    // nothing the person is waiting for: the finished result is kept, and the window says so
    if (cancelled && this.paths.bvh) {
      return {
        ok: true,
        exitCode,
        bvhPath: this.paths.bvh,
        jsonPath: this.paths.json,
        metricsPath: this.paths.metrics,
        note: this.paths.metrics
          ? 'Cancel came after the run had finished, so its result is kept.'
          : 'Cancel came after the skeleton was saved, so the result is kept. The pipeline was stopped while it saved the quality numbers, so they may be missing or incomplete.',
      }
    }
    // a person's own Cancel is not a failure: the window shows it as cancelled (renderer/main.ts)
    if (cancelled) return { ok: false, exitCode, error: 'Cancelled', cancelled: true }
    const ok = exitCode === 0 && this.stage !== 'failed'
    let error: string | undefined
    if (!ok) {
      const lines = [...this.message]
      let advice: string | undefined
      if (exitCode === null && signal) {
        // keep what Python printed before it stopped: a native crash (SIGSEGV, SIGABRT) says why there
        lines.unshift(`The pipeline was stopped by signal ${signal}.`)
        if (signal === 'SIGKILL') advice = memoryAdvice(MEMORY_KILLED, this.pastDetection || this.oneAtATime)
      } else if (lines.some((l) => /BrokenProcessPool|terminated abruptly/.test(l))) {
        // a detection worker killed when memory runs out makes every video fail the same way, and the
        // pipeline then blames the setup (run_pipeline.py); the abrupt stop points at memory instead
        advice = memoryAdvice(MEMORY_KILLED, this.pastDetection || this.oneAtATime)
      }
      // at most one memory line: a killed process says more about how it happened than the error text
      if (!advice && lines.some((l) => PYTHON_OUT_OF_MEMORY.test(l))) advice = memoryAdvice(MEMORY_PYTHON, this.pastDetection || this.oneAtATime)
      if (advice) lines.push(advice)
      error = lines.join('\n') || `The pipeline exited with code ${exitCode}`
    }
    return {
      ok,
      exitCode,
      bvhPath: this.paths.bvh,
      jsonPath: this.paths.json,
      metricsPath: this.paths.metrics,
      error,
    }
  }

  /**
   * The camera a line is about: the video path (as the app passed it) or file name that `rest` starts
   * with, followed by `sep`. Matching the known names, rather than splitting the text, copes with paths
   * holding brackets or colons ("Takes (Oct)/cam0 (1).mp4", "take 1: warmup.mp4"). Longest name wins.
   */
  private cameraAt(rest: string, sep: string): { cam: string; after: string } | undefined {
    let best: { cam: string; after: string; length: number } | undefined
    this.videoPaths.forEach((full, i) => {
      for (const name of [full, this.cameras[i]]) {
        if (rest.startsWith(name + sep) && (!best || name.length > best.length)) {
          best = { cam: this.cameras[i], after: rest.slice(name.length + sep.length), length: name.length }
        }
      }
    })
    return best && { cam: best.cam, after: best.after }
  }

  /** Starts the next queued videos, up to the number detected at once. */
  private startQueued(): void {
    let running = [...this.videos.values()].filter((v) => v.state === 'detecting').length
    for (const c of this.cameras) {
      const v = this.videos.get(c)!
      if (running >= this.atOnce) break
      if (v.state === 'waiting' && v.detail === 'queued') {
        Object.assign(v, { state: 'detecting', detail: 'starting' })
        running++
      }
    }
  }

  private cameraOf(path: string): string | undefined {
    const name = baseName(path)
    return this.cameras.find((c) => c === name)
  }

  private setVideo(cam: string | undefined, patch: Partial<VideoTrack>): void {
    if (!cam) return
    const v = this.videos.get(cam)
    if (v) Object.assign(v, patch)
  }

  /**
   * Collects the pipeline's message from stderr before any line is read as progress, so the first
   * line of a message that looks like progress ("Calibration from the performer failed ...") is
   * kept. Consecutive stderr lines stay together: a SystemExit text is usually the diagnosis, then
   * the advice. A traceback keeps only its exception line; warnings and indented lines are skipped.
   */
  private noteStderr(line: string): void {
    if (!line.trim()) return
    if (this.inCleanupError) {
      // skip its traceback and the exception line that ends it: it is not why the run failed
      if (line.startsWith('Traceback') || /^\s/.test(line)) return
      this.inCleanupError = false
      return
    }
    if (line.startsWith('Exception ignored')) {
      this.inCleanupError = true
      return
    }
    if (line.startsWith('Traceback')) {
      this.message = []
      this.inTraceback = true
      return
    }
    if (/^\s/.test(line)) return // a traceback's File, code and ^^^ lines, or a warning's source line
    // library chatter, not the run's message: Python warnings, logging lines, glog/absl info and
    // warning lines ("W0000 00:00:...", from MediaPipe and TensorFlow Lite) and progress bars. Error
    // and fatal glog lines ("F0000 ... Check failed: ...") stay: a native crash says why in them.
    if (/^\S.*:\d+: \w*Warning: /.test(line)) return
    if (/^(DEBUG|INFO|WARNING)[:\s]/.test(line) || /^[IW]\d{4} /.test(line) || /\d%\|/.test(line)) return
    if (this.inTraceback || !this.lastFromStderr) this.message = []
    this.inTraceback = false
    this.message.push(line.replace(/^FAILED:\s*/, ''))
  }

  private apply(line: string, fromStderr: boolean): void {
    if (fromStderr) this.noteStderr(line)
    else this.inTraceback = false
    this.lastFromStderr = fromStderr
    this.read(line, fromStderr)
    if (['calibrating', 'triangulating', 'writing', 'done'].includes(this.stage)) this.pastDetection = true
    // every video detected (or reused) and the clap search running: detection is over before "Clap at". A
    // failed video keeps it open: a worker killed for memory fails its video, and there the setting helps
    const detected = [...this.videos.values()].every((v) => v.state === 'done' || v.state === 'reused')
    if (this.cameras.length && detected) this.pastDetection = true
  }

  private read(line: string, fromStderr: boolean): void {
    let m: RegExpMatchArray | null

    // a frame count OpenCV cannot read is printed as -1: the frame number still counts
    if ((m = line.match(/^progress: detect (.+) (\d+)\/(-?\d+)$/))) {
      const cam = this.cameraOf(m[1])
      const done = Number(m[2])
      const total = Number(m[3])
      if (cam) {
        const v = this.videos.get(cam)!
        // a video that already finished (or failed) keeps its state; progress lines can lag behind
        if (v.state === 'waiting' || v.state === 'detecting') {
          this.setVideo(cam, {
            fraction: total > 0 ? Math.min(0.99, done / total) : 0.5,
            state: 'detecting',
            detail: `frame ${done}${total > 0 ? ` of ${total}` : ''}`,
          })
        }
        this.stage = 'detecting'
        this.detail = `Detecting joints in ${cam}, frame ${done}${total > 0 ? ` of ${total}` : ''}`
      }
      return
    }
    // the path is everything before the last bracket, which holds the detector and its options
    // ("(mediapipe)", "(rtmpose, mode balanced)"); a path may itself hold " (" ("Takes (Oct)")
    if ((m = line.match(/^Detecting joints in (.+?)(?: \([^()]*\))?$/))) {
      // printed for every video before any starts; the ones beyond "at once" wait their turn
      const cam = this.cameraAt(line.slice('Detecting joints in '.length), ' (')?.cam ?? this.cameraOf(m[1])
      const v = cam ? this.videos.get(cam) : undefined
      this.detectionListed = true
      if (v && v.state === 'waiting') {
        v.detail = 'queued'
        this.startQueued()
      }
      this.stage = 'detecting'
      this.detail = `Detecting joints in ${cam ?? baseName(m[1])}`
      return
    }
    if ((m = line.match(/^Detecting \d+ videos at once, (\d+) process/))) {
      this.atOnce = Number(m[1])
      this.atOnceListed = true
      this.startQueued()
      return
    }
    if (line.startsWith('Detected joints in ')) {
      const hit = this.cameraAt(line.slice('Detected joints in '.length), ' (')
      const cam = hit?.cam ?? this.cameraOf(line.slice('Detected joints in '.length).replace(/ \([^()]*\)$/, ''))
      const detail = hit ? hit.after.replace(/\)$/, '') : (line.match(/ \(([^()]*)\)$/)?.[1] ?? '')
      this.setVideo(cam, { fraction: 1, state: 'done', detail })
      this.startQueued()
      this.stage = 'detecting'
      this.detail = `Detected joints in ${cam ?? baseName(line.slice('Detected joints in '.length))}`
      return
    }
    if (line.startsWith('Detection failed for ') && !/^Detection failed for \d+ of \d+ video/.test(line)) {
      // the per-file line from stage 1 (the full path on stdout, the file name in the SystemExit text);
      // the "N of M video(s)" summary is handled as an error below
      const hit = this.cameraAt(line.slice('Detection failed for '.length), ': ')
      if (hit) {
        this.setVideo(hit.cam, { fraction: 1, state: 'failed', detail: hit.after })
        this.startQueued()
        this.stage = 'detecting'
        this.detail = `Detection failed for ${hit.cam}`
        return
      }
    }
    if (line.startsWith('Using saved joints for ')) {
      // the joints file named in the bracket repeats the file stem, so it may hold brackets too
      const rest = line.slice('Using saved joints for '.length)
      const cam = this.cameraAt(rest, ' (')?.cam ?? this.cameraOf(rest.replace(/ \([^()]*\)$/, ''))
      this.setVideo(cam, { fraction: 1, state: 'reused', detail: 'saved joints reused' })
      this.stage = 'detecting'
      this.detail = `Reusing saved joints for ${cam ?? baseName(rest)}`
      return
    }
    // run_pipeline.py prints "Chirp at" instead of "Clap at" when the chirp is the sync sound
    if ((m = line.match(/^(?:Clap|Chirp) at (.*)$/)) || line.startsWith('Using saved clap times')) {
      this.finishDetect()
      this.after = WEIGHTS.sync
      this.stage = 'calibrating'
      this.detail = m ? `Synchronised: ${m[1]}` : 'Synchronised from the saved clap times'
      return
    }
    if (line.startsWith('Calibration started from') || line.startsWith('Calibration from the performer')) {
      this.finishDetect()
      this.after = Math.max(this.after, WEIGHTS.sync)
      this.stage = 'calibrating'
      this.detail = line
      return
    }
    if (line.startsWith('Scale:')) {
      this.stage = 'calibrating'
      this.detail = line
      return
    }
    if (line.startsWith('Saved calibration to') || line.startsWith('Using existing calibration')) {
      this.finishDetect()
      this.after = WEIGHTS.sync + WEIGHTS.calibrate
      this.stage = 'triangulating'
      this.detail = 'Triangulating the 3D joints'
      return
    }
    if (line.startsWith('Using saved 3D joints')) {
      this.after = WEIGHTS.sync + WEIGHTS.calibrate + WEIGHTS.triangulate
      this.stage = 'writing'
      this.detail = 'Reusing the saved 3D joints'
      return
    }
    if ((m = line.match(/^Saved \d+ frames of 3D joints to (.+)$/))) {
      this.paths.json = m[1]
      this.after = WEIGHTS.sync + WEIGHTS.calibrate + WEIGHTS.triangulate + WEIGHTS.write * 0.5
      this.stage = 'writing'
      this.detail = 'Writing the skeleton animation'
      return
    }
    if ((m = line.match(/^Saved skeleton animation to (.+)$/))) {
      this.paths.bvh = m[1]
      this.after = WEIGHTS.sync + WEIGHTS.calibrate + WEIGHTS.triangulate + WEIGHTS.write
      this.finishDetect()
      this.stage = 'done'
      this.detail = `Saved ${baseName(m[1])}`
      return
    }
    if ((m = line.match(/^Saved metrics to (.+)$/))) {
      this.paths.metrics = m[1]
      return
    }
    if (line.startsWith('Stopped after')) {
      this.stage = 'done'
      this.detail = line
      return
    }
    // stderr lines were collected by noteStderr; an error printed on stdout is a one-line message
    if (!fromStderr && (line.startsWith('FAILED') || /Error:/.test(line)) && !/^\s/.test(line)) {
      this.message = [line.replace(/^FAILED:\s*/, '')]
    }
    if (line.startsWith('FAILED')) {
      this.stage = 'failed'
      this.detail = this.message.join(' ')
    }
  }

  /** Once a later stage prints, every video that has not failed is done. */
  private finishDetect(): void {
    for (const v of this.videos.values()) {
      if (v.state !== 'failed') {
        v.fraction = 1
        if (v.state !== 'reused') v.state = 'done'
      }
    }
  }
}
