// What the results page shows, worked out from what it has loaded so far. No React here, so the
// rules can be tested on their own (test/resultsState.test.ts).

/** The fields of a motion version this page needs. */
export interface VersionRef {
  number: number
  status: string
  error: string
}

/** How far loading the motion has got. `status` is the HTTP status, or null when nothing answered. */
export type MotionLoad =
  | { kind: 'loading' }
  | { kind: 'error'; status: number | null; message: string }
  | { kind: 'loaded'; versions: VersionRef[] }

export type ViewState =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'signed-out' }
  | { kind: 'unreachable'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'processing'; status: 'queued' | 'running' }
  | { kind: 'failed'; error: string }
  | { kind: 'ready'; number: number }
  | { kind: 'cancelled' }

/**
 * The state of the version named in the address (`numberParam`, as the route gives it). Someone
 * else's motion answers 404, so it reads the same as a motion that does not exist.
 */
export function viewState(load: MotionLoad, numberParam: string | undefined): ViewState {
  if (load.kind === 'loading') return { kind: 'loading' }
  if (load.kind === 'error') {
    if (load.status === null) return { kind: 'unreachable', message: load.message }
    if (load.status === 404) return { kind: 'not-found' }
    // Django's session login answers 403 (or 401) once the session has ended
    if (load.status === 403 || load.status === 401) return { kind: 'signed-out' }
    return { kind: 'error', message: load.message }
  }

  if (!numberParam || !/^\d+$/.test(numberParam)) return { kind: 'not-found' }
  const number = Number(numberParam)
  const version = load.versions.find((v) => v.number === number)
  if (!version) return { kind: 'not-found' }

  if (version.status === 'queued' || version.status === 'running') return { kind: 'processing', status: version.status }
  if (version.status === 'failed') return { kind: 'failed', error: version.error || 'No reason was recorded.' }
  if (version.status === 'done') return { kind: 'ready', number }
  if (version.status === 'cancelled') return { kind: 'cancelled' }
  return { kind: 'error', message: `This version has an unknown status: ${version.status}` }
}

/**
 * Whether a failed poll (while a take is processing) is final: the take is gone (404) or the login
 * session has ended (401, 403). Those end the waiting and show their own message; no answer at all
 * or a server error is worth asking again.
 */
export function pollFailureIsFinal(status: number | null): boolean {
  return status === 404 || status === 401 || status === 403
}
