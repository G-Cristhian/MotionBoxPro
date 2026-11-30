import { useEffect, useState } from 'react'
import { loadSyncSound } from '@/lib/motions'
// its own styles, so the public /sync-sound page has them without the motion page's code
import './renderPanels.css'

// One player for the whole page, outside any component, so the sound keeps playing when the panel that started
// it closes (it lives in the top bar's Sync sound panel, which closes on a click elsewhere; Gianni, 2026-11-29:
// "the play and download button needs to be surfaced so that anyone can use it before filming starts").
let fileUrl: string | null = null
let fetching: Promise<string> | null = null
let audio: HTMLAudioElement | null = null
// set from the press until the browser has started the sound, so a second press cannot restart it (scan 4, F2)
let starting = false
// the last failure, kept with the player so a panel closed during a load still shows it when reopened (scan 4 check)
let problem: string | null = null
const setProblem = (text: string | null) => {
  problem = text
  notify()
}
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

function isPlaying() {
  return starting || (audio !== null && !audio.paused && !audio.ended)
}

/**
 * True for a local copy: this computer's own addresses, and home-network ones (192.168.x.x, 10.x.x.x,
 * 172.16-31.x.x, *.local), where the page's server calls still go to localhost, so a phone cannot play from it
 * (scan 259, F4).
 */
export function isLocalAddress(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return true
  if (hostname.endsWith('.localhost') || hostname.endsWith('.local')) return true
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname)
}

/** The sound file, fetched once and kept for the page's life. */
function getFile(): Promise<string> {
  if (fileUrl) return Promise.resolve(fileUrl)
  if (!fetching) {
    fetching = loadSyncSound()
      .then((url) => {
        fileUrl = url
        return url
      })
      .finally(() => {
        fetching = null
        notify()
      })
    notify()
  }
  return fetching
}

/**
 * The sync sound (SPEC-wave2.md item 6): played once from one speaker (a laptop, or a phone that is not filming)
 * while every camera records; with "Chirp" as the render's sync signal, the render finds it in each video instead
 * of a clap. A play button and a download of the file. `showPublicLink` adds the address of the public page
 * (/sync-sound), which plays it on a phone that is not signed in (issue #259).
 */
export function SyncSound({ showPublicLink = true }: { showPublicLink?: boolean }) {
  const [, rerender] = useState(0)
  useEffect(() => {
    const listener = () => rerender((n) => n + 1)
    listeners.add(listener)
    // fetched as soon as the panel opens, so the press itself plays at once: Safari on an iPhone may refuse a
    // sound started after waiting for a download (scan 4, not covered). A failure here shows on the next press.
    getFile().catch(() => {})
    return () => {
      listeners.delete(listener)
    }
  }, [])

  const loading = fetching !== null
  const playing = isPlaying()

  async function play() {
    if (loading || playing) return
    setProblem(null)
    starting = true
    notify()
    try {
      let src: string
      try {
        src = await getFile()
      } catch (err) {
        setProblem(err instanceof Error ? err.message : 'Could not load the sync sound.')
        return
      }
      audio?.pause()
      const sound = new Audio(src)
      audio = sound
      sound.onended = notify
      sound.onpause = notify
      try {
        await sound.play()
      } catch {
        // a first press can be refused (Safari on an iPhone); a second one usually plays (scan 4 check)
        setProblem('The browser did not play the sound. Press Play again, or download it and play it from another device.')
      }
    } finally {
      starting = false
      notify()
    }
  }

  async function fetchFile() {
    if (loading) return
    setProblem(null)
    try {
      await getFile()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Could not load the sync sound.')
    }
  }

  return (
    <div className="rsettings__sync">
      <div className="rsettings__actions">
        {/* aria-disabled, not disabled, so keyboard focus stays on the button while it loads or plays */}
        <button type="button" className="btn btn--primary btn--sm" aria-disabled={loading || playing} onClick={() => void play()}>
          {loading ? 'Loading…' : playing ? 'Playing…' : 'Play the sync sound'}
        </button>
        {fileUrl ? (
          <a className="btn btn--ghost btn--sm" href={fileUrl} download="sync-chirp.wav">
            Download it
          </a>
        ) : (
          <button type="button" className="btn btn--ghost btn--sm" aria-disabled={loading} onClick={() => void fetchFile()}>
            Get the file
          </button>
        )}
      </div>
      <p className="sr-only" role="status">
        {loading ? 'Loading the sync sound.' : playing ? 'Playing the sync sound.' : ''}
      </p>
      <p className="rsettings__hint">
        Start every camera, then play this once from one speaker in the middle of the space, about the same distance
        from each camera.
        {/* render settings exist only when signed in, so the public page leaves this out (scan 259 check) */}
        {showPublicLink && ' When rendering, choose Chirp as the sync signal under More settings.'}
      </p>
      {showPublicLink && (
        <p className="rsettings__hint">
          {/* a local copy's address (localhost) means nothing on a phone, so name the page instead */}
          {isLocalAddress(window.location.hostname) ? (
            <>On a phone that is not signed in, open the live site and add <b>/sync-sound</b> to its address. No account needed.</>
          ) : (
            <>On a phone that is not signed in, open <b>{`${window.location.host}/sync-sound`}</b>. No account needed.</>
          )}
        </p>
      )}
      {problem && (
        <p role="alert" style={{ color: 'var(--pink-strong)', margin: 0 }}>
          {problem}
        </p>
      )}
    </div>
  )
}
