// Loads what the results page needs about one take: the motion (name, versions), then that
// version's results/ (cameras, stage). In that order, because a version's status only moves
// forward: once the motion says "done", results/ asked afterwards says "done" too. Asking both at
// once could pair a finished motion with a "running" results/ and leave the cameras empty.
// No React here; tested in test/loadTake.test.ts.

interface MotionLike {
  versions: { number: number }[]
}

export interface TakeLoad<M, R> {
  motion?: M
  motionError?: unknown
  results?: R
  resultsError?: unknown
}

export async function loadTake<M extends MotionLike, R>(
  api: { getMotion: () => Promise<M>; getResults: (number: number) => Promise<R> },
  numberParam: string | undefined,
): Promise<TakeLoad<M, R>> {
  let motion: M
  try {
    motion = await api.getMotion()
  } catch (motionError) {
    return { motionError }
  }

  const number = numberParam && /^\d+$/.test(numberParam) ? Number(numberParam) : null
  if (number === null || !motion.versions.some((v) => v.number === number)) return { motion }

  try {
    return { motion, results: await api.getResults(number) }
  } catch (resultsError) {
    return { motion, resultsError }
  }
}

/**
 * Orders replies to requests that may overlap (polls every few seconds on a slow server). Each
 * request takes a number when it is sent; a reply is applied unless a reply to a newer request
 * has already been applied. A slow reply is never dropped just because a newer request is still
 * on its way, so a server slower than the poll interval cannot starve the page.
 */
export function createReplyGate() {
  let issued = 0
  let applied = 0
  return {
    issue: () => ++issued,
    accept(id: number) {
      if (id < applied) return false
      applied = id
      return true
    },
  }
}
