/** The page: pick videos, check them, run, watch the bar, then play the result and read the numbers. */
import { metricSections, summarise, type RunSummary } from '../shared/metrics'
import { errorText } from '../shared/errors'
import { videosAfterStop } from '../shared/progress'
import type { Backend, CheckResult, Progress, RunOptions, Smoother, VideoFile } from '../shared/types'
import { BvhViewer } from './viewer'

const backend: Backend = (window as unknown as { backend?: Backend }).backend ?? (await import('./mock')).mock
const inElectron = 'backend' in window

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const setup = $('setup')
const progressPanel = $('progress')
const preview = $('preview')
const videoList = $<HTMLUListElement>('videos')
const folderLabel = $('folder')
const checkButton = $<HTMLButtonElement>('check')
const checkBox = $('check-result')
const runButton = $<HTMLButtonElement>('run')
const setupError = $('setup-error')
const heightNote = $('height-note')
const bar = $<HTMLProgressElement>('bar')
const stageLabel = $('stage')
const detailLabel = $('detail')
const videoProgress = $<HTMLUListElement>('video-progress')
const log = $<HTMLPreElement>('log')
const resultError = $('result-error')
const timeSlider = $<HTMLInputElement>('time')
const clockLabel = $('clock')
const playButton = $<HTMLButtonElement>('play')
const viewerBox = $('viewer')
const transport = $('transport')
const metricsBox = $('metrics')
const runsBox = $('runs-box')
const runsTable = $<HTMLTableElement>('runs')
const rerunButton = $<HTMLButtonElement>('rerun-smoother')

if (!inElectron) $('python-note').textContent = 'browser preview with a mocked pipeline'

interface Picked extends VideoFile {
  use: boolean
}
interface PastRun {
  summary: RunSummary
  outDir: string
}
let videoDir: string | null = null
let picked: Picked[] = []
let outDir = ''
let viewer: BvhViewer | null = null
let lastOptions: RunOptions | null = null
let runs: PastRun[] = []

// ---- 1. setup --------------------------------------------------------------------------

function chosenVideos(): string[] {
  return picked.filter((p) => p.use).map((p) => p.path)
}

function renderVideos(): void {
  videoList.replaceChildren()
  picked.forEach((v, i) => {
    const li = document.createElement('li')
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = v.use
    check.addEventListener('change', () => {
      v.use = check.checked
      renderVideos()
    })
    const order = document.createElement('span')
    order.className = 'order'
    order.textContent = v.use ? `cam${picked.filter((p, j) => p.use && j < i).length}` : '—'
    const name = document.createElement('span')
    name.className = 'name mono'
    name.textContent = v.name
    const size = document.createElement('span')
    size.className = 'muted small'
    size.textContent = `${v.sizeMb} MB`
    const up = document.createElement('button')
    up.className = 'btn'
    up.textContent = '↑'
    up.title = 'Earlier camera'
    up.disabled = i === 0
    up.addEventListener('click', () => {
      ;[picked[i - 1], picked[i]] = [picked[i], picked[i - 1]]
      renderVideos()
    })
    const down = document.createElement('button')
    down.className = 'btn'
    down.textContent = '↓'
    down.title = 'Later camera'
    down.disabled = i === picked.length - 1
    down.addEventListener('click', () => {
      ;[picked[i + 1], picked[i]] = [picked[i], picked[i + 1]]
      renderVideos()
    })
    li.append(check, order, name, size, up, down)
    videoList.append(li)
  })
  const chosen = picked.filter((p) => p.use).length
  runButton.disabled = chosen < 2
  checkButton.disabled = chosen < 1
  setupError.textContent = picked.length && chosen < 2 ? 'Pick at least two videos.' : ''
}

$('choose').addEventListener('click', async () => {
  const dir = await backend.chooseDirectory()
  if (!dir) return
  videoDir = dir
  folderLabel.textContent = dir
  const videos = await backend.listVideos(dir)
  picked = videos.map((v) => ({ ...v, use: true }))
  outDir = await backend.defaultOutDir(dir)
  $<HTMLInputElement>('outdir').value = outDir
  checkBox.hidden = true
  if (!videos.length) setupError.textContent = 'No .mov or .mp4 files in that folder.'
  renderVideos()
})

function updateHeightNote(): void {
  heightNote.hidden = $<HTMLInputElement>('recalibrate').checked
}
$('recalibrate').addEventListener('change', updateHeightNote)
updateHeightNote()

function readClapThreshold(): number | string {
  const t = Number($<HTMLInputElement>('clap-threshold').value)
  return t > 0 && t <= 10 ? t : 'The clap threshold must be above 0 and at most 10.'
}

/** The clap-times box: blank is null; otherwise one number per chosen video. */
function readClapTimes(videos: number): number[] | null | string {
  const text = $<HTMLInputElement>('clap-times').value.trim()
  if (!text) return null
  const times = text.split(/[\s,;]+/).map(Number)
  if (times.some((t) => !isFinite(t) || t < 0)) return 'Clap times must be numbers of seconds, e.g. 1.25 0.80 1.10'
  if (times.length !== videos) return `Give ${videos} clap times, one per video in camera order (got ${times.length}).`
  return times
}

function readOptions(): RunOptions | string {
  const videos = chosenVideos()
  const heightM = Number($<HTMLInputElement>('height').value)
  const fov = Number($<HTMLInputElement>('fov').value)
  const jobs = Number($<HTMLInputElement>('jobs').value)
  outDir = $<HTMLInputElement>('outdir').value.trim()
  if (videos.length < 2) return 'Pick at least two videos.'
  if (!(heightM >= 1 && heightM <= 2.5)) return 'Height must be between 1 and 2.5 metres.'
  if (!(fov >= 30 && fov <= 120)) return 'Field of view must be between 30 and 120 degrees.'
  if (!(Number.isInteger(jobs) && jobs >= 0 && jobs <= 16)) return 'Videos detected at once must be a whole number from 0 (automatic) to 16.'
  const clapThreshold = readClapThreshold()
  if (typeof clapThreshold === 'string') return clapThreshold
  const clapTimes = readClapTimes(videos.length)
  if (typeof clapTimes === 'string') return clapTimes
  if (!outDir) return 'Give an output folder.'
  return {
    videos,
    heightM,
    fov,
    outDir,
    detector: $<HTMLSelectElement>('detector').value as RunOptions['detector'],
    smoother: $<HTMLSelectElement>('smoother').value as RunOptions['smoother'],
    clapThreshold,
    clapTimes,
    jobs,
    recalibrate: $<HTMLInputElement>('recalibrate').checked,
    resume: $<HTMLInputElement>('resume').checked,
  }
}

// ---- 1b. the pre-flight check ----------------------------------------------------------------

function renderCheck(result: CheckResult): void {
  checkBox.replaceChildren()
  checkBox.hidden = false
  if (result.error && !result.videos.length) {
    const p = document.createElement('div')
    p.className = 'fail'
    p.textContent = `The check could not run: ${result.error}`
    checkBox.append(p)
    return
  }
  for (const v of result.videos) {
    const row = document.createElement('div')
    row.className = 'file'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = v.name
    const facts = document.createElement('span')
    facts.className = 'facts'
    const parts = [v.video, v.lens, v.clapS === undefined ? undefined : `clap at ${v.clapS.toFixed(2)} s`].filter(Boolean)
    facts.textContent = parts.join(' · ') || 'could not be read'
    row.append(name, facts)
    for (const w of v.warnings) {
      const s = document.createElement('span')
      s.className = 'warn'
      s.textContent = `warning: ${w}`
      row.append(document.createElement('span'), s)
    }
    for (const f of v.failures) {
      const s = document.createElement('span')
      s.className = 'fail'
      s.textContent = `problem: ${f}`
      row.append(document.createElement('span'), s)
    }
    checkBox.append(row)
  }
  for (const a of result.across) {
    const s = document.createElement('div')
    s.className = a.startsWith('claps ') ? 'facts' : 'warn'
    s.textContent = a.startsWith('claps ') ? `across cameras: ${a.slice(6)}` : `across cameras, warning: ${a}`
    checkBox.append(s)
  }
  const verdict = document.createElement('div')
  verdict.className = `verdict ${result.ok ? 'good' : 'bad'}`
  const failed = result.videos.filter((v) => v.failures.length).length
  verdict.textContent = result.ok
    ? 'All files usable.'
    : `${failed || 'Some'} file(s) the pipeline cannot use.` +
      (result.videos.some((v) => v.failures.some((f) => f.startsWith('no clap')))
        ? ' For a faint clap, lower the clap loudness threshold or give the clap times by hand.'
        : '')
  checkBox.append(verdict)
}

checkButton.addEventListener('click', async () => {
  const threshold = readClapThreshold()
  if (typeof threshold === 'string') {
    setupError.textContent = threshold
    return
  }
  setupError.textContent = ''
  checkButton.disabled = true
  checkButton.textContent = 'Checking…'
  const offLog = backend.onLog(appendLog)
  try {
    renderCheck(await backend.checkVideos(chosenVideos(), threshold))
  } catch (e) {
    renderCheck({ ok: false, videos: [], across: [], output: '', error: errorText(e) })
  } finally {
    offLog()
    checkButton.textContent = 'Check the videos'
    checkButton.disabled = chosenVideos().length < 1
  }
})

// ---- 2. progress -------------------------------------------------------------------------

function showProgress(p: Progress): void {
  bar.value = Math.round(p.fraction * 1000)
  stageLabel.textContent = p.stage
  stageLabel.className = `pill ${p.stage === 'done' || p.stage === 'failed' || p.stage === 'cancelled' ? p.stage : ''}`
  detailLabel.textContent = p.detail
  videoProgress.replaceChildren()
  for (const v of p.videos ?? []) {
    const li = document.createElement('li')
    const state = document.createElement('span')
    state.className = `state ${v.state}`
    state.textContent = v.state
    const name = document.createElement('span')
    name.className = 'name mono'
    name.textContent = v.name
    const detail = document.createElement('span')
    detail.className = 'vdetail'
    detail.textContent = v.detail
    li.append(state, name, detail)
    videoProgress.append(li)
  }
}

function appendLog(line: string): void {
  log.textContent += line + '\n'
  if (log.textContent.length > 200_000) log.textContent = log.textContent.slice(-150_000)
  log.scrollTop = log.scrollHeight
}

function fileName(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path
}

async function startRun(options: RunOptions): Promise<void> {
  setupError.textContent = ''
  setup.hidden = true
  preview.hidden = true
  progressPanel.hidden = false
  log.textContent = ''
  resultError.classList.remove('note')
  // the previous take's skeleton, play row and runs table stay hidden until this run has a good result
  showTakeResult(false)
  // and the previous run's quality numbers: a run that finishes without a skeleton must not show them as its own
  metricsBox.replaceChildren()
  // fresh rows, one per chosen video: a run that stops before its first progress line must not show
  // the previous run's bar and files
  latestProgress = {
    stage: 'starting',
    fraction: 0,
    detail: 'Starting the pipeline',
    videos: options.videos.map((v) => ({ name: fileName(v), state: 'waiting', detail: '' })),
  }
  showProgress(latestProgress)
  $<HTMLButtonElement>('cancel').disabled = false
  lastOptions = options

  const offLog = backend.onLog(appendLog)
  const offProgress = backend.onProgress(showProgress)
  let result
  try {
    result = await backend.run(options)
  } catch (e) {
    result = { ok: false, exitCode: null, error: errorText(e) }
  } finally {
    offLog()
    offProgress()
  }
  $<HTMLButtonElement>('cancel').disabled = true

  if (result.cancelled) {
    // the person's own stop, not a failure: no red, and the log stays as they left it
    const videos = videosAfterStop(currentProgress().videos, 'cancelled')
    showProgress({ ...currentProgress(), videos, stage: 'cancelled', detail: 'Cancelled' })
    preview.hidden = false
    resultError.classList.add('note')
    resultError.textContent =
      'The run was cancelled. The stages it had finished are kept in the output folder: tick Resume and run again to continue from them.' +
      (result.stopWarning ? `\n\n${result.stopWarning}` : '')
    metricsBox.replaceChildren()
    rerunButton.disabled = true
    return
  }
  if (!result.ok) {
    // videos being detected when the run died did not finish; queued ones never ran (videosAfterStop)
    const videos = videosAfterStop(currentProgress().videos, 'failed')
    // the first line only: the whole message is in the result box below
    showProgress({ ...currentProgress(), videos, stage: 'failed', detail: (result.error ?? 'Failed').split('\n')[0] })
    preview.hidden = false
    resultError.textContent = result.error ?? 'The pipeline failed. The log above has the details.'
    $<HTMLDetailsElement>('log-box').open = true
    metricsBox.replaceChildren()
    rerunButton.disabled = true
    return
  }
  showProgress({ ...currentProgress(), stage: 'done', fraction: 1, detail: 'Finished' })
  // a Cancel that came after the skeleton was saved keeps the result, but may still have left the workers
  const note = [result.note, result.stopWarning].filter(Boolean).join(' ') || undefined
  await showResult(result.bvhPath, result.metricsPath, note)
}

let latestProgress: Progress = { stage: 'starting', fraction: 0, detail: '', videos: [] }
function currentProgress(): Progress {
  return latestProgress
}
backend.onProgress((p) => {
  latestProgress = p
})

runButton.addEventListener('click', () => {
  const options = readOptions()
  if (typeof options === 'string') {
    setupError.textContent = options
    return
  }
  void startRun(options)
})

$('cancel').addEventListener('click', () => void backend.cancel())

// ---- 3. preview -----------------------------------------------------------------------------

function fmt(t: number): string {
  return t.toFixed(2)
}

/**
 * Shows or hides the skeleton and its play row. They belong to the last good result, so they are hidden
 * while a run goes and after a failure or Cancel, and shown again by the next good one. Hiding also hides
 * the runs table; only showMetrics shows it again, once this run's own numbers are in it.
 */
function showTakeResult(visible: boolean): void {
  if (!visible) {
    viewer?.pause()
    playButton.textContent = 'Play'
    runsBox.hidden = true
  }
  viewerBox.hidden = !visible
  transport.hidden = !visible
}

/** A good run: its skeleton, then its quality numbers, which show even when the skeleton cannot. */
async function showResult(bvhPath?: string, metricsPath?: string, note?: string): Promise<void> {
  preview.hidden = false
  rerunButton.disabled = false
  // a note (a Cancel after the skeleton was saved) is not a failure: plain text, not red
  resultError.classList.toggle('note', Boolean(note))
  resultError.textContent = note ?? ''
  await showSkeleton(bvhPath, (problem) => {
    resultError.classList.remove('note')
    resultError.textContent = note ? `${problem}\n${note}` : problem
  })
  await showMetrics(metricsPath)
}

async function showSkeleton(bvhPath: string | undefined, problem: (text: string) => void): Promise<void> {
  if (!bvhPath) {
    showTakeResult(false)
    problem('The run finished but printed no BVH path (was --no-bvh used?).')
    return
  }
  if (!viewer) {
    try {
      viewer = new BvhViewer(viewerBox)
    } catch (e) {
      // no WebGL here (an old or missing graphics driver, a remote desktop, a virtual machine): the run
      // itself is fine, so say where its skeleton is; the next good run tries again
      showTakeResult(false)
      problem(
        `The skeleton cannot be shown on this computer because 3D drawing (WebGL) could not start: ${errorText(e)}\n` +
          `The run itself finished: the skeleton is saved as ${bvhPath}.`,
      )
      return
    }
    const v = viewer
    if (!inElectron) (window as unknown as { viewer?: BvhViewer }).viewer = v   // for poking at it in the browser preview
    v.onTime = (t) => {
      timeSlider.value = String(Math.round((t / v.duration) * 1000))
      clockLabel.textContent = `${fmt(t)} / ${fmt(v.duration)} s`
    }
  }
  try {
    showTakeResult(true)
    viewer.load(await backend.readText(bvhPath))
  } catch (e) {
    showTakeResult(false)
    problem(`Could not load ${bvhPath}: ${errorText(e)}`)
    return
  }
  clockLabel.textContent = `0.00 / ${fmt(viewer.duration)} s`
  timeSlider.value = '0'
  playButton.textContent = 'Pause'
  viewer.play()
}

async function showMetrics(metricsPath?: string): Promise<void> {
  metricsBox.replaceChildren()
  // no numbers for this run: the table must not show the earlier runs with an older one marked current
  runsBox.hidden = true
  if (!metricsPath) return
  let m: Record<string, unknown>
  try {
    m = JSON.parse(await backend.readText(metricsPath))
  } catch (e) {
    const p = document.createElement('p')
    p.className = 'note'
    p.textContent = `The quality numbers could not be read from ${metricsPath}: ${errorText(e)}`
    metricsBox.append(p)
    return
  }
  for (const section of metricSections(m)) {
    const h = document.createElement('h3')
    h.textContent = section.title
    const dl = document.createElement('dl')
    dl.className = 'metrics'
    for (const row of section.rows) {
      const div = document.createElement('div')
      const dt = document.createElement('dt')
      dt.textContent = row.label
      const dd = document.createElement('dd')
      dd.textContent = row.value
      dd.className = row.grade
      div.append(dt, dd)
      dl.append(div)
    }
    const wrap = document.createElement('div')
    wrap.append(h, dl)
    metricsBox.append(wrap)
  }
  if (lastOptions) {
    // a new take (another output folder) starts the comparison afresh
    if (runs.length && runs[0].outDir !== lastOptions.outDir) runs = []
    runs.push({ summary: summarise(m), outDir: lastOptions.outDir })
  }
  renderRuns()
}

function renderRuns(): void {
  runsBox.hidden = runs.length < 2
  runsTable.replaceChildren()
  if (runs.length < 2) return
  const columns: [string, (s: RunSummary) => string][] = [
    ['Run', () => ''],
    ['Smoother', (s) => s.smoother],
    ['Detector', (s) => s.detector],
    ['Jitter raw → smoothed (mm/frame²)', (s) => `${s.jitterRawMm?.toFixed(1) ?? '–'} → ${s.jitterFinalMm?.toFixed(1) ?? '–'}`],
    ['Bone spread (mm)', (s) => s.boneSpreadMm?.toFixed(1) ?? '–'],
    ['Calibration worst (px)', (s) => s.calibrationWorstPx?.toFixed(2) ?? '–'],
    ['Missing (%)', (s) => s.missingPercent?.toFixed(1) ?? '–'],
    ['Time (s)', (s) => s.totalS?.toFixed(0) ?? '–'],
  ]
  const head = document.createElement('tr')
  for (const [title] of columns) {
    const th = document.createElement('th')
    th.textContent = title
    head.append(th)
  }
  runsTable.append(head)
  runs.forEach((r, i) => {
    const tr = document.createElement('tr')
    if (i === runs.length - 1) tr.className = 'current'
    columns.forEach(([, cell], c) => {
      const td = document.createElement('td')
      td.textContent = c === 0 ? String(i + 1) : cell(r.summary)
      tr.append(td)
    })
    runsTable.append(tr)
  })
}

rerunButton.addEventListener('click', () => {
  if (!lastOptions) return
  const other: Smoother = lastOptions.smoother === 'savgol' ? 'butterworth' : 'savgol'
  // resume reuses the joints, clap times, calibration and 3D points; only smoothing and the rig rerun
  const options: RunOptions = { ...lastOptions, smoother: other, resume: true, recalibrate: false }
  $<HTMLSelectElement>('smoother').value = other
  $<HTMLInputElement>('resume').checked = true
  $<HTMLInputElement>('recalibrate').checked = false
  updateHeightNote()
  viewer?.pause()
  void startRun(options)
})

playButton.addEventListener('click', () => {
  if (!viewer) return
  if (viewer.isPlaying) {
    viewer.pause()
    playButton.textContent = 'Play'
  } else {
    viewer.play()
    playButton.textContent = 'Pause'
  }
})

timeSlider.addEventListener('input', () => {
  if (!viewer) return
  viewer.pause()
  playButton.textContent = 'Play'
  const t = (Number(timeSlider.value) / 1000) * viewer.duration
  viewer.setTime(t)
  clockLabel.textContent = `${fmt(t)} / ${fmt(viewer.duration)} s`
})

$('open-folder').addEventListener('click', () => {
  if (lastOptions) void backend.openFolder(lastOptions.outDir)
})

$('again').addEventListener('click', () => {
  viewer?.pause()
  preview.hidden = true
  progressPanel.hidden = true
  setup.hidden = false
  if (videoDir) renderVideos()
})
