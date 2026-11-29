import type { ApiCalibrationWarning } from '@/lib/motions'

/**
 * The words for a render whose calibration error is over the limit (issue #191). The pipeline keeps such a render
 * instead of failing it (D-128), so the page says plainly that the animation may be off and why, in website words:
 * no command-line options or file names (#121). The likely causes are the pipeline's own (run_pipeline.py,
 * calibration_warning), with the field of view pointed at the motion's More settings, where the website sets it.
 */
export function calibrationWarningText(warning: ApiCalibrationWarning): { headline: string; detail: string } {
  const px = (n: number) => `${n.toFixed(1)} px`
  const limit = `${warning.limit_px % 1 === 0 ? warning.limit_px.toFixed(0) : warning.limit_px} px`
  const numbers =
    warning.mean_px !== null && warning.worst_px !== null
      ? `calibration error ${px(warning.mean_px)} on average, ${px(warning.worst_px)} at the worst camera (under ${limit} is good)`
      : `the calibration error is over ${limit}`
  return {
    headline: 'This animation may be inaccurate.',
    detail:
      `The cameras could not be lined up well: ${numbers}. ` +
      'A phone may have moved during the take, a lens may have switched, or a field of view under the motion\'s ' +
      'More settings may be wrong.',
  }
}
