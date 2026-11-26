/** The page: pick videos, check them, run, watch the bar, then play the result and read the numbers. */
import { comparisonRows, comparisonSummary } from '../shared/comparison'
import { parseClapTimes } from '../shared/clapTimes'
import { metricSections, summarise, type RunSummary } from '../shared/metrics'
import { errorText } from '../shared/errors'
import { videosAfterStop } from '../shared/progress'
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
const checkError = $('check-error') // under the Check button: why a Check did not run or its result was dropped
const folderError = $('folder-error')
const orderNote = $('order-note') // under the list: files placed last in a hand-ordered list, while they are listed there and the order is not touched
const clapNote = $('clap-note')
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
const compareButton = $<HTMLButtonElement>('compare')
const compareBox = $('compare-box')
const compareStatus = $('compare-status')
const compareTable = $<HTMLTableElement>('compare-table')
const comparePhones = $<HTMLDetailsElement>('compare-phones')
const comparePerPhone = $<HTMLTableElement>('compare-per-phone')
const compareNotes = $<HTMLUListElement>('compare-notes')
const againButton = $<HTMLButtonElement>('again')
const RERUN_LABEL = rerunButton.textContent ?? ''
const READ_FAILED = "Could not read the take's folder (see the message at the top)."
const THRESHOLD_RANGE = 'The clap threshold must be above 0 and at most 10.'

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
let placedLast: string[] = [] // paths refreshTake put last in a hand-ordered list: the order note names them
let chosenKey = '[]' // the chosen videos in camera order (path, size, last change), as the clap times and the check result were made for
let chooseSeq = 0 // the latest folder choice; an older one that finishes late is dropped
let checkSeq = 0 // the latest check; a check whose selection has changed since is dropped
let checking = false
let choosing = false // a chosen folder is still being read: Run and Check wait for it
let verifying = false // Run or Check is reading the take's folder again before it starts
let verifyToken = 0 // the latest such read; a newer folder choice ends an older read's wait
let endVerifyWait: (() => void) | null = null // puts the waiting button's label back
let droppedPress: HTMLButtonElement | null = null // a folder was chosen while Run or Check read the folder: that press is dropped, and said so beside its button
let verifyingButton: HTMLButtonElement | null = null
let runSeq = 0 // bumped by every run and by "Run another take": a Rerun whose folder read ends after either is dropped
let runActive = false // a run is going: another start is refused before it touches the live run's Cancel or numbers
let lastRunDir = '' // the folder of the last run, and the exact files it used: Rerun checks they are unchanged
let lastRunFiles = new Map<string, { bytes: number; modifiedMs: number }>()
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
      clearOrderNote() // the user is setting the order now
      renderVideos()
    })
    const down = document.createElement('button')
    down.className = 'btn'
    down.textContent = '↓'
    down.title = 'Later camera'
    down.disabled = i === picked.length - 1
    down.addEventListener('click', () => {
      ;[picked[i + 1], picked[i]] = [picked[i], picked[i + 1]]
      clearOrderNote() // the user is setting the order now
      renderVideos()
    })
    li.append(check, order, name, size, up, down)
    videoList.append(li)
  })
  const chosen = picked.filter((p) => p.use).length
  updateButtons()
  updateClapExample(chosen)
  setupError.textContent = picked.length && chosen < 2 ? 'Pick at least two videos.' : ''
  checkError.textContent = '' // the list changed: a reason given for an earlier Check no longer applies
  selectionChanged()
}

function clearOrderNote(): void {
  placedLast = []
  orderNote.textContent = ''
}

// the faded example in the clap box has one time per ticked video (three before any are ticked), so it
// shows the format and the count; the note under the box keeps the format on screen while typing
const EXAMPLE_TIMES = ['1.25', '0.80', '1.10', '0.95', '1.40', '1.05', '0.70', '1.30']
function updateClapExample(chosen: number): void {
  const n = chosen >= 1 ? chosen : 3
  const times = Array.from({ length: n }, (_, i) => EXAMPLE_TIMES[i % EXAMPLE_TIMES.length])
  $<HTMLInputElement>('clap-times').placeholder = `blank = from the audio, or e.g. ${times.join(' ')}`
}

/** Where a button's own messages go: under Check for Check, beside Run for Run. */
function messageFor(button: HTMLButtonElement): HTMLElement {
  return button === checkButton ? checkError : setupError
}

function updateButtons(): void {
  const chosen = picked.filter((p) => p.use).length
  // while a folder is being read the list on screen may be about to change, so nothing starts from it
  const reading = choosing || verifying
  runButton.disabled = chosen < 2 || reading
  checkButton.disabled = chosen < 1 || checking || reading
}

/**
 * Applies a fresh listing of the take's own folder (videoDir) to the list: files still there keep their
 * tick and place, files gone from the folder leave it, new ones go in name order (or last, if the list
 * was ordered by hand), and the output folder stays. Returns the note naming every file that came, went
 * or was replaced, and whether anything did (a file put last can change the list with no note here).
 * A file put last in a hand-ordered list is named in its own note under the list instead (orderNote),
 * which no other message replaces. That note is rebuilt on every refresh from the files still listed
 * and last (placedLast), and goes when the list is back in name order, an arrow is pressed or another
 * folder is chosen. With no videos left the list empties: listing them still would let Run start on
 * files that are gone. The caller re-renders, which clears typed clap times if the chosen videos changed.
 */
function refreshTake(videos: VideoFile[]): { note: string; changed: boolean } {
  if (!videos.length) {
    const changed = picked.length > 0
    picked = []
    clearOrderNote()
    return { note: `No .mov or .mp4 files left in ${videoDir}: they were moved or deleted.`, changed }
  }
  const byPath = new Map(videos.map((v) => [v.path, v]))
  const removed = picked.filter((p) => !byPath.has(p.path))
  const replaced = picked.filter((p) => {
    const now = byPath.get(p.path)
    return now !== undefined && (now.bytes !== p.bytes || now.modifiedMs !== p.modifiedMs)
  })
  const kept = picked.filter((p) => byPath.has(p.path)).map((p) => ({ ...byPath.get(p.path)!, use: p.use }))
  const added = videos.filter((v) => !picked.some((p) => p.path === v.path)).map((v) => ({ ...v, use: true }))
  const nameOrder = (a: VideoFile, b: VideoFile) => a.name.localeCompare(b.name, undefined, { numeric: true })
  const reordered = kept.some((p, i) => i > 0 && nameOrder(kept[i - 1], p) > 0)
  if (!reordered) {
    // name order is camera order (filming.md section 8): a file copied in late takes its place
    picked = [...kept, ...added].sort(nameOrder)
  } else {
    // the user set the order by hand, so a new file cannot be placed for them: it goes last, said loudly
    picked = [...kept, ...added]
  }
  // the order note names only files still listed and still out of place: none once name order is back
  placedLast = reordered ? [...placedLast.filter((p) => byPath.has(p)), ...added.map((v) => v.path)] : []
  const lastNames = placedLast.map((p) => byPath.get(p)!.name)
  orderNote.textContent = lastNames.length ? `Added ${lastNames.join(', ')} at the end of the list: check the camera order.` : ''
  const changes: string[] = []
  if (removed.length) changes.push(`Removed ${removed.map((v) => v.name).join(', ')} (no longer in the folder).`)
  if (replaced.length) changes.push(`Replaced ${replaced.map((v) => v.name).join(', ')} (changed since the folder was read).`)
  if (added.length && !reordered) changes.push(`Added ${added.map((v) => v.name).join(', ')} in name order.`)
  return { note: changes.join(' '), changed: removed.length + replaced.length + added.length > 0 }
}

/**
 * Before Run or Check: reads the take's folder again, since a video can be replaced, trimmed or removed
 * after the folder was chosen (fixed after a failed run, say). If the chosen videos changed, the list
 * refreshes as choosing the folder again would (typed clap times clear with their note, the check
 * result hides) and the answer is false: nothing starts, so no time typed for the old file reaches the
 * new one. A change to unticked files only is noted and does not stop it. The list, the threshold and
 * (for Run, which uses them) the clap times are taken as they were when the button was pressed: if any
 * of them is edited while the folder is read (two ticks that cancel out included), nothing starts either.
 * A press dropped because a folder was chosen during the read is reported by that choice (droppedPress).
 */
async function takeStillMatches(button: HTMLButtonElement, usesClapTimes: boolean): Promise<boolean> {
  if (!videoDir) return true
  const dir = videoDir
  const seq = chooseSeq
  const key = chosenKey
  const clapText = $<HTMLInputElement>('clap-times').value
  const thresholdText = $<HTMLInputElement>('clap-threshold').value
  const token = ++verifyToken
  const label = button.textContent
  verifying = true
  verifyingButton = button
  button.textContent = 'Reading the folder…'
  endVerifyWait = () => {
    button.textContent = label
  }
  updateButtons()
  let videos: VideoFile[]
  try {
    videos = await backend.listVideos(dir)
  } catch (e) {
    // a failure after another folder was chosen is about a folder no longer on screen
    if (seq === chooseSeq && dir === videoDir) {
      folderError.textContent = `Could not read ${dir}: ${e instanceof Error ? e.message : String(e)}`
      messageFor(button).textContent = READ_FAILED
    }
    return false
  } finally {
    // only the latest read ends the wait; a newer folder choice has already ended it (and put the
    // label back), and a newer read on the same button must keep its "Reading" label
    if (token === verifyToken) {
      verifying = false
      endVerifyWait?.()
      endVerifyWait = null
    }
    updateButtons()
  }
  // another folder was chosen meanwhile: that choice redraws the list
  if (seq !== chooseSeq || dir !== videoDir) return false
  const edited =
    chosenKey !== key ||
    (usesClapTimes && $<HTMLInputElement>('clap-times').value !== clapText) ||
    $<HTMLInputElement>('clap-threshold').value !== thresholdText
  const before = chosenKey
  // a read that found changes replaces the note with them (an empty one when the only change is a file
  // put last, which the order note names), so a note about an earlier state does not stay; one that found
  // none leaves the note alone (it may say that another folder had no videos), except an old "Could not
  // read" for this folder, which a good read proves out of date
  const { note, changed } = refreshTake(videos)
  if (changed || folderError.textContent.startsWith(`Could not read ${dir}:`)) folderError.textContent = note
  renderVideos()
  const folderChanged = chosenKey !== before
  if (!folderChanged && !edited) return true
  // with the list now empty the note at the top says why, and Run is off
  // Run's reason goes beside Run, unless "Pick at least two videos." already explains why Run is off;
  // Check's goes under Check, where the user is looking (Check runs with one video ticked too)
  const line = messageFor(button)
  if (picked.length && (button === checkButton || !line.textContent)) {
    line.textContent = folderChanged
      ? 'The videos changed since the folder was read: check the list and the clap times, then press again.'
      : usesClapTimes
        ? 'The list, the clap times or the threshold changed while the folder was read: check them, then press again.'
        : 'The list or the threshold changed while the folder was read: check them, then press again.'
  }
  return false
}

/**
 * Typed clap times and a check result belong to one set of videos in one order: the times go to the
 * videos by position. When the ticks, the order or the folder's files change (a file replaced under
 * the same name counts, by its size and last change), both are cleared, the times with a note, so no
 * time silently moves to another camera.
 */
function selectionChanged(): void {
  const key = JSON.stringify(picked.filter((p) => p.use).map((p) => [p.path, p.bytes, p.modifiedMs]))
  if (key === chosenKey) return
  chosenKey = key
  checkBox.hidden = true
  const box = $<HTMLInputElement>('clap-times')
  if (box.value.trim()) {
    clapNote.textContent = 'Clap times cleared: the videos or their order changed. Type them again, camera 0 first.'
    box.value = ''
  }
  // otherwise a note from an earlier clearing stays (a reorder often takes two presses): it goes
  // when the user types in the box, chooses another folder or starts a run
}

$('choose').addEventListener('click', async () => {
  const dir = await backend.chooseDirectory()
  if (!dir) return
  const seq = ++chooseSeq
  folderError.textContent = ''
  // the pointer to the top message goes with it: whatever shows there next is about this choice
  // with fewer than two ticked, "Pick at least two videos." comes back: it says why Run is off, and a
  // choice that fails or finds no videos does not redraw the list to put it back
  if (setupError.textContent === READ_FAILED) setupError.textContent = picked.length && chosenVideos().length < 2 ? 'Pick at least two videos.' : ''
  if (checkError.textContent === READ_FAILED) checkError.textContent = ''
  choosing = true
  // a Run or Check still reading the old folder gives up: its answer is dropped (seq) and the buttons
  // follow this choice instead of waiting for it; the latest choice says so once it has redrawn the page
  if (verifying) droppedPress = verifyingButton
  verifyToken++
  verifying = false
  endVerifyWait?.()
  endVerifyWait = null
  updateButtons()
  // read the new folder before touching the page, so a folder that cannot be read, or another folder
  // with no videos (the folder above the take, say), leaves the last take as it was
  let videos: VideoFile[]
  let newOutDir: string
  try {
    videos = await backend.listVideos(dir)
    newOutDir = await backend.defaultOutDir(dir)
  } catch (e) {
    if (seq === chooseSeq) {
      folderError.textContent = `Could not read ${dir}: ${e instanceof Error ? e.message : String(e)}`
      reportDroppedPress()
    }
    return
  } finally {
    // only the latest choice ends the wait: an older one finishing first changes nothing on the page
    if (seq === chooseSeq) {
      choosing = false
      updateButtons()
    }
  }
  if (seq !== chooseSeq) return
  if (dir === videoDir) {
    // choosing the same folder again refreshes the list (refreshTake), the note naming what changed
    folderError.textContent = refreshTake(videos).note
  } else if (!videos.length) {
    folderError.textContent = `No .mov or .mp4 files in ${dir}.${picked.length ? ' The take below is unchanged.' : ''}`
    reportDroppedPress()
    return
  } else {
    const firstTake = videoDir === null
    videoDir = dir
    folderLabel.textContent = dir
    clapNote.textContent = ''
    clearOrderNote()
    const box = $<HTMLInputElement>('clap-times')
    if (firstTake && box.value.trim()) {
      // times typed before any folder was chosen: no videos changed, but they cannot be matched to these yet
      box.value = ''
      clapNote.textContent = 'Clap times cleared: type them after choosing the folder, camera 0 first.'
    }
    picked = videos.map((v) => ({ ...v, use: true }))
    outDir = newOutDir
    $<HTMLInputElement>('outdir').value = outDir
  }
  renderVideos()
  reportDroppedPress()
})

/**
 * Says that a Run or Check press was dropped because a folder was chosen while it read the folder.
 * Called by the latest choice once it has drawn its result (redrawing clears the messages beside Run and
 * under Check), so the message is not wiped by the very redraw it explains. It goes beside the button
 * that was pressed. For Run with fewer than two ticked it is not shown: "Pick at least two videos." stays,
 * since it says why Run is off; an empty list has the note at the top.
 */
function reportDroppedPress(): void {
  if (!droppedPress) return
  const button = droppedPress
  droppedPress = null
  if (chosenVideos().length >= (button === checkButton ? 1 : 2)) {
    messageFor(button).textContent = 'A folder was chosen while the folder was read: press again.'
  }
}

$('clap-times').addEventListener('input', () => {
  clapNote.textContent = ''
})
$('clap-threshold').addEventListener('input', () => {
  // a check result was made with the old threshold
  checkBox.hidden = true
  // the range message goes, beside Run and under Check, once the value is in range; while it is still out
  // of range it stays ("check again" stays either way: the dropped result is still not shown)
  if (typeof readClapThreshold() === 'number') for (const line of [checkError, setupError]) if (line.textContent === THRESHOLD_RANGE) line.textContent = ''
})

function updateHeightNote(): void {
  heightNote.hidden = $<HTMLInputElement>('recalibrate').checked
}
$('recalibrate').addEventListener('change', updateHeightNote)
updateHeightNote()

function readClapThreshold(): number | string {
  const t = Number($<HTMLInputElement>('clap-threshold').value)
  return t > 0 && t <= 10 ? t : THRESHOLD_RANGE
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
  const clapTimes = parseClapTimes($<HTMLInputElement>('clap-times').value, videos.length)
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
    checkError.textContent = threshold
    return
  }
  checkError.textContent = ''
  if (!(await takeStillMatches(checkButton, false))) return
  // read once, after the folder read: the number the check runs with and the text compared at its end
  const thresholdText = $<HTMLInputElement>('clap-threshold').value
  const checkedThreshold = readClapThreshold()
  if (typeof checkedThreshold === 'string') {
    checkError.textContent = checkedThreshold
    return
  }
  const seq = ++checkSeq
  const key = chosenKey
  checking = true
  checkButton.disabled = true
  checkButton.textContent = 'Checking…'
  const offLog = backend.onLog(appendLog)
  let result: CheckResult
  try {
    result = await backend.checkVideos(chosenVideos(), checkedThreshold)
  } catch (e) {
    result = { ok: false, videos: [], across: [], output: '', error: errorText(e) }
  } finally {
    offLog()
    checking = false
    checkButton.textContent = 'Check the videos'
    updateButtons()
  }
  // a result for other videos, or another threshold, would vouch for a check nobody ran
  if (seq === checkSeq && key === chosenKey && thresholdText === $<HTMLInputElement>('clap-threshold').value) renderCheck(result)
  // under Check, so "Pick at least two videos." beside Run stays (it is what keeps Run off)
  else if (chosenVideos().length >= 1) checkError.textContent = 'The videos or the clap threshold changed during the check: check again.'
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
  // the main process refuses a second run too, but by then the live run's Cancel and options would be
  // overwritten here, and its numbers filed under the wrong take
  if (runActive) return
  runActive = true
  let offLog = () => {}
  let offProgress = () => {}
  let result
  // everything after runActive is set sits in the try, so nothing can leave it set and refuse every later run
  try {
    runSeq++
    setupError.textContent = ''
    checkError.textContent = ''
    clapNote.textContent = ''
    // a note from the reads before this run ("Replaced cam1.mov …") is about them, not about what comes after
    folderError.textContent = ''
    setup.hidden = true
    preview.hidden = true
    progressPanel.hidden = false
    log.textContent = ''
    // a Rerun dropped while its read was stalled may have left its label: this run's result owns the button
    rerunButton.textContent = RERUN_LABEL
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
    clearComparison()
    compareButton.disabled = true
    offLog = backend.onLog(appendLog)
    offProgress = backend.onProgress(showProgress)
    result = await backend.run(options)
  } catch (e) {
    result = { ok: false, exitCode: null, error: errorText(e) }
  } finally {
    offLog()
    offProgress()
    runActive = false
  }
  $<HTMLButtonElement>('cancel').disabled = true

  if (result.cancelled) {
    // the person's own stop, not a failure: no red, and the log stays as they left it
    const videos = videosAfterStop(currentProgress().videos, 'cancelled')
    showProgress({ ...currentProgress(), videos, stage: 'cancelled', detail: 'Cancelled' })
    preview.hidden = false
    resultError.classList.add('note')
    // workers left running come first: they must be ended before the "run again" below
    resultError.textContent = result.notStarted
      ? 'The run was cancelled before the pipeline started: nothing ran.'
      : (result.stopWarning ? `${result.stopWarning}\n\n` : '') +
        'The run was cancelled. The stages it had finished are kept in the output folder: tick Resume and run again to continue from them.'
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
    compareButton.disabled = true
    return
  }
  showProgress({ ...currentProgress(), stage: 'done', fraction: 1, detail: 'Finished' })
  // a Cancel that came after the skeleton was saved keeps the result, but may still have left the workers
  const note = [result.stopWarning, result.note].filter(Boolean).join(' ') || undefined
  await showResult(result.bvhPath, result.metricsPath, note)
}

let latestProgress: Progress = { stage: 'starting', fraction: 0, detail: '', videos: [] }
function currentProgress(): Progress {
  return latestProgress
}
backend.onProgress((p) => {
  latestProgress = p
})

runButton.addEventListener('click', async () => {
  // a video replaced since the folder was read must not get the clap times typed for the old one
  if (!(await takeStillMatches(runButton, true))) return
  const options = readOptions()
  if (typeof options === 'string') {
    setupError.textContent = options
    return
  }
  if (runActive) return // the files of the run going now stay the ones Rerun checks
  lastRunDir = videoDir ?? ''
  lastRunFiles = new Map(picked.filter((p) => p.use).map((p) => [p.path, { bytes: p.bytes, modifiedMs: p.modifiedMs }]))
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
  // the run's out3d.json and calibration.json are there: the comparison can redo its 3D step
  compareButton.disabled = false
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

rerunButton.addEventListener('click', async () => {
  if (!lastOptions) return
  const videos = lastOptions.videos
  // the rerun reuses the clap times and joints of the last run, so its videos must be the same files:
  // one replaced since (re-exported, trimmed) would get times read off the old one
  const seq = runSeq
  const dir = lastRunDir
  const files = lastRunFiles
  rerunButton.disabled = true
  // a comparison started during the read would make the rerun that follows fail beside it
  compareButton.disabled = true
  rerunButton.textContent = 'Reading the folder…'
  let changed: string[]
  try {
    const now = new Map((await backend.listVideos(dir)).map((v) => [v.path, v]))
    changed = videos.filter((path) => {
      const was = files.get(path)
      const v = now.get(path)
      return !was || !v || v.bytes !== was.bytes || v.modifiedMs !== was.modifiedMs
    })
  } catch (e) {
    if (seq === runSeq) resultError.textContent = `Could not read ${dir}: ${e instanceof Error ? e.message : String(e)}`
    return
  } finally {
    // after "Run another take" or a new run the button belongs to that run's result (label and state)
    if (seq === runSeq) {
      rerunButton.textContent = RERUN_LABEL
      rerunButton.disabled = false
      compareButton.disabled = false
    }
  }
  // "Run another take" was pressed while the folder was read: the user left this result, so the Rerun is
  // dropped, as is one that would start beside (or after) a newer run and file its numbers under this take
  if (seq !== runSeq) return
  if (changed.length) {
    const names = changed.map((p) => p.split(/[\\/]/).pop()).join(', ')
    resultError.textContent = `${names} changed since this run, so its clap times and joints no longer fit: go back with "Run another take" and run the take again.`
    return
  }
  resultError.textContent = ''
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
      // a comparison Windows could not stop for sure comes first: the person should check Task Manager
      compareStatus.textContent =
        (result.stopWarning ? `${result.stopWarning}\n\n` : '') +
        'Comparison cancelled. Nothing was changed; press the button to run it again.'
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
  runSeq++ // a Rerun still reading its folder is dropped
  viewer?.pause()
  preview.hidden = true
  progressPanel.hidden = true
  setup.hidden = false
  if (videoDir) renderVideos()
})
