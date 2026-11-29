import type { ApiCalibrationWarning, ApiVersionResults } from '@/lib/motions'

/** A limit in pixels as people write it: "10 px", "7.5 px". */
const limitPx = (n: number) => `${Number.isInteger(n) ? n.toFixed(0) : String(n)} px`

/** A number of pixels, with a second decimal when one would make an over-the-limit error read as the limit. */
function px(n: number, limit: number): string {
  const one = n.toFixed(1)
  return `${n > limit && Number(one) <= limit ? n.toFixed(2) : one} px`
}

/**
 * The words for a render whose calibration error is over the limit (issue #191). The pipeline keeps such a render
 * instead of failing it (D-128), so the page says plainly that the animation may be off, why, and what to do, in
 * website words: no command-line options or file names (#121). The causes are the pipeline's own
 * (run_pipeline.py, calibration_warning), fitted to the render: a reused calibration that no longer fits, or a
 * field of view only when a camera without iPhone lens data used one.
 */
export function calibrationWarningText(
  warning: ApiCalibrationWarning,
  goodPx: number,
): { headline: string; detail: string } {
  const limit = warning.limit_px
  const scale = `the limit is ${limitPx(limit)}; under ${limitPx(goodPx)} is good`
  let what: string
  if (warning.kind === 'camera' && warning.worst_px !== null) {
    what =
      `${warning.worst_camera ?? 'One camera'} could not be lined up well: its calibration error is ` +
      `${px(warning.worst_px, limit)} (${scale}), though the cameras average ${px(warning.mean_px ?? 0, Infinity)}.`
  } else if (warning.mean_px !== null) {
    what =
      `The cameras could not be lined up well: calibration error ${px(warning.mean_px, limit)} on average` +
      (warning.worst_px !== null && warning.worst_camera ? `, worst ${px(warning.worst_px, Infinity)} at ${warning.worst_camera}` : '') +
      ` (${scale}).`
  } else {
    what = `The cameras could not be lined up well: the calibration error is over the ${limitPx(limit)} limit.`
  }
  let todo: string
  if (warning.reused) {
    todo =
      'This render reused an earlier calibration, which does not fit these videos well. Render again with ' +
      '"Make a new calibration" chosen under the motion\'s More settings.'
  } else {
    const fov =
      warning.fov_used === true
        ? ', or a field of view under the motion\'s More settings may be wrong'
        : warning.fov_used === null
          ? ', or, for a camera without iPhone lens data, its field of view under More settings may be wrong'
          : ''
    todo = `A phone may have moved during the take or a lens may have switched${fov}. If so, film the take again with every phone kept still.`
  }
  return { headline: 'This animation may be inaccurate.', detail: `${what} ${todo}` }
}

/**
 * The notice for the version on screen, or null: only results answered for that version count, so a version
 * switched to never shows the one before's notice while its own results load.
 */
export function calibrationNoticeFor(
  results: Pick<ApiVersionResults, 'number' | 'calibration_warning' | 'calibration_good_px'> | null,
  number: number,
): { headline: string; detail: string } | null {
  if (!results || results.number !== number || !results.calibration_warning) return null
  return calibrationWarningText(results.calibration_warning, results.calibration_good_px)
}
