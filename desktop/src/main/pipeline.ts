/**
 * Runs backend/mocap_pipeline/run_pipeline.py as a child process and turns its
 * output into log lines and progress events. Also runs the pre-flight check,
 * backend/mocap_pipeline/check_videos.py, and the triangulation comparison,
 * backend/mocap_pipeline/compare_triangulation.py, the same way.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { createInterface } from 'node:readline'
import path from 'node:path'

import { parseCheckOutput } from '../shared/check'
import { COMPARISON_FILE, parseComparison } from '../shared/comparison'
import { ProgressTracker } from '../shared/progress'
import type { CheckResult, CompareResult, Progress, RunOptions, RunResult, Smoother } from '../shared/types'

/** The repository root: this file is desktop/dist/main/main/pipeline.js. */
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')
export const BACKEND_DIR = path.join(REPO_ROOT, 'backend')

const PYTHON_ENV = { MOCAP_PROGRESS: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }

/** The backend venv's Python if it exists, otherwise whatever `python3` / `python` is on the PATH. */
export function resolvePython(): string {
  const candidates = [
    path.join(BACKEND_DIR, '.venv', 'Scripts', 'python.exe'),
    path.join(BACKEND_DIR, '.venv', 'bin', 'python'),
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return process.platform === 'win32' ? 'python' : 'python3'
}

export function pipelineArgs(options: RunOptions): string[] {
  const args = [
    '-u',
    '-m',
    'mocap_pipeline.run_pipeline',
    ...options.videos,
    '--height-m',
    String(options.heightM),
    '--out',
    path.join(options.outDir, 'out3d.json'),
    '--calibration',
    path.join(options.outDir, 'calibration.json'),
    '--detector',
    options.detector,
    '--smoother',
    options.smoother,
    '--fov',
    String(options.fov),
    '--jobs',
    String(options.jobs),
  ]
  // the pipeline's own default is 1.0; only pass a changed value so the command stays readable
  if (options.clapThreshold !== 1) args.push('--clap-threshold', String(options.clapThreshold))
  if (options.clapTimes) args.push('--sync', ...options.clapTimes.map(String))
  if (options.recalibrate) args.push('--recalibrate')
  if (options.resume) args.push('--resume')
  return args
}

export function checkArgs(videos: string[], clapThreshold: number): string[] {
  const args = ['-u', '-m', 'mocap_pipeline.check_videos', ...videos]
  if (clapThreshold !== 1) args.push('--clap-threshold', String(clapThreshold))
  return args
}

/** The comparison of today's triangulation with C on the run in outDir; the same file names pipelineArgs uses. */
export function compareArgs(outDir: string, smoother: Smoother): string[] {
  return [
    '-u',
    '-m',
    'mocap_pipeline.compare_triangulation',
    '--out',
    path.join(outDir, 'out3d.json'),
    '--calibration',
    path.join(outDir, 'calibration.json'),
    '--smoother',
    smoother,
  ]
}

function commandLine(python: string, args: string[]): string {
  return `$ ${python} ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`
}

export interface RunHandle {
  done: Promise<RunResult>
  cancel(): void
}

export function runPipeline(
  options: RunOptions,
  onLine: (line: string) => void,
  onProgress: (progress: Progress) => void,
): RunHandle {
  const tracker = new ProgressTracker(options.videos)
  const python = resolvePython()
  const args = pipelineArgs(options)
  onLine(commandLine(python, args))

  let child: ChildProcess
  let cancelled = false
  const done = new Promise<RunResult>((resolve) => {
    child = spawn(python, args, {
      cwd: BACKEND_DIR,
      env: { ...process.env, ...PYTHON_ENV },
      windowsHide: true,
      // its own process group, so cancel can reach the detection workers too (see killTree)
      detached: process.platform !== 'win32',
    })
    child.on('error', (e) => {
      onLine(`Could not start ${python}: ${e.message}`)
      resolve({ ok: false, exitCode: null, error: `Could not start ${python}: ${e.message}` })
    })
    const feed = (fromStderr: boolean) => (line: string) => {
      onLine(line)
      const p = tracker.feed(line, fromStderr)
      if (p) onProgress(p)
    }
    if (child.stdout) createInterface({ input: child.stdout }).on('line', feed(false))
    if (child.stderr) createInterface({ input: child.stderr }).on('line', feed(true))
    child.on('close', (code) => resolve(tracker.result(code, cancelled)))
  })

  return {
    done,
    cancel() {
      cancelled = true
      if (child) killTree(child)
    },
  }
}

/**
 * Stops the pipeline together with the worker processes stage 1 spawns for
 * `--jobs`. Killing the parent alone leaves them detecting: they keep the
 * output pipes open, so the run would never report back, and they would still
 * write their joints files.
 */
function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill())
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM') // the whole group: the child was spawned detached
    } catch {
      child.kill()
    }
  }
}

/** The pre-flight check: seconds per take, no pose model. Everything it prints also goes to onLine. */
export function runCheck(videos: string[], clapThreshold: number, onLine: (line: string) => void): Promise<CheckResult> {
  const python = resolvePython()
  const args = checkArgs(videos, clapThreshold)
  onLine(commandLine(python, args))
  const lines: string[] = []
  return new Promise((resolve) => {
    const child = spawn(python, args, { cwd: BACKEND_DIR, env: { ...process.env, ...PYTHON_ENV }, windowsHide: true })
    child.on('error', (e) => {
      onLine(`Could not start ${python}: ${e.message}`)
      resolve({ ok: false, videos: [], across: [], output: '', error: `Could not start ${python}: ${e.message}` })
    })
    const collect = (line: string) => {
      onLine(line)
      lines.push(line)
    }
    if (child.stdout) createInterface({ input: child.stdout }).on('line', collect)
    if (child.stderr) createInterface({ input: child.stderr }).on('line', collect)
    child.on('close', (code) => {
      const result = parseCheckOutput(lines.join('\n'), code)
      // nothing parsed and a non-zero exit: the check itself did not run (missing module, bad Python)
      if (!result.videos.length && code !== 0) result.error = lines.filter((l) => l.trim()).slice(-1)[0] ?? `exit code ${code}`
      resolve(result)
    })
  })
}

/** A running comparison: its result, and a way to stop it. */
export interface CompareHandle {
  done: Promise<CompareResult>
  cancel(): void
}

/**
 * D-004: redoes only the 3D step of the finished run in outDir with today's
 * method and C, then reads the report it saved next to out3d.json. About 20 s
 * per minute of video. Everything it prints also goes to onLine. On failure
 * the error is the comparison's own last message (a missing file, a damaged
 * one), why Python could not start, or "Cancelled" after cancel(). It
 * starts no worker processes, but the Python it runs may itself be a launcher
 * (a Windows venv's python.exe), so cancel stops the whole tree the way the
 * run's cancel does (killTree). A cancel that arrives after the comparison
 * already finished and saved its report gives the normal result.
 */
export function runCompare(outDir: string, smoother: Smoother, onLine: (line: string) => void): CompareHandle {
  const python = resolvePython()
  const args = compareArgs(outDir, smoother)
  onLine(commandLine(python, args))
  const errLines: string[] = []
  let child: ChildProcess | null = null
  let cancelled = false
  const done = new Promise<CompareResult>((resolve) => {
    let settled = false
    const finish = (r: CompareResult) => {
      if (!settled) {
        settled = true
        resolve(r)
      }
    }
    const proc = spawn(python, args, {
      cwd: BACKEND_DIR,
      env: { ...process.env, ...PYTHON_ENV },
      windowsHide: true,
      // its own process group, so killTree can reach anything it starts (as runPipeline)
      detached: process.platform !== 'win32',
    })
    child = proc
    proc.on('error', (e) => {
      onLine(`Could not start ${python}: ${e.message}`)
      finish({ ok: false, error: `Could not start ${python}: ${e.message}` })
    })
    if (proc.stdout) createInterface({ input: proc.stdout }).on('line', onLine)
    if (proc.stderr)
      createInterface({ input: proc.stderr }).on('line', (line) => {
        onLine(line)
        if (line.trim()) errLines.push(line)
      })
    proc.on('close', async (code) => {
      // exit code 0 means it finished and saved its report before the cancel could stop it
      if (cancelled && code !== 0) {
        finish({ ok: false, error: 'Cancelled' })
        return
      }
      if (code !== 0) {
        finish({ ok: false, error: errLines.slice(-1)[0] ?? `The comparison stopped with exit code ${code}` })
        return
      }
      const file = path.join(outDir, COMPARISON_FILE)
      try {
        finish({ ok: true, report: parseComparison(await fs.readFile(file, 'utf8')) })
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e)
        finish({ ok: false, error: `Could not read ${file}: ${why}` })
      }
    })
  })
  return {
    done,
    cancel() {
      cancelled = true
      const c = child as ChildProcess | null
      if (c) killTree(c)
    },
  }
}
