// Where the take results view gets its per-frame quality (docs/specs/take-results/PLAN.md 1.6): the version's stored file
// when the server has one, otherwise the development sample file when VITE_QUALITY_SAMPLE_URL is
// set, otherwise a reason in words. No React; tested in test/qualitySource.test.ts. The page's
// hook (useVersionQuality.ts) fetches whatever this chooses.

export type QualitySource =
  /** the skeleton has not loaded, so there is nothing to line the quality up with yet */
  | { kind: 'idle' }
  /** the results answer has not arrived, and it says whether the server has a file */
  | { kind: 'wait' }
  | { kind: 'server' }
  | { kind: 'sample'; url: string }
  | { kind: 'none'; reason: string }

const NEUTRAL = 'The skeleton is shown in a neutral colour.'

export function chooseQualitySource(input: {
  frames: number | null
  results: { has_quality: boolean; quality_reason?: string | null } | null
  resultsProblem: string | null
  sampleUrl?: string
}): QualitySource {
  const { frames, results, resultsProblem, sampleUrl } = input
  if (frames === null) return { kind: 'idle' }
  // the server's file wins, so a development setting can never hide what the server sends
  if (results?.has_quality) return { kind: 'server' }
  if (!results && !resultsProblem) return { kind: 'wait' }
  if (sampleUrl) return { kind: 'sample', url: sampleUrl }
  if (!results) {
    // the server may have answered with an error, so the words do not guess why (check round 1, finding 2)
    return {
      kind: 'none',
      reason: `Whether this take has joint quality could not be checked, because its details did not load (see the message on the 3D view, which can try again). ${NEUTRAL}`,
    }
  }
  const why = results.quality_reason ?? 'This take has no per-frame joint quality.'
  return { kind: 'none', reason: `${why} ${NEUTRAL}` }
}
