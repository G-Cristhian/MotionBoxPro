/** The page: pick videos, check them, run, watch the bar, then play the result and read the numbers. */
import { comparisonRows, comparisonSummary } from '../shared/comparison'
import { metricSections, summarise, type RunSummary } from '../shared/metrics'
import type { Backend, CheckResult, ComparisonReport, Progress, RunOptions, Smoother, VideoFile } from '../shared/types'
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
const metricsBox = $('metrics')
const runsBox = $('runs-box')
const runsTable = $<HTMLTableElement>('runs')
const rerunButton = $<HTMLButtonElement>('rerun-smoother')
const compareButton = $<HTMLButtonElement>('compare')
const compareBox = $('compare-box')
const compareStatus = $('compare-status')
const compareTable = $<HTMLTableElement>('compare-table')
const comparePhones = $<HTMLDetailsElement>('compare-phones')
const comparePerPhone = $<HTMLTableElement>('compare-per-phone')
const compareNotes = $<HTMLUListElement>('compare-notes')
const againButton = $<HTMLButtonElement>('again')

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
    renderCheck({ ok: false, videos: [], across: [], output: '', error: e instanceof Error ? e.message : String(e) })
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
  stageLabel.className = `pill ${p.stage === 'done' || p.stage === 'failed' ? p.stage : ''}`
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

async function startRun(options: RunOptions): Promise<void> {
  setupError.textContent = ''
  setup.hidden = true
  preview.hidden = true
  progressPanel.hidden = false
  log.textContent = ''
  showProgress({ stage: 'starting', fraction: 0, detail: 'Starting the pipeline', videos: [] })
  $<HTMLButtonElement>('cancel').disabled = false
  lastOptions = options
  clearComparison()
  compareButton.disabled = true

  const offLog = backend.onLog(appendLog)
  const offProgress = backend.onProgress(showProgress)
  let result
  try {
    result = await backend.run(options)
  } catch (e) {
    result = { ok: false, exitCode: null, error: e instanceof Error ? e.message : String(e) }
  } finally {
    offLog()
    offProgress()
  }
  $<HTMLButtonElement>('cancel').disabled = true

  if (!result.ok) {
    showProgress({ ...currentProgress(), stage: 'failed', detail: result.error ?? 'Failed' })
    preview.hidden = false
    resultError.textContent = result.error ?? 'The pipeline failed. The log above has the details.'
    $<HTMLDetailsElement>('log-box').open = true
    metricsBox.replaceChildren()
    rerunButton.disabled = true
    compareButton.disabled = true
    return
  }
  showProgress({ ...currentProgress(), stage: 'done', fraction: 1, detail: 'Finished' })
  await showResult(result.bvhPath, result.metricsPath)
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

async function showResult(bvhPath?: string, metricsPath?: string): Promise<void> {
  preview.hidden = false
  resultError.textContent = ''
  rerunButton.disabled = false
  compareButton.disabled = false
  if (!viewer) {
    viewer = new BvhViewer($('viewer'))
    if (!inElectron) (window as unknown as { viewer?: BvhViewer }).viewer = viewer   // for poking at it in the browser preview
    viewer.onTime = (t) => {
      timeSlider.value = String(Math.round((t / viewer!.duration) * 1000))
      clockLabel.textContent = `${fmt(t)} / ${fmt(viewer!.duration)} s`
    }
  }
  if (!bvhPath) {
    resultError.textContent = 'The run finished but printed no BVH path (was --no-bvh used?).'
    return
  }
  try {
    viewer.load(await backend.readText(bvhPath))
  } catch (e) {
    resultError.textContent = `Could not load ${bvhPath}: ${e instanceof Error ? e.message : String(e)}`
    return
  }
  clockLabel.textContent = `0.00 / ${fmt(viewer.duration)} s`
  timeSlider.value = '0'
  playButton.textContent = 'Pause'
  viewer.play()
  await showMetrics(metricsPath)
}

async function showMetrics(metricsPath?: string): Promise<void> {
  metricsBox.replaceChildren()
  if (!metricsPath) return
  let m: Record<string, unknown>
  try {
    m = JSON.parse(await backend.readText(metricsPath))
  } catch {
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

// ---- 3b. triangulation methods (D-004) ---------------------------------------------------------

function clearComparison(): void {
  compareBox.hidden = true
  compareStatus.textContent = ''
  compareStatus.className = 'compare-status'
  compareTable.hidden = true
  compareTable.replaceChildren()
  comparePhones.hidden = true
  comparePerPhone.replaceChildren()
  compareNotes.replaceChildren()
}

function cell(tag: 'td' | 'th', text: string, className = ''): HTMLTableCellElement {
  const c = document.createElement(tag)
  c.textContent = text
  if (className) c.className = className
  return c
}

function headRow(titles: string[]): HTMLTableRowElement {
  const tr = document.createElement('tr')
  for (const t of titles) {
    const th = cell('th', t)
    th.scope = 'col'
    tr.append(th)
  }
  return tr
}

function renderComparison(report: ComparisonReport): void {
  compareStatus.className = 'compare-status'
  compareStatus.textContent = comparisonSummary(report)
  compareTable.replaceChildren()
  const caption = document.createElement('caption')
  caption.className = 'muted small'
  caption.textContent = `Today’s method against C, ${report.cameras.length} phones, ${report.frames} frames`
  compareTable.append(caption, headRow(['Score', 'Today', 'C', 'C − today', 'Range across the take (95%)', 'Result']))
  for (const row of comparisonRows(report)) {
    const tr = document.createElement('tr')
    const label = cell('td', `${row.label} (${row.unit})`)
    const hint = document.createElement('span')
    hint.className = 'hint'
    hint.textContent = row.hint
    label.append(hint)
    tr.append(label, cell('td', row.today), cell('td', row.c), cell('td', row.difference), cell('td', row.range || '–'), cell('td', row.verdict, row.tone))
    compareTable.append(tr)
  }
  compareTable.hidden = false

  comparePerPhone.replaceChildren()
  if (report.heldOut.available && report.heldOut.perCamera.length) {
    comparePerPhone.append(headRow(['Phone hidden', 'Today (px)', 'C (px)', 'Joints compared']))
    for (const p of report.heldOut.perCamera) {
      const tr = document.createElement('tr')
      tr.append(cell('td', p.camera), cell('td', p.A?.toFixed(2) ?? '–'), cell('td', p.C?.toFixed(2) ?? '–'), cell('td', String(p.points)))
      comparePerPhone.append(tr)
    }
    comparePhones.hidden = false
  } else {
    comparePhones.hidden = true
  }

  compareNotes.replaceChildren()
  for (const note of report.notes) {
    const li = document.createElement('li')
    li.textContent = note
    compareNotes.append(li)
  }
}

function showCompareError(message: string): void {
  compareTable.hidden = true
  comparePhones.hidden = true
  compareNotes.replaceChildren()
  compareStatus.className = 'compare-status error'
  compareStatus.textContent = `The comparison could not run: ${message}`
}

let comparingNow = false

compareButton.addEventListener('click', async () => {
  if (comparingNow) {
    // the same button cancels; it stays enabled so the keyboard focus stays on it
    if (compareButton.textContent === 'Cancelling…') return
    compareButton.textContent = 'Cancelling…'
    void backend.cancelComparison()
    return
  }
  if (!lastOptions) return
  const { outDir: dir, smoother } = lastOptions
  comparingNow = true
  clearComparison()
  compareBox.hidden = false
  compareStatus.textContent = 'Comparing… (about 20 seconds per minute of video; the log above shows each step)'
  rerunButton.disabled = true
  againButton.disabled = true
  compareButton.textContent = 'Cancel comparison'
  const offLog = backend.onLog(appendLog)
  try {
    const result = await backend.compareTriangulation(dir, smoother)
    if (result.ok && result.report) renderComparison(result.report)
    else if (result.error === 'Cancelled') {
      compareStatus.className = 'compare-status'
      compareStatus.textContent = 'Comparison cancelled. Nothing was changed; press the button to run it again.'
    } else showCompareError(result.error ?? 'no reason given; the log above has the details')
  } catch (e) {
    showCompareError(e instanceof Error ? e.message : String(e))
  } finally {
    offLog()
    comparingNow = false
    compareButton.textContent = 'Compare triangulation methods'
    compareButton.disabled = false
    rerunButton.disabled = false
    againButton.disabled = false
  }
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

againButton.addEventListener('click', () => {
  viewer?.pause()
  preview.hidden = true
  progressPanel.hidden = true
  setup.hidden = false
  if (videoDir) renderVideos()
})
