// What a motion still needs before it can be rendered, said once at the top of the motion page's left column.
// No React; tested in test/nextStep.test.ts.

/**
 * The steps left before Start rendering can work, in plain words and in the order to do them: at least two
 * cameras, then a height. Empty when nothing is missing. A performer without a height needs only the height
 * (scan 2, F3). A `locked` motion (it has versions) cannot take more cameras until its versions are deleted, so
 * that comes first.
 */
export function renderBlockers(
  recordingCount: number,
  hasHeight: boolean,
  performerName: string | null,
  locked = false,
): string[] {
  const steps: string[] = []
  if (recordingCount < 2) {
    steps.push(locked ? 'delete its versions to change its cameras, add at least 2 recordings' : 'add at least 2 recordings')
  }
  if (!hasHeight) steps.push(performerName ? `add a height for ${performerName}` : 'set the performer (or a height)')
  return steps
}

/** The words after "Next:", as in "add at least 2 recordings, then render."; null when nothing blocks a render. */
export function nextStepText(steps: string[]): string | null {
  if (steps.length === 0) return null
  return `${steps.join(', ')}, then render.`
}
