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
  const urlRef = useRef<string | null>(null)
  const mounted = useRef(true)

  // only when the control goes away: stop the sound and free the file. Not on each change of `url`, which stopped
  // the sound that had just started on the first press (second-half scan finding 3)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      audio.current?.pause()
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    }
  }, [])

  async function ensure(): Promise<string | null> {
    if (urlRef.current) return urlRef.current
    setState('loading')
    setProblem(null)
    try {
      const made = await loadSyncSound()
      if (!mounted.current) {
        URL.revokeObjectURL(made)
        return null
      }
      urlRef.current = made
      setUrl(made)
      setState('idle')
      return made
    } catch (err) {
      if (mounted.current) {
        setProblem(err instanceof Error ? err.message : 'Could not load the sync sound.')
        setState('idle')
      }
      return null
    }
  }

  async function play() {
    if (state !== 'idle') return
    const src = await ensure()
    // the control closed while the file loaded: nothing plays with no button to stop it
    if (!src || !mounted.current) return
    audio.current?.pause()
    const sound = new Audio(src)
    audio.current = sound
    sound.onended = () => mounted.current && setState('idle')
    setState('playing')
    try {
      await sound.play()
    } catch {
      if (!mounted.current) return
      setState('idle')
      setProblem('The browser did not play the sound. Download it and play it from another device.')
    }
  }

  const busy = state !== 'idle'
  return (
    <div className="rsettings__sync">
      <div className="rsettings__actions">
        {/* aria-disabled, not disabled, so keyboard focus stays on the button while it loads or plays */}
        <button type="button" className="btn btn--ghost btn--sm" aria-disabled={busy} onClick={() => void play()}>
          {state === 'loading' ? 'Loading…' : state === 'playing' ? 'Playing…' : 'Play the sync sound'}
        </button>
        {url ? (
          <a className="btn btn--ghost btn--sm" href={url} download="sync-chirp.wav">
            Download it
          </a>
        ) : (
          <button type="button" className="btn btn--ghost btn--sm" aria-disabled={state === 'loading'} onClick={() => state !== 'loading' && void ensure()}>
            Get the file
          </button>
        )}
      </div>
      <p className="sr-only" role="status">
        {state === 'loading' ? 'Loading the sync sound.' : state === 'playing' ? 'Playing the sync sound.' : ''}
      </p>
      <p className="rsettings__hint">
        Start every camera, then play this once from one speaker in the middle of the space. Keep it about the same
        distance from each camera.
      </p>
      {problem && (
        <p role="alert" style={{ color: 'var(--pink-strong)', margin: 0 }}>
          {problem}
        </p>
      )}
    </div>
  )
}
