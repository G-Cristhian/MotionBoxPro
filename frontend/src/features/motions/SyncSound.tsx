import { useEffect, useRef, useState } from 'react'
import { loadSyncSound } from '@/lib/motions'

/**
 * The sync sound (SPEC-wave2.md item 6; Gianni, 2026-11-28: "5a", a play button plus a download). With "Chirp"
 * as the sync signal, it is played once from one speaker (a laptop, or a phone that is not filming) while every
 * camera records; the render then finds it in each video instead of a clap. The file is fetched on the first
 * press and kept for the page's life.
 */
export function SyncSound() {
  const [url, setUrl] = useState<string | null>(null)
  const [state, setState] = useState<'idle' | 'loading' | 'playing'>('idle')
  const [problem, setProblem] = useState<string | null>(null)
  const audio = useRef<HTMLAudioElement | null>(null)

  useEffect(() => () => {
    audio.current?.pause()
    if (url) URL.revokeObjectURL(url)
  }, [url])

  async function ensure(): Promise<string | null> {
    if (url) return url
    setState('loading')
    setProblem(null)
    try {
      const made = await loadSyncSound()
      setUrl(made)
      setState('idle')
      return made
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Could not load the sync sound.')
      setState('idle')
      return null
    }
  }

  async function play() {
    const src = await ensure()
    if (!src) return
    audio.current?.pause()
    const sound = new Audio(src)
    audio.current = sound
    sound.onended = () => setState('idle')
    setState('playing')
    try {
      await sound.play()
    } catch {
      setState('idle')
      setProblem('The browser did not play the sound. Download it and play it from another device.')
    }
  }

  return (
    <div className="rsettings__sync">
      <div className="rsettings__actions">
        <button type="button" className="btn btn--ghost btn--sm" disabled={state !== 'idle'} onClick={() => void play()}>
          {state === 'loading' ? 'Loading…' : state === 'playing' ? 'Playing…' : 'Play the sync sound'}
        </button>
        {url ? (
          <a className="btn btn--ghost btn--sm" href={url} download="sync-chirp.wav">
            Download it
          </a>
        ) : (
          <button type="button" className="btn btn--ghost btn--sm" disabled={state === 'loading'} onClick={() => void ensure()}>
            Get the file
          </button>
        )}
      </div>
      <p className="rsettings__hint">
        Start every camera, then play this once from one speaker in the middle of the space. Keep it about the same
        distance from each camera.
      </p>
      {problem && (
        <p role="alert" style={{ color: 'var(--pink)', margin: 0 }}>
          {problem}
        </p>
      )}
    </div>
  )
}
