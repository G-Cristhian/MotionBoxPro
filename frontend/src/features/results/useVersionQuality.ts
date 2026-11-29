// Loads the per-frame quality for the take results view (docs/specs/take-results/PLAN.md 1.6): the version's stored file
// when the server has one, the development sample when set, otherwise a reason. The choice itself is
// chooseQualitySource (qualitySource.ts, tested); this hook only fetches and checks what it picks.
import { useEffect, useRef, useState } from 'react'
import type { ApiVersionResults } from '@/lib/motions'
import { ApiError } from '@/lib/django'
import { getVersionQuality } from '@/lib/motions'
import { checkQualityFile } from './qualityFile'
import type { QualityFile } from './qualityFile'
import { chooseQualitySource } from './qualitySource'

/** Development only: a quality file to show for versions the server has none for. */
const QUALITY_SAMPLE_URL: string | undefined = import.meta.env.VITE_QUALITY_SAMPLE_URL || undefined

export type QualityLoad =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; file: QualityFile; source: 'server' | 'sample' }
  /** `canRetry`: the server's file failed to load, so asking again may help */
  | { kind: 'missing'; reason: string; canRetry?: boolean }

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Words for a failed load of the server's file, and whether asking again could help: not after the
 * login has ended, nor when the file is gone (check round 1, Fable's note on a 401 or 403).
 */
function serverFailure(err: unknown): QualityLoad {
  const status = err instanceof ApiError ? (err.status ?? null) : null
  const neutral = 'The skeleton is shown in a neutral colour.'
  if (status === 401 || status === 403) {
    return { kind: 'missing', reason: `Your login session has ended, so the joint quality could not be loaded. Log in again to see it. ${neutral}` }
  }
  if (status === 404) {
    return { kind: 'missing', reason: `The quality file is no longer on the server. ${neutral}` }
  }
  return { kind: 'missing', canRetry: true, reason: `The joint quality could not be loaded (${message(err)}). ${neutral}` }
}

export function useVersionQuality(input: {
  motionId: string | undefined
  number: number | null
  /** the skeleton's frame count, null until it has loaded */
  frames: number | null
  results: ApiVersionResults | null
  resultsProblem: string | null
}): { quality: QualityLoad; retry: () => void; retrying: boolean } {
  const { motionId, number, frames } = input
  const source = chooseQualitySource({
    frames,
    results: input.results,
    resultsProblem: input.resultsProblem,
    sampleUrl: QUALITY_SAMPLE_URL,
  })
  // the effect follows the choice, not the results object, so a repeated results answer does not refetch
  const key = source.kind === 'sample' ? `sample:${source.url}` : source.kind === 'none' ? `none:${source.reason}` : source.kind
  const [load, setLoad] = useState<QualityLoad>({ kind: 'idle' })
  const [tries, setTries] = useState(0)
  // a Try again keeps the failure message (and its button, as "Trying…") until the answer, so keyboard focus is not
  // dropped by a loading line taking its place (issue #247)
  const [retrying, setRetrying] = useState(false)
  const keep = useRef(false)

  useEffect(() => {
    // a retry whose source has changed meanwhile (left the version, results came or went) is over
    if (source.kind !== 'server' && source.kind !== 'sample') {
      keep.current = false
      setRetrying(false)
    }
    if (source.kind === 'idle') {
      setLoad({ kind: 'idle' })
      return
    }
    if (source.kind === 'wait') {
      setLoad({ kind: 'loading' })
      return
    }
    if (source.kind === 'none') {
      setLoad({ kind: 'missing', reason: source.reason })
      return
    }
    if (frames === null || !motionId || number === null) return
    const controller = new AbortController()
    if (!keep.current) setLoad({ kind: 'loading' })
    const from = source.kind
    const fetched: Promise<unknown> =
      source.kind === 'server'
        ? getVersionQuality(motionId, number, controller.signal)
        : fetch(source.url, { signal: controller.signal }).then((r) =>
            r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
          )
    fetched
      .then((data) => {
        if (controller.signal.aborted) return
        keep.current = false
        setRetrying(false)
        const check = checkQualityFile(data, frames)
        setLoad(check.ok ? { kind: 'ready', file: check.file, source: from } : { kind: 'missing', reason: check.reason })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        keep.current = false
        setRetrying(false)
        if (from === 'sample') {
          setLoad({ kind: 'missing', reason: `The quality sample file could not be loaded (${message(err)}).` })
          return
        }
        setLoad(serverFailure(err))
      })
    return () => controller.abort()
    // `source` is summed up by `key`
  }, [key, frames, motionId, number, tries])

  const retry = () => {
    keep.current = true
    setRetrying(true)
    setTries((n) => n + 1)
  }
  return { quality: load, retry, retrying }
}
