// The progress tracker against the lines a real run prints (node --test, after tsc -p tsconfig.main.json).
const test = require('node:test')
const assert = require('node:assert/strict')
const { ProgressTracker } = require('../dist/main/shared/progress.js')

const VIDEOS = ['C:\\takes\\t1\\cam0.mp4', 'C:\\takes\\t1\\cam1.mp4']

function run(lines, stderrFrom = Infinity) {
  const t = new ProgressTracker(VIDEOS)
  const seen = []
  lines.forEach((l, i) => {
    const p = t.feed(l, i >= stderrFrom)
    if (p) seen.push(p)
  })
  return { t, seen, last: seen[seen.length - 1] }
}

test('a full run climbs to 1 and reports done with the file paths', () => {
  const { t, seen, last } = run([
    'Cameras: cam0 webcam, cam1 webcam',
    'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
    'progress: detect C:\\takes\\t1\\cam0.mp4 30/120',
    'progress: detect C:\\takes\\t1\\cam0.mp4 60/120',
    'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
    'progress: detect C:\\takes\\t1\\cam1.mp4 120/120',
    'Clap at cam0 1.000 s, cam1 0.850 s',
    'Calibration started from cam0 and cam1',
    'Calibration from the performer: cam0 1.44 px, cam1 1.33 px',
    'Scale: 6.8342 m per unit, floor found, Y up',
    'Saved calibration to C:\\out\\calibration.json',
    'Saved 360 frames of 3D joints to C:\\out\\out3d.json',
    'Saved skeleton animation to C:\\out\\out3d.bvh',
    'Saved metrics to C:\\out\\out3d.metrics.json',
  ])
  const fractions = seen.map((p) => p.fraction)
  for (let i = 1; i < fractions.length; i++) assert.ok(fractions[i] >= fractions[i - 1], `monotonic at ${i}`)
  assert.equal(seen[1].stage, "detecting")
  assert.match(seen[1].detail, /cam0\.mp4, frame 30 of 120/)
  assert.ok(Math.abs(seen[1].fraction - 0.75 * 0.125) < 1e-9)       // a quarter of one of two cameras
  assert.equal(last.stage, 'done')
  assert.equal(last.fraction, 1)
  const r = t.result(0)
  assert.equal(r.ok, true)
  assert.equal(r.bvhPath, 'C:\\out\\out3d.bvh')
  assert.equal(r.jsonPath, 'C:\\out\\out3d.json')
  assert.equal(r.metricsPath, 'C:\\out\\out3d.metrics.json')
})

test('videos detected at once finish in any order and the bar never goes backwards', () => {
  const { seen, last } = run([
    'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
    'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
    'Detecting 2 videos at once, 2 processes',
    'progress: detect C:\\takes\\t1\\cam1.mp4 30/120',
    'progress: detect C:\\takes\\t1\\cam0.mp4 30/120',
    'progress: detect C:\\takes\\t1\\cam1.mp4 120/120',
    'Detected joints in C:\\takes\\t1\\cam1.mp4 (41 s)',
    'progress: detect C:\\takes\\t1\\cam0.mp4 90/120',
    'Detected joints in C:\\takes\\t1\\cam0.mp4 (52 s)',
  ])
  const fractions = seen.map((p) => p.fraction)
  for (let i = 1; i < fractions.length; i++) assert.ok(fractions[i] >= fractions[i - 1], `monotonic at ${i}`)
  assert.equal(last.stage, 'detecting')
  assert.equal(last.fraction, 0.75)                                  // both cameras done, nothing after yet
  assert.match(last.detail, /Detected joints in cam0\.mp4/)
})

test('a failed video on stderr names the file', () => {
  const { t } = run(
    [
      'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
      'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
      'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
      'Detection failed for C:\\takes\\t1\\cam1.mp4: ValueError: No frames could be read from video',
      'Detection failed for cam1.mp4: ValueError: No frames could be read from video: C:\\takes\\t1\\cam1.mp4',
      'Detection failed for 1 of 2 video(s): cam1.mp4. The other 1 video(s)\' joints are saved next to the output: fix or leave out the failed ones and rerun with --resume.',
    ],
    4,
  )
  const r = t.result(1)
  assert.equal(r.ok, false)
  // the whole SystemExit text: which file failed and why, then the summary with its advice (#104)
  const lines = r.error.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^Detection failed for cam1\.mp4: ValueError/)
  assert.match(lines[1], /^Detection failed for 1 of 2 video\(s\): cam1\.mp4/)
})

test('resume lines count a camera as finished', () => {
  const { last } = run([
    'Using saved joints for C:\\takes\\t1\\cam0.mp4 (out3d.keypoints.cam0.npz)',
    'Using saved joints for C:\\takes\\t1\\cam1.mp4 (out3d.keypoints.cam1.npz)',
  ])
  assert.equal(last.fraction, 0.75)
  assert.match(last.detail, /Reusing saved joints/)
})

test('a SystemExit message on stderr becomes the error', () => {
  const { t, last } = run(
    [
      'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
      'Clap at cam0 1.000 s, cam1 0.850 s',
      'Calibration from the performer failed (only 40 distinct joints seen by cam0 and cam1 together, need 200). Film the calibration walk again: longer, covering the whole space, with every camera seeing the performer (docs/procedures/filming.md, section 11).',
    ],
    2,
  )
  assert.equal(last.stage, 'calibrating')
  assert.match(last.detail, /^Calibration from the performer failed/)
  const r = t.result(1)
  assert.equal(r.ok, false)
  // the calibration message is one line now, the reason and the advice together; all of it is kept (#104)
  assert.equal(
    r.error,
    'Calibration from the performer failed (only 40 distinct joints seen by cam0 and cam1 together, need 200). Film the calibration walk again: longer, covering the whole space, with every camera seeing the performer (docs/procedures/filming.md, section 11).',
  )
})

test('a two-line clap failure keeps the camera and the reason, not only the --sync advice (#104)', () => {
  const { t } = run(
    [
      'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
      'Detected joints in C:\\takes\\t1\\cam1.mp4 (40 s)',
      'C:\\takes\\t1\\cam1.mp4: no clear clap in the first 10 s. The sharpest sound is at 1.62 s: 2.9x the background (need 4.0).',
      '--sync takes one clap time per video in seconds, e.g. --sync 1.25 0.80 1.10; a video player shows the time. --clap-threshold 0.5 accepts weaker claps.',
    ],
    2,
  )
  const lines = t.result(1).error.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /cam1\.mp4: no clear clap/)
  assert.match(lines[1], /^--sync takes one clap time/)
})

test('a traceback gives its exception line; a stdout line or a new traceback starts a new message', () => {
  const { t } = run(
    [
      'Clap at cam0 1.000 s, cam1 0.850 s',
      '/venv/lib/python3.12/site-packages/cv2/x.py:12: UserWarning: something deprecated',
      '  warnings.warn(',
      'Traceback (most recent call last):',
      '  File "/backend/mocap_pipeline/run_pipeline.py", line 700, in run',
      '    scale = estimate_scale(points)',
      '            ^^^^^^^^^^^^^^^^^^^^^^',
      'ValueError: no frame shows both ears and both ankles',
    ],
    1,
  )
  assert.equal(t.result(1).error, 'ValueError: no frame shows both ears and both ankles')

  // an earlier stderr message is replaced once stdout has printed in between
  const second = run(['Clap at cam0 1.000 s, cam1 0.850 s'], 99)
  second.t.feed('old message', true)
  second.t.feed('Saved calibration to C:\\out\\calibration.json', false)
  second.t.feed('new message', true)
  assert.equal(second.t.result(1).error, 'new message')
})

test('a run stopped by a signal says which, keeps what Python printed, and points at memory only for SIGKILL (#124)', () => {
  const { t } = run(['Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)', 'Fatal Python error: Segmentation fault'], 1)
  assert.equal(t.result(null, false, 'SIGSEGV').error, 'The pipeline was stopped by signal SIGSEGV.\nFatal Python error: Segmentation fault')
  const killed = t.result(null, false, 'SIGKILL').error.split('\n')
  assert.equal(killed[0], 'The pipeline was stopped by signal SIGKILL.')
  assert.match(killed[killed.length - 1], /usually means the computer ran out of memory/)
  // cancel still wins, and an exit code without a signal keeps the message
  assert.equal(t.result(null, true, 'SIGTERM').error, 'Cancelled')
  assert.equal(t.result(1).error, 'Fatal Python error: Segmentation fault')
})

test('a detection worker killed for memory gets the memory advice under the pipeline\'s own text', () => {
  const abrupt = 'BrokenProcessPool: A process in the process pool was terminated abruptly while the future was running or pending.'
  const { t } = run(
    [
      'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
      'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
      `Detection failed for cam0.mp4: ${abrupt}`,
      `Detection failed for cam1.mp4: ${abrupt}`,
      'Detection failed for 2 of 2 video(s): cam0.mp4, cam1.mp4. Every video failed the same way, so the cause is the setup (the pose model file or its Python packages), not the videos.',
    ],
    2,
  )
  const lines = t.result(1).error.split('\n')
  assert.equal(lines.length, 4)
  assert.match(lines[0], /^Detection failed for cam0\.mp4: BrokenProcessPool/)
  assert.match(lines[3], /usually means the computer ran out of memory/)
})

test('library chatter on stderr is not taken for the message', () => {
  const { t } = run(
    [
      'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
      'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.',
      'W0000 00:00:1730000000.000000  1234 landmark_projection_calculator.cc:186] Using NORM_RECT without IMAGE_DIMENSIONS',
      '100%|##########| 10/10 [00:01<00:00,  9.80it/s]',
      'WARNING:root:something a library logged',
      'C:\\takes\\t1\\cam1.mp4: no clear clap in the first 10 s.',
      '--sync takes one clap time per video in seconds.',
    ],
    1,
  )
  assert.equal(t.result(1).error, 'C:\\takes\\t1\\cam1.mp4: no clear clap in the first 10 s.\n--sync takes one clap time per video in seconds.')
  // a run that dies with only chatter on stderr falls back to the exit code
  const quiet = run(['Clap at cam0 1.000 s, cam1 0.850 s', 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.'], 1)
  assert.equal(quiet.t.result(3221225477).error, 'The pipeline exited with code 3221225477')
})

test('a cleanup error printed at shutdown does not replace the real message', () => {
  const { t } = run(
    [
      'Clap at cam0 1.000 s, cam1 0.850 s',
      'Traceback (most recent call last):',
      '  File "/backend/x.py", line 1, in run',
      'ValueError: no frame shows both ears and both ankles',
      'Exception ignored in: <function Foo.__del__ at 0x7f>',
      'Traceback (most recent call last):',
      '  File "/lib/foo.py", line 9, in __del__',
      "AttributeError: 'Foo' object has no attribute 'handle'",
    ],
    1,
  )
  assert.equal(t.result(1).error, 'ValueError: no frame shows both ears and both ankles')
})

test('paths holding " (" or ": " are still matched to their camera (#106)', () => {
  const videos = ['C:\\Takes (Oct)\\cam0 (1).mp4', '/takes/Take (final)/cam1 (1).mp4', '/takes/take 1: warmup.mp4']
  const t = new ProgressTracker(videos)
  t.feed('Detecting joints in C:\\Takes (Oct)\\cam0 (1).mp4 (mediapipe)')
  assert.deepEqual(t.snapshot().videos[0], { name: 'cam0 (1).mp4', state: 'detecting', detail: 'starting' })
  t.feed('Detected joints in C:\\Takes (Oct)\\cam0 (1).mp4 (41 s)')
  // the joints file repeats the file stem, brackets and all
  t.feed('Using saved joints for /takes/Take (final)/cam1 (1).mp4 (out3d.keypoints.cam1 (1).npz)')
  t.feed('Detection failed for /takes/take 1: warmup.mp4: ValueError: No frames could be read from video')
  assert.deepEqual(t.snapshot().videos, [
    { name: 'cam0 (1).mp4', state: 'done', detail: '41 s' },
    { name: 'cam1 (1).mp4', state: 'reused', detail: 'saved joints reused' },
    { name: 'take 1: warmup.mp4', state: 'failed', detail: 'ValueError: No frames could be read from video' },
  ])
})

test('videos beyond "at once" wait their turn instead of all showing detecting', () => {
  const three = ['/t/cam0.mp4', '/t/cam1.mp4', '/t/cam2.mp4']
  const t = new ProgressTracker(three)
  for (const v of three) t.feed(`Detecting joints in ${v} (mediapipe)`)
  // one at a time (no "at once" line is printed then)
  assert.deepEqual(t.snapshot().videos.map((v) => `${v.state} ${v.detail}`), ['detecting starting', 'waiting queued', 'waiting queued'])
  t.feed('Detected joints in /t/cam0.mp4 (12 s)')
  assert.deepEqual(t.snapshot().videos.map((v) => v.state), ['done', 'detecting', 'waiting'])

  const u = new ProgressTracker(three)
  for (const v of three) u.feed(`Detecting joints in ${v} (mediapipe)`)
  u.feed('Detecting 3 videos at once, 2 processes')
  assert.deepEqual(u.snapshot().videos.map((v) => v.state), ['detecting', 'detecting', 'waiting'])
  // a progress line for a queued video starts it, whatever the count says
  u.feed('progress: detect /t/cam2.mp4 30/90')
  assert.equal(u.snapshot().videos[2].state, 'detecting')
})

test('RTMPose with its options starts the video at once, not at frame 30 (#124)', () => {
  const { last } = run(['Detecting joints in C:\\takes\\t1\\cam0.mp4 (rtmpose, mode balanced)'])
  assert.deepEqual(last.videos[0], { name: 'cam0.mp4', state: 'detecting', detail: 'starting' })
  assert.equal(last.detail, 'Detecting joints in cam0.mp4')
})

test('an unreadable frame count (-1) still shows the frame number (#106)', () => {
  const { last } = run(['progress: detect C:\\takes\\t1\\cam0.mp4 30/-1'])
  assert.deepEqual(last.videos[0], { name: 'cam0.mp4', state: 'detecting', detail: 'frame 30' })
  assert.equal(last.detail, 'Detecting joints in cam0.mp4, frame 30')
  assert.ok(last.fraction > 0)
})

test('"Chirp at" ends the sync stage like "Clap at" (#121)', () => {
  const { last } = run(['Chirp at cam0 1.000 s, cam1 0.850 s'])
  assert.equal(last.stage, 'calibrating')
  assert.equal(last.detail, 'Synchronised: cam0 1.000 s, cam1 0.850 s')
})

test('cancel wins over the exit code', () => {
  const { t } = run(['Cameras: cam0 webcam, cam1 webcam'])
  // cancelled: true lets the window show it as cancelled, not as a failure
  assert.deepEqual(t.result(null, true), { ok: false, exitCode: null, error: 'Cancelled', cancelled: true })
  assert.equal(t.result(0, true).cancelled, true)
  assert.equal(t.result(1).cancelled, undefined)
})

test('unknown lines change nothing', () => {
  const { seen } = run(['Hello', 'warning: something odd'])
  assert.equal(seen.length, 0)
})

test('each video carries its own state, and a failed one stays failed', () => {
  const { t, last } = run(
    [
      'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
      'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
      'progress: detect C:\\takes\\t1\\cam0.mp4 30/120',
      'Detection failed for C:\\takes\\t1\\cam1.mp4: ValueError: No frames could be read from video',
      'progress: detect C:\\takes\\t1\\cam1.mp4 30/120',
      'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
    ],
  )
  assert.deepEqual(
    last.videos,
    [
      { name: 'cam0.mp4', state: 'done', detail: '41 s' },
      { name: 'cam1.mp4', state: 'failed', detail: 'ValueError: No frames could be read from video' },
    ],
  )
  assert.equal(last.fraction, 0.75)
  // a later stage's line does not undo the failure
  t.feed('Clap at cam0 1.000 s, cam1 0.850 s')
  assert.equal(t.snapshot().videos[1].state, 'failed')
})

test('reused joints show as reused, with a waiting video still waiting', () => {
  const { last } = run(['Using saved joints for C:\\takes\\t1\\cam0.mp4 (out3d.keypoints.cam0.npz)'])
  assert.deepEqual(
    last.videos.map((v) => v.state),
    ['reused', 'waiting'],
  )
})

test('a fatal glog line before a native crash is kept; info and warning lines are not', () => {
  const { t } = run(
    [
      'Clap at cam0 1.000 s, cam1 0.850 s',
      'I0000 00:00:1730000000.000000  1234 gl_context.cc:357] GL version: 3.2',
      'F0000 00:00:1730000000.000000  1234 calculator_graph.cc:123] Check failed: !has_error_',
      '*** Check failure stack trace: ***',
    ],
    1,
  )
  assert.equal(
    t.result(null, false, 'SIGABRT').error,
    'The pipeline was stopped by signal SIGABRT.\nF0000 00:00:1730000000.000000  1234 calculator_graph.cc:123] Check failed: !has_error_\n*** Check failure stack trace: ***',
  )
})

// ---- Python running out of memory (the 2026-11-03 error-message pass, DT-a) ------------------

const SAME_WAY = 'Detection failed for 2 of 2 video(s): cam0.mp4, cam1.mp4. Every video failed the same way, so the cause is the setup (the pose model file or its Python packages), not the videos.'

// two videos detected at once: the real pipeline prints the "at once" line after listing them
function failedDetection(error, extra = []) {
  return run(
    [
      'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
      'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
      'Detecting 2 videos at once, 2 processes',
      `Detection failed for cam0.mp4: ${error}`,
      `Detection failed for cam1.mp4: ${extra[0] ?? error}`,
      SAME_WAY,
    ],
    3,
  ).t
}

test('a plain Python MemoryError gets memory advice that does not say a process was stopped', () => {
  const lines = failedDetection('MemoryError: ').result(1).error.split('\n')
  assert.equal(lines.length, 4)
  assert.equal(lines[2], SAME_WAY) // the pipeline's own text stays, the advice goes under it
  assert.match(lines[3], /^Python ran out of memory/)
  assert.doesNotMatch(lines[3], /stopped abruptly/)
})

test("NumPy's \"Unable to allocate\" counts as running out of memory", () => {
  const numpy = '_ArrayMemoryError: Unable to allocate 1.21 GiB for an array with shape (3600, 33, 2) and data type float64'
  const lines = failedDetection(numpy).result(1).error.split('\n')
  assert.match(lines[lines.length - 1], /^Python ran out of memory/)
})

test('a memory error after a traceback (outside detection) gets the advice too', () => {
  const { t } = run(
    [
      'Saved calibration to C:\\out\\calibration.json',
      'Traceback (most recent call last):',
      '  File "run_pipeline.py", line 600, in run',
      'numpy._core._exceptions._ArrayMemoryError: Unable to allocate 2.00 GiB for an array',
    ],
    1,
  )
  const lines = t.result(1).error.split('\n')
  assert.match(lines[0], /_ArrayMemoryError: Unable to allocate/)
  assert.match(lines[1], /^Python ran out of memory/)
})

test('a killed worker and a MemoryError together give one memory line, the killed one', () => {
  const abrupt = 'BrokenProcessPool: A process in the process pool was terminated abruptly while the future was running or pending.'
  const error = failedDetection('MemoryError: ', [abrupt]).result(1).error
  assert.equal((error.match(/ran out of memory/g) ?? []).length, 1)
  assert.match(error, /stopped abruptly/)
  // and a SIGKILL with a MemoryError printed before it: one line, the killed one
  const killed = failedDetection('MemoryError: ').result(null, false, 'SIGKILL').error
  assert.equal((killed.match(/ran out of memory/g) ?? []).length, 1)
})

test('an unrelated error gets no memory advice', () => {
  const error = failedDetection('RuntimeError: could not open the pose model file').result(1).error
  assert.doesNotMatch(error, /ran out of memory/)
})

// ---- commit 2 of the PR #133 fixes (2026-11-15 scan, F5 to F7) ------------------------------

const { videosAfterStop } = require('../dist/main/shared/progress.js')

test('memory advice leaves out "Videos detected at once" once detection is over (F6)', () => {
  // during detection the setting can help, so it stays
  assert.match(failedDetection('MemoryError: ').result(1).error, /set Videos detected at once to 1/)
  const killedDuring = failedDetection('MemoryError: ').result(null, false, 'SIGKILL').error
  assert.match(killedDuring, /set Videos detected at once to 1/)
  // killed while calibrating, or a Python memory error while triangulating: the setting cannot help
  const calibrating = run(['Clap at cam0 1.000 s, cam1 0.850 s', 'Calibration started from cam0 and cam1']).t
  const killed = calibrating.result(null, false, 'SIGKILL').error.split('\n')
  assert.match(killed[killed.length - 1], /^A process was stopped abruptly, .*: close other programs and run again\.$/)
  assert.doesNotMatch(killed.join('\n'), /Videos detected at once/)
  const { t } = run(
    [
      'Saved calibration to C:\\out\\calibration.json',
      'Traceback (most recent call last):',
      'numpy._core._exceptions._ArrayMemoryError: Unable to allocate 2.00 GiB for an array',
    ],
    1,
  )
  const python = t.result(1).error.split('\n')
  assert.match(python[1], /^Python ran out of memory .*: close other programs and run again\.$/)
  // a later stage that failed (stage "failed") still counts as after detection
  const failedLate = run(['Saved calibration to C:\\out\\calibration.json', 'FAILED: MemoryError: ']).t
  assert.doesNotMatch(failedLate.result(1).error, /Videos detected at once/)
})

test('the memory match covers the other wordings, and stays narrow (F7)', () => {
  for (const text of [
    'RuntimeError: std::bad_alloc',
    'RuntimeError: CUDA out of memory. Tried to allocate 20.00 MiB',
    '[ONNXRuntimeError] : 6 : RUNTIME_EXCEPTION : Failed to allocate memory for requested buffer of size 4718592',
    'OSError: [WinError 1455] The paging file is too small for this operation to complete',
  ]) {
    const error = failedDetection(text).result(1).error
    assert.match(error.split('\n').pop(), /^Python ran out of memory/, text)
  }
  // "memory" or "alloc" alone is not running out of memory: a looser match would add wrong advice here
  for (const text of [
    'OSError: could not memory-map pose_landmarker.task: the file is truncated',
    "KeyError: 'allocated_frames'",
  ]) {
    assert.doesNotMatch(failedDetection(text).result(1).error, /ran out of memory/, text)
  }
})

test('after a failure a queued video reads "not run", the one being detected "failed, stopped" (F5)', () => {
  const videos = [
    { name: 'cam0.mp4', state: 'done', detail: '41 s' },
    { name: 'cam1.mp4', state: 'detecting', detail: 'frame 30 of 120' },
    { name: 'cam2.mp4', state: 'waiting', detail: 'queued' },
    { name: 'cam3.mp4', state: 'waiting', detail: '' },
    { name: 'cam4.mp4', state: 'failed', detail: 'ValueError: No frames could be read from video' },
  ]
  assert.deepEqual(
    videosAfterStop(videos, 'failed').map((v) => [v.state, v.detail]),
    [
      ['done', '41 s'],
      ['failed', 'stopped'],
      ['waiting', 'not run'],
      ['waiting', ''],
      ['failed', 'ValueError: No frames could be read from video'],
    ],
  )
  // Cancel: everything unfinished is cancelled, finished and failed videos keep their lines
  assert.deepEqual(
    videosAfterStop(videos, 'cancelled').map((v) => v.state),
    ['done', 'cancelled', 'cancelled', 'cancelled', 'failed'],
  )
  assert.equal(videos[1].state, 'detecting') // the input is left as it was
})

test('once every video is detected, a memory kill during the clap search leaves out the setting', () => {
  const { t } = run([
    'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
    'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
    'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
    'Detected joints in C:\\takes\\t1\\cam1.mp4 (43 s)',
  ])
  assert.doesNotMatch(t.result(null, false, 'SIGKILL').error, /Videos detected at once/)
  // one video still detecting, two at once: the setting can help, so it stays
  const { t: half } = run([
    'Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)',
    'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)',
    'Detecting 2 videos at once, 2 processes',
    'Detected joints in C:\\takes\\t1\\cam0.mp4 (41 s)',
  ])
  assert.match(half.result(null, false, 'SIGKILL').error, /set Videos detected at once to 1/)
  // a worker killed for memory fails its video: detection is not "over", so the setting stays
  const abrupt = 'BrokenProcessPool: A process in the process pool was terminated abruptly while the future was running or pending.'
  assert.match(failedDetection(abrupt).result(1).error, /set Videos detected at once to 1/)
})

// ---- fix commit 4 of the PR #133 fixes (2026-11-16 rescan, S3, S4, O-A, S5) ----------------------

const LISTED = ['Detecting joints in C:\\takes\\t1\\cam0.mp4 (mediapipe)', 'Detecting joints in C:\\takes\\t1\\cam1.mp4 (mediapipe)']

test('no "set Videos detected at once to 1" for a run already detecting one at a time (S3)', () => {
  // no "at once" line after the list: the pipeline was detecting one video at a time
  const oneByOne = run(LISTED).t
  const killed = oneByOne.result(null, false, 'SIGKILL').error.split('\n')
  assert.match(killed[killed.length - 1], /^A process was stopped abruptly, .*: close other programs and run again\.$/)
  // a Resume with one video left to detect: the same, the other one is reused
  const resumed = run(['Using saved joints for C:\\takes\\t1\\cam0.mp4 (out3d.keypoints.cam0.npz)', LISTED[1]]).t
  assert.doesNotMatch(resumed.result(null, false, 'SIGKILL').error, /Videos detected at once/)
  // the setting at 1 is known from the start, before any video is listed
  const atOne = new ProgressTracker(VIDEOS, 1)
  atOne.feed('Cameras: cam0 webcam, cam1 webcam')
  assert.doesNotMatch(atOne.result(null, false, 'SIGKILL').error, /Videos detected at once/)
  // automatic (0) and nothing listed yet: nothing is known, so the setting stays in the advice
  const early = new ProgressTracker(VIDEOS, 0)
  early.feed('Cameras: cam0 webcam, cam1 webcam')
  assert.match(early.result(null, false, 'SIGKILL').error, /set Videos detected at once to 1/)
  // two at once: it stays
  const both = run([...LISTED, 'Detecting 2 videos at once, 2 processes']).t
  assert.match(both.result(null, false, 'SIGKILL').error, /set Videos detected at once to 1/)
})

test('a Cancel after the skeleton was saved keeps the finished result, and says so (S4)', () => {
  const finished = [
    'Saved calibration to C:\\out\\calibration.json',
    'Saved 360 frames of 3D joints to C:\\out\\out3d.json',
    'Saved skeleton animation to C:\\out\\out3d.bvh',
  ]
  // stopped while the metrics were being saved: the skeleton is there, the numbers may not be
  const r = run(finished).t.result(null, true, 'SIGTERM')
  assert.equal(r.ok, true)
  assert.equal(r.cancelled, undefined)
  assert.equal(r.bvhPath, 'C:\\out\\out3d.bvh')
  assert.equal(r.jsonPath, 'C:\\out\\out3d.json')
  assert.equal(r.metricsPath, undefined)
  assert.match(r.note, /result is kept.*quality numbers.*may be missing/)
  // after the metrics line too: nothing is missing, and the note says only that the result is kept
  const all = run([...finished, 'Saved metrics to C:\\out\\out3d.metrics.json']).t.result(null, true)
  assert.equal(all.ok, true)
  assert.equal(all.metricsPath, 'C:\\out\\out3d.metrics.json')
  assert.doesNotMatch(all.note, /missing/)
  // before the skeleton line (3D joints saved, rig still being written): still a Cancel
  assert.equal(run(finished.slice(0, 2)).t.result(null, true).cancelled, true)
  // a run that ends normally carries no note
  assert.equal(run(finished).t.result(0).note, undefined)
})

test('"Cannot allocate memory" and "not enough memory" count as running out of memory (O-A)', () => {
  for (const text of [
    'OSError: [Errno 12] Cannot allocate memory',
    'OSError: [WinError 8] Not enough memory resources are available to process this command',
  ]) {
    const error = failedDetection(text).result(1).error
    assert.match(error.split('\n').pop(), /^Python ran out of memory/, text)
  }
  // a whole-run ENOMEM after a traceback, outside detection
  const { t } = run(
    ['Saved calibration to C:\\out\\calibration.json', 'Traceback (most recent call last):', 'OSError: [Errno 12] Cannot allocate memory'],
    1,
  )
  assert.match(t.result(1).error, /^OSError: \[Errno 12\] Cannot allocate memory\nPython ran out of memory .*close other programs and run again\.$/)
})

test('a reused video keeps its line after a Cancel or a failure (S5)', () => {
  const videos = [
    { name: 'cam0.mp4', state: 'reused', detail: 'saved joints reused' },
    { name: 'cam1.mp4', state: 'detecting', detail: 'frame 30 of 120' },
  ]
  assert.deepEqual(videosAfterStop(videos, 'cancelled').map((v) => `${v.state} ${v.detail}`), ['reused saved joints reused', 'cancelled '])
  assert.deepEqual(videosAfterStop(videos, 'failed').map((v) => `${v.state} ${v.detail}`), ['reused saved joints reused', 'failed stopped'])
})

test('a failed video frees its slot for the next queued one (S5)', () => {
  const three = ['/t/cam0.mp4', '/t/cam1.mp4', '/t/cam2.mp4']
  const t = new ProgressTracker(three)
  for (const v of three) t.feed(`Detecting joints in ${v} (mediapipe)`)
  t.feed('Detecting 3 videos at once, 2 processes')
  assert.deepEqual(t.snapshot().videos.map((v) => v.state), ['detecting', 'detecting', 'waiting'])
  t.feed('Detection failed for /t/cam0.mp4: ValueError: No frames could be read from video')
  assert.deepEqual(t.snapshot().videos.map((v) => v.state), ['failed', 'detecting', 'detecting'])
})
