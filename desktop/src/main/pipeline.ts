/**
 * Runs backend/mocap_pipeline/run_pipeline.py as a child process and turns its
 * output into log lines and progress events. Also runs the pre-flight check,
 * backend/mocap_pipeline/check_videos.py, the same way.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import path from 'node:path'

import { parseCheckOutput } from '../shared/check'
import { ProgressTracker } from '../shared/progress'
import type { CheckResult, Progress, RunOptions, RunResult } from '../shared/types'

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

function commandLine(python: string, args: string[]): string {
  return `$ ${python} ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`
}

export interface RunHandle {
  done: Promise<RunResult>
  /** Stops the run. Resolves once the stop command itself has finished (on Windows, `taskkill`). */
  cancel(): Promise<void>
}

export function runPipeline(
  options: RunOptions,
  onLine: (line: string) => void,
  onProgress: (progress: Progress) => void,
): RunHandle {
  const tracker = new ProgressTracker(options.videos, options.jobs)
  const python = resolvePython()
  const args = pipelineArgs(options)
  onLine(commandLine(python, args))

  let child: ChildProcess
  let cancelled = false
  const done = new Promise<RunResult>((resolve) => {
    child = nodeSpawn(python, args, {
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
    // the system stopped the pipeline itself (out of memory, most often): stop its detection workers
    // too, or they hold the output pipes open, 'close' never comes and the window waits on "detecting"
    // until Cancel, never showing the signal or the memory advice
    child.on('exit', (_code, signal) => {
      if (signal && !cancelled) killGroup(child)
    })
    child.on('close', (code, signal) => resolve(tracker.result(code, cancelled, signal)))
  })

  return {
    done,
    async cancel() {
      if (!child) return
      // only a run still going is cancelled: one that had already failed, been killed or finished
      // (its workers may still hold the pipes) keeps its own result and message
      if (isRunning(child)) {
        cancelled = true
        await killTree(child, onLine)
      } else killGroup(child)
    },
  }
}

/**
 * Cancels a run and waits until it has ended and the stop command has finished, or `timeoutMs` has
 * passed. The run has ended at its 'close' event, which comes once every process holding its output pipes
 * has gone; on Windows the workers probably do not hold them, so 'close' can follow the parent's exit
 * alone, and waiting for `taskkill` too is what makes sure the workers were reached. The app waits on
 * this before it exits: on Windows the processes it started itself, `taskkill` among them, are ended
 * with it (libuv puts them in a job object that is closed when the app exits) while the pipeline's own
 * workers are not, so exiting at once would cut `taskkill` short and leave the workers detecting.
 */
export async function stopAndWait(run: RunHandle, timeoutMs: number): Promise<void> {
  const stopped = run.cancel().catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    Promise.all([run.done, stopped]),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs))),
  ])
  clearTimeout(timer)
}

function isRunning(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null
}

/**
 * Stops the pipeline together with the worker processes stage 1 spawns for
 * `--jobs`. Killing the parent alone leaves them detecting: they keep the
 * output pipes open, so the run would never report back, and they would still
 * write their joints files.
 */
async function killTree(child: ChildProcess, onLine: (line: string) => void): Promise<void> {
  if (!isRunning(child)) return
  if (process.platform === 'win32') {
    await taskkillTree(child.pid!, () => child.kill(), onLine)
  } else {
    try {
      process.kill(-child.pid!, 'SIGTERM') // the whole group: the child was spawned detached
    } catch {
      child.kill()
    }
  }
}

/** Windows' own taskkill, by its full path, so a PATH without System32 still finds it. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'taskkill.exe')
}

/**
 * Windows: ends the pipeline and every process it started (`taskkill /T /F`), resolving once taskkill
 * has exited. taskkill is tried by its full path, then as plain `taskkill` from the PATH. If neither
 * starts, only the pipeline itself can be ended (`killParent`); its detection workers then keep running,
 * so the log says so and how to end them.
 */
export function taskkillTree(
  pid: number,
  killParent: () => void,
  onLine: (line: string) => void,
  spawn: typeof nodeSpawn = nodeSpawn,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const commands = [taskkillPath(env), 'taskkill']
  return new Promise((resolve) => {
    const attempt = (i: number) => {
      let failed = false
      const killer = spawn(commands[i], ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      killer.on('error', (e) => {
        failed = true
        if (i + 1 < commands.length) return attempt(i + 1)
        killParent()
        onLine(
          `Could not start taskkill to stop the detection workers: ${e.message}. ` +
            'The pipeline itself was stopped, but its workers may still be running: ' +
            'if python.exe shows in Task Manager, end it there.',
        )
        resolve()
      })
      // 'exit' can also follow a failed start; only a taskkill that ran counts
      killer.on('exit', () => {
        if (!failed) resolve()
      })
    }
    attempt(0)
  })
}

/**
 * Stops whatever is left of the pipeline's process group after the pipeline itself has ended. Outside
 * Windows the group outlives its leader while a worker is alive, so this reaches the workers. On
 * Windows `taskkill /T` needs the parent to find the tree, so a parent that has gone cannot be helped
 * here.
 */
function killGroup(child: ChildProcess): void {
  if (process.platform === 'win32' || child.pid === undefined) return
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    // no such group: nothing was left
  }
}

/** The pre-flight check: seconds per take, no pose model. Everything it prints also goes to onLine. */
export function runCheck(videos: string[], clapThreshold: number, onLine: (line: string) => void): Promise<CheckResult> {
  const python = resolvePython()
  const args = checkArgs(videos, clapThreshold)
  onLine(commandLine(python, args))
  const lines: string[] = []
  return new Promise((resolve) => {
    const child = nodeSpawn(python, args, { cwd: BACKEND_DIR, env: { ...process.env, ...PYTHON_ENV }, windowsHide: true })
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
