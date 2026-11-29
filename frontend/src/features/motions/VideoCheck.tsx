import { useEffect, useRef, useState } from 'react'
import { checkVideos, type ApiVideoCheck, type CheckNote } from '@/lib/motions'
import { CLAP_LOUDNESS, type RenderSettings } from './renderSettings'
import './renderPanels.css'

const LEVEL_WORD = { problem: 'Problem', warning: 'Warning', info: 'Note' } as const

function Notes({ notes }: { notes: CheckNote[] }) {
  if (!notes.length) return null
  return (
    <ul className="vcheck__notes">
      {notes.map((n, i) => (
        <li key={i} className={`vcheck__note vcheck__note--${n.level}`}>
          <b>{LEVEL_WORD[n.level]}:</b> {n.text}
        </li>
      ))}
    </ul>
  )
}

/**
 * "Check videos" (desktop port SPEC done checks 1 and 2; Gianni: "when you press a button, that way you can
 * upload all the videos you like first and then you can check if they're good"). The server reads each
 * video's size, frame rate, length, lens data and clap, and says what to fix before anyone waits for a render.
 * The answer is dropped when the motion's recordings change.
 */
export function VideoCheck({
  motionId,
  recordingKey,
  count,
  settings,
  partial = false,
  onResult,
}: {
  motionId: string
  recordingKey: string
  count: number
  /** what "More settings" has now, so the check listens as the render will (renderSettings.checkSettings) */
  settings: Pick<RenderSettings, 'clap_loudness' | 'sync_signal' | 'clap_times'>
  /** the typed times were left out because a box has a mistake */
  partial?: boolean
  /** the latest answer (null when it is dropped), for the settings' "Use the video check's times" */
  onResult?: (result: ApiVideoCheck | null) => void
}) {
  const [result, setResultState] = useState<ApiVideoCheck | null>(null)
  // the settings the answer on screen was checked with, said under it
  const [checkedWith, setCheckedWith] = useState<string>('')
  const setResult = (r: ApiVideoCheck | null) => {
    setResultState(r)
    onResult?.(r)
  }
  const [checking, setChecking] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // the recordings shown now, for an answer that comes back after they changed
  const current = useRef(recordingKey)
  current.current = recordingKey

  useEffect(() => {
    setResult(null)
    setProblem(null)
  }, [motionId, recordingKey])

  const run = async () => {
    setChecking(true)
    setProblem(null)
    const asked = recordingKey
    try {
      const used = settings
      const answer = await checkVideos(motionId, used)
      if (asked === current.current) {
        setResult(answer)
        const loud = CLAP_LOUDNESS.find((c) => c.value === used.clap_loudness)?.label ?? String(used.clap_loudness)
        setCheckedWith(
          `Listened for the ${used.sync_signal === 'chirp' ? 'chirp' : 'clap'} (loudness ${loud})` +
            (used.clap_times ? ', with the typed times' : '') +
            (partial ? ', without the typed times: fix the boxes under "More settings" to check with them.' : '.'),
        )
      }
    } catch (err) {
      if (asked === current.current) setProblem(err instanceof Error ? err.message : 'The videos could not be checked.')
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="vcheck">
      <button type="button" className="btn btn--ghost btn--sm" disabled={checking || count === 0} onClick={() => void run()}>
        {checking ? 'Checking the videos…' : result ? 'Check videos again' : 'Check videos'}
      </button>
      {checking && (
        <p className="vcheck__status" role="status">
          Reading each video's size, frame rate, lens and clap. This takes a few seconds.
        </p>
      )}
      {problem && (
        <p className="vcheck__problem" role="alert">
          {problem}
        </p>
      )}
      {result && !checking && (
        <section className={`vcheck__result vcheck__result--${result.verdict}`} aria-label="Video check">
          <p className="vcheck__summary" role="status">
            {result.summary}
          </p>
          {checkedWith && <p className="vcheck__specs">{checkedWith}</p>}
          <ul className="vcheck__videos">
            {result.videos.map((v) => (
              <li key={v.slot} className="vcheck__video">
                <p className="vcheck__name">
                  Cam {v.slot + 1} · {v.name}
                </p>
                {v.readable && (
                  <p className="vcheck__specs">
                    {v.width}×{v.height} · {v.fps?.toFixed(1)} fps · {v.duration_s?.toFixed(1)} s
                    <br />
                    {v.lens ? `${v.lens} (iPhone lens data)` : 'No iPhone lens data'}
                    <br />
                    {v.clap_s !== null
                      ? `${result.signal === 'chirp' ? 'Chirp' : 'Clap'} at ${v.clap_s.toFixed(2)} s`
                      : `No ${result.signal === 'chirp' ? 'chirp' : 'clap'} found`}
                  </p>
                )}
                <Notes notes={v.notes} />
              </li>
            ))}
          </ul>
          {result.across.length > 0 && (
            <>
              <p className="vcheck__name">Across the cameras</p>
              <Notes notes={result.across} />
            </>
          )}
        </section>
      )}
    </div>
  )
}
