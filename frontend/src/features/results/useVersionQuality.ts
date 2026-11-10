// Loads the per-frame quality for the take results view (PLAN.md 1.6): the version's stored file
// when the server has one, the development sample when set, otherwise a reason. The choice itself is
// chooseQualitySource (qualitySource.ts, tested); this hook only fetches and checks what it picks.
import { useEffect, useState } from 'react'
import type { ApiVersionResults } from '@/lib/motions'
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

export function useVersionQuality(input: {
  motionId: string | undefined
  number: number | null
  /** the skeleton's frame count, null until it has loaded */
  frames: number | null
  results: ApiVersionResults | null
  resultsProblem: string | null
}): { quality: QualityLoad; retry: () => void } {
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

  useEffect(() => {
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
    setLoad({ kind: 'loading' })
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
        const check = checkQualityFile(data, frames)
        setLoad(check.ok ? { kind: 'ready', file: check.file, source: from } : { kind: 'missing', reason: check.reason })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setLoad({
          kind: 'missing',
          canRetry: from === 'server',
          reason:
            from === 'server'
              ? `The joint quality could not be loaded (${message(err)}). The skeleton is shown in a neutral colour.`
              : `The quality sample file could not be loaded (${message(err)}).`,
        })
      })
    return () => controller.abort()
    // `source` is summed up by `key`
  }, [key, frames, motionId, number, tries])

  return { quality: load, retry: () => setTries((n) => n + 1) }
}
