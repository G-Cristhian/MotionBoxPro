/**
 * Runs backend/mocap_pipeline/run_pipeline.py as a child process and turns its
 * output into log lines and progress events. Also runs the pre-flight check,
 * backend/mocap_pipeline/check_videos.py, and the triangulation comparison,
 * backend/mocap_pipeline/compare_triangulation.py, the same way.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync, promises as fs } from 'node:fs'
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

// what the person can do about workers left running, the end of both warnings below
const END_THEM =
  'If python.exe shows in Task Manager, end it there before you run again: a worker left running keeps ' +
  'writing joints files into the output folder.'

/**
 * Shown to the person (the cancelled panel, the note with a kept result, the box before the app exits)
 * when the stop could not reach the detection workers: Windows' taskkill would not start, so only the
 * pipeline itself was ended. The log line from taskkillTree has the system's own error.
 */
export const WORKERS_MAY_BE_LEFT =
  'The detection workers may still be running: Windows could not start taskkill, the command that stops ' +
  `them, so only the pipeline itself was stopped. ${END_THEM}`

/**
 * Shown in the same places when taskkill ran but failed (access denied, for one): it may have stopped
 * some of the processes and not others. `said` is what taskkill printed, kept as its own words.
 */
export function taskkillFailed(code: number | null, said: string): string {
  const how = code === null ? 'was stopped before it finished' : `ended with exit code ${code}`
  return (
    `The detection workers may still be running: taskkill, the command that stops them, ${how}` +
    `${said ? ` and said: ${said.slice(0, 300).replace(/[\s.]+$/, '')}` : ''}. ${END_THEM}`
  )
}

/** How long a cancelled run's result waits for its stop command (taskkill) to report, after the run has ended. */
export const STOP_RESULT_WAIT_MS = 5000

/**
 * Something the app starts and may have to stop before it exits: a run (RunHandle) or a triangulation
 * comparison (CompareHandle). The run keeper (runs.ts) and stopAndWait take either.
 */
export interface Stoppable<R = unknown> {
  done: Promise<R>
  /**
   * Stops it. Resolves once the stop command itself has finished (on Windows, `taskkill`), with a
   * warning for the person when it may not have reached every process, otherwise undefined. A second
   * call returns the first call's stop: one job, one stop.
   */
  cancel(): Promise<string | undefined>
}

/** A run; its stop's warning is WORKERS_MAY_BE_LEFT or taskkillFailed. */
export type RunHandle = Stoppable<RunResult>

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
  let stopWarning: string | undefined // set when Cancel may not have reached the workers (see cancel)
  let stopping: Promise<string | undefined> | undefined // the run's one stop, once Cancel was pressed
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
    child.on('close', (code, signal) => {
      const result = tracker.result(code, cancelled, signal)
      const finish = () => resolve(stopWarning ? { ...result, stopWarning } : result)
      if (!stopping) return finish()
      // a Cancel's taskkill ends the pipeline first and reports a worker it could not stop only when it
      // exits itself, after this: wait for it (at most STOP_RESULT_WAIT_MS), so its warning is in the
      // result and its log line reaches the window while the window still listens
      let timer: NodeJS.Timeout | undefined
      void Promise.race([
        stopping.catch(() => undefined),
        new Promise<void>((done) => (timer = setTimeout(done, STOP_RESULT_WAIT_MS))),
      ]).then(() => {
        clearTimeout(timer)
        finish()
      })
    })
  })

  async function stop(): Promise<string | undefined> {
    if (!child) return undefined
    // only a run still going is cancelled: one that had already failed, been killed or finished
    // (its workers may still hold the pipes) keeps its own result and message
    if (isRunning(child)) {
      cancelled = true
      // the run's 'close' waits for this stop (at most STOP_RESULT_WAIT_MS), so the warning set here is
      // in its result even when taskkill reports after the pipeline has ended
      stopWarning = await killTree(child, onLine)
    } else killGroup(child)
    return stopWarning
  }

  return {
    done,
    // a Quit after a Cancel waits on the Cancel's taskkill instead of starting a second one
    cancel: () => (stopping ??= stop()),
  }
}

/**
 * Cancels a run and waits until it has ended and every stop command has finished, or `timeoutMs` has
 * passed. Resolves with the first warning a stop gave (see RunHandle.cancel), if one came in time.
 *
 * `inFlight` are the stops of earlier runs' Cancels that have not finished yet (their runs may have
 * ended already): the app waits on them too. `run` is the run going now, or null; if it was cancelled
 * already, its cancel() gives back that stop, so no second taskkill is started. The run has ended at its 'close' event, which comes once every process holding its output pipes
 * has gone; on Windows the workers probably do not hold them, so 'close' can follow the parent's exit
 * alone, and waiting for `taskkill` too is what makes sure the workers were reached. The app waits on
 * this before it exits: on Windows the processes it started itself, `taskkill` among them, are ended
 * with it (libuv puts them in a job object that is closed when the app exits) while the pipeline's own
 * workers are not, so exiting at once would cut `taskkill` short and leave the workers detecting.
 */
export async function stopAndWait(
  run: Stoppable | null,
  timeoutMs: number,
  inFlight: Iterable<Promise<string | undefined>> = [],
): Promise<string | undefined> {
  let warning: string | undefined
  const stops = [...inFlight]
  if (run) {
    try {
      stops.push(run.cancel())
    } catch (e) {
      stops.push(Promise.reject(e))
    }
  }
  const stopped = stops.map((s) => s.then((w) => void (warning ??= w ?? undefined)).catch(() => undefined))
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    Promise.all([run?.done, ...stopped]),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs))),
  ])
  clearTimeout(timer)
  return warning
}

/** A file's modification time and size, or null when it is not there: enough to see it was rewritten. */
function fileStamp(file: string): string | null {
  try {
    const st = statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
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
async function killTree(
  child: ChildProcess,
  onLine: (line: string) => void,
  words: StopWords = PIPELINE_WORDS,
): Promise<string | undefined> {
  if (!isRunning(child)) return undefined
  if (process.platform === 'win32') return taskkillTree(child.pid!, () => child.kill(), onLine, nodeSpawn, process.env, words)
  try {
    process.kill(-child.pid!, 'SIGTERM') // the whole group: the child was spawned detached
  } catch {
    child.kill()
  }
  return undefined
}

/** What the log says when taskkill cannot start: what it was meant to stop, and what may be left running. */
export interface StopWords {
  target: string
  left: string
}

const PIPELINE_WORDS: StopWords = {
  target: 'the detection workers',
  left: 'The pipeline itself was stopped, but its workers may still be running',
}

/** A comparison starts no workers: what may be left is the comparison's own Python behind a launcher. */
export const COMPARISON_WORDS: StopWords = {
  target: 'the comparison',
  left: "Only the Python launcher was stopped, so the comparison itself may still be running",
}

/** Windows' own taskkill, by its full path, so a PATH without System32 still finds it. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'taskkill.exe')
}

/** taskkill's exit code when the process was not there (it had just ended by itself): nothing to report. */
const TASKKILL_NOT_FOUND = 128

/** How much of taskkill's output is kept: far more than a whole tree's lines (about 90 characters each). */
const TASKKILL_OUTPUT_LIMIT = 64 * 1024
// errors that only mean a process was already gone: "not found", or one that ended by itself while taskkill
// worked on the tree ("There is no running instance of the task", common with /T)
const GONE = /not found/i
const HARMLESS = /not found|no running instance/i

/** Each error taskkill printed (from its "ERROR:" to the next line that is not part of it), on one line. */
function errorBlocks(output: string): string[] {
  return output
    .split(/(?=ERROR:)/)
    .filter((block) => block.startsWith('ERROR:'))
    .map((block) => block.split(/\r?\n(?=SUCCESS:|INFO:|WARNING:)/)[0].replace(/\s+/g, ' ').trim())
}

/**
 * What a taskkill that exited with an error said, read per error it printed: 'gone' when every error is
 * a process that was not there; 'harmless' when every error is that or a process that ended by itself;
 * otherwise 'failed' (access denied, for one). Also 'failed' for output it cannot read, such as a Windows
 * in another language, and when the output was cut short (`cut`): an error past the cut could be the
 * real one. When in doubt, the person is told.
 */
export function readTaskkillErrors(output: string, cut = false): 'gone' | 'harmless' | 'failed' {
  const errors = errorBlocks(output)
  if (!errors.length || cut) return 'failed'
  if (errors.every((e) => GONE.test(e))) return 'gone'
  if (errors.every((e) => HARMLESS.test(e))) return 'harmless'
  return 'failed'
}

/**
 * The words to quote from taskkill: the errors that are not harmless (so its SUCCESS lines and the
 * processes that were already gone do not crowd out "Access is denied"), else every error, else its whole
 * output on one line.
 */
export function taskkillSaid(output: string): string {
  const errors = errorBlocks(output)
  const problems = errors.filter((e) => !HARMLESS.test(e))
  if (problems.length) return problems.join(' ')
  if (errors.length) return errors.join(' ')
  return output.replace(/\s+/g, ' ').trim()
}

/**
 * Windows: ends the pipeline and every process it started (`taskkill /T /F`), resolving once taskkill
 * has exited (its 'close', after its output). taskkill is tried by its full path, then as plain
 * `taskkill` from the PATH. If neither starts (an 'error' event, or spawn throwing at once, as Node does
 * for some system errors), only the pipeline itself can be ended (`killParent`); its detection workers
 * then keep running, so the log says so with the system's error and the promise resolves with
 * WORKERS_MAY_BE_LEFT. A taskkill that ran but failed (access denied, for one) may have left some of
 * them too: the log gets its exit code and what it printed, the pipeline itself is ended as well (it may
 * be the process taskkill could not stop), and the promise resolves with taskkillFailed. "Not found"
 * (exit code 128, or every error it printed) is left out: it only means the pipeline had already ended,
 * unless a real error was printed beside it. Errors that are only processes ending by themselves mid-stop
 * get the log line but no warning (readTaskkillErrors). The warning and the log line quote taskkill's
 * errors, not its SUCCESS lines (taskkillSaid).
 */
export function taskkillTree(
  pid: number,
  killParent: () => void,
  onLine: (line: string) => void,
  spawn: typeof nodeSpawn = nodeSpawn,
  env: NodeJS.ProcessEnv = process.env,
  words: StopWords = PIPELINE_WORDS,
): Promise<string | undefined> {
  const commands = [taskkillPath(env), 'taskkill']
  return new Promise((resolve) => {
    const endParent = () => {
      try {
        killParent()
      } catch {
        // already gone
      }
    }
    const attempt = (i: number): void => {
      let failed = false
      let output = ''
      let cut = false
      const couldNotStart = (e: unknown): void => {
        if (failed) return
        failed = true
        if (i + 1 < commands.length) return attempt(i + 1)
        const why = e instanceof Error ? e.message : String(e)
        onLine(
          `Could not start taskkill to stop ${words.target}: ${why}. ` +
            `${words.left}: if python.exe shows in Task Manager, end it there.`,
        )
        endParent()
        resolve(WORKERS_MAY_BE_LEFT)
      }
      let killer: ChildProcess
      try {
        killer = spawn(commands[i], ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      } catch (e) {
        return couldNotStart(e)
      }
      const collect = (chunk: Buffer | string) => {
        if (output.length < TASKKILL_OUTPUT_LIMIT) output += chunk.toString()
        else cut = true
      }
      killer.stdout?.on('data', collect)
      killer.stderr?.on('data', collect)
      killer.on('error', couldNotStart)
      // 'close' (after its output) can also follow a failed start; only a taskkill that ran counts
      killer.on('close', (code: number | null) => {
        if (failed) return
        if (code === 0) return resolve(undefined)
        const errors = readTaskkillErrors(output, cut)
        // 128 is "not found": the pipeline had already ended. Only a real error printed beside it counts
        if (code === TASKKILL_NOT_FOUND && !(errors === 'failed' && errorBlocks(output).some((e) => !HARMLESS.test(e))))
          return resolve(undefined)
        if (errors === 'gone') return resolve(undefined)
        const said = taskkillSaid(output).slice(0, 500) + (cut ? ' (output cut short)' : '')
        onLine(`taskkill ended with exit code ${code}${said ? `: ${said}` : ''}`)
        if (errors === 'harmless') return resolve(undefined) // only processes that had ended by themselves
        endParent()
        resolve(taskkillFailed(code, said))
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

/**
 * Shown to the person (the cancelled comparison's panel, the box before the app exits) when a comparison's
 * stop may not have reached it: taskkill would not start, or ran and failed. The log has taskkill's own
 * words. A comparison left running only finishes its sums and rewrites its own report; it touches none of
 * the run's files.
 */
export const COMPARISON_MAY_BE_LEFT =
  'The comparison may still be running in the background: Windows could not stop it (the log above has ' +
  'what taskkill said). If python.exe shows in Task Manager, end it there; otherwise it finishes by itself ' +
  'and only rewrites the comparison report.'

/** A running comparison: its result, and its stop (one per comparison, as a run's). */
export type CompareHandle = Stoppable<CompareResult>

/**
 * D-004: redoes only the 3D step of the finished run in outDir with today's
 * method and C, then reads the report it saved next to out3d.json. About 20 s
 * per minute of video. Everything it prints also goes to onLine. On failure
 * the error is the comparison's own last message (a missing file, a damaged
 * one), why Python could not start, or "Cancelled" after cancel(). It
 * starts no worker processes, but the Python it runs may itself be a launcher
 * (a Windows venv's python.exe), so cancel stops the whole tree the way the
 * run's cancel does (killTree), and its result waits for that stop (at most
 * STOP_RESULT_WAIT_MS) so a warning (COMPARISON_MAY_BE_LEFT) is in it. A cancel
 * that arrives after the comparison already finished and saved its report
 * gives the normal result, with no warning: also when it lands while Python is
 * still printing the table it has saved (the report file changed since the
 * start, compared by its time and size, so the PC's and a NAS's clocks need
 * not agree), and when taskkill then fails on a Python that was exiting.
 */
export function runCompare(
  outDir: string,
  smoother: Smoother,
  onLine: (line: string) => void,
  spawn: typeof nodeSpawn = nodeSpawn,
  kill: typeof killTree = killTree,
): CompareHandle {
  const python = resolvePython()
  const args = compareArgs(outDir, smoother)
  onLine(commandLine(python, args))
  const errLines: string[] = []
  const file = path.join(outDir, COMPARISON_FILE)
  const before = fileStamp(file)
  // the comparison saved a new report since it started (Python writes it in one step: tmp file, then replace)
  const saved = () => {
    const now = fileStamp(file)
    return now !== null && now !== before
  }
  let child: ChildProcess | null = null
  let cancelled = false
  let stopWarning: string | undefined
  let stopping: Promise<string | undefined> | undefined // the comparison's one stop, once cancelled
  const done = new Promise<CompareResult>((resolve) => {
    let settled = false
    const finish = (r: CompareResult) => {
      if (!settled) {
        settled = true
        resolve(r)
      }
    }
    // a cancelled comparison's result waits for its taskkill to report (at most STOP_RESULT_WAIT_MS)
    const cancelledResult = () => {
      const give = () => finish(stopWarning ? { ok: false, error: 'Cancelled', stopWarning } : { ok: false, error: 'Cancelled' })
      if (!stopping) return give()
      let timer: NodeJS.Timeout | undefined
      void Promise.race([
        stopping.catch(() => undefined),
        new Promise<void>((done) => (timer = setTimeout(done, STOP_RESULT_WAIT_MS))),
      ]).then(() => {
        clearTimeout(timer)
        give()
      })
    }
    let proc: ChildProcess
    try {
      proc = spawn(python, args, {
        cwd: BACKEND_DIR,
        env: { ...process.env, ...PYTHON_ENV },
        windowsHide: true,
        // its own process group, so killTree can reach anything it starts (as runPipeline)
        detached: process.platform !== 'win32',
      })
    } catch (e) {
      // Node throws at once for some system errors instead of an 'error' event
      const why = e instanceof Error ? e.message : String(e)
      onLine(`Could not start ${python}: ${why}`)
      finish({ ok: false, error: `Could not start ${python}: ${why}` })
      return
    }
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
      // exit code 0, or a cancel that ended it after it saved its report: it finished before the cancel could stop it
      const finished = code === 0 || (cancelled && saved())
      if (!finished && cancelled) {
        cancelledResult()
        return
      }
      if (!finished) {
        finish({ ok: false, error: errLines.slice(-1)[0] ?? `The comparison stopped with exit code ${code}` })
        return
      }
      try {
        finish({ ok: true, report: parseComparison(await fs.readFile(file, 'utf8')) })
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e)
        finish({ ok: false, error: `Could not read ${file}: ${why}` })
      }
    })
  })
  async function stop(): Promise<string | undefined> {
    const c = child as ChildProcess | null
    // one that has already ended (finished, failed or never started) keeps its own result
    if (!c || !isRunning(c)) return undefined
    cancelled = true
    // the leftover is the comparison's own Python, not detection workers: its own words for the person
    const failed = await kill(c, onLine, COMPARISON_WORDS)
    // taskkill also "fails" on a Python that was exiting after it finished: nothing is left to warn about
    const finishedAnyway = c.exitCode === 0 || saved()
    stopWarning = failed && !finishedAnyway ? COMPARISON_MAY_BE_LEFT : undefined
    return stopWarning
  }

  return {
    done,
    // a Quit after a Cancel waits on the Cancel's taskkill instead of starting a second one
    cancel: () => (stopping ??= stop()),
  }
}
