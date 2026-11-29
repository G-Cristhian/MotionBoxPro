import { useEffect, useRef, useState } from 'react'
import type { ApiMotionRecording, ApiMotionVersion } from '@/lib/motions'
import { cameraName, cameraShare, cameraText, stageSteps } from './renderProgressText'
import './renderPanels.css'

const STEP_MARK = { done: '✓', current: '●', stopped: '✕', todo: '○' } as const
const STEP_WORD = { done: 'done', current: 'in progress', stopped: 'stopped here', todo: 'not started' } as const

/**
 * Where a render has got (desktop port SPEC done checks 3 and 4): the pipeline's stages in order and, per
 * camera, its detection, frame x of y. Filled from the version the motion page polls every 2 seconds, so it
 * moves without a reload. A failed or cancelled render keeps it, so the camera that failed stays named.
 */
export function RenderProgress({
  version,
  recordings,
  waitingText,
  onCancel,
  lost,
  onReconnect,
}: {
  version: ApiMotionVersion
  recordings: ApiMotionRecording[]
  /** what to say while it waits for a render slot, if it does */
  waitingText: string | null
  /** stops the render; rejects with a message when the server refused */
  onCancel: () => Promise<void>
  /** the page has lost the connection: what is shown is from before, and Cancel waits until it is back */
  lost: boolean
  /** asks the server again, ending the lost state if it answers */
  onReconnect: () => void
}) {
  // Cancel asks once more inline, since the work done so far is lost
  const [confirming, setConfirming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  // the server took the cancel: "Stopping" stays even if an older poll answers without it (fix check, 2)
  const [requested, setRequested] = useState(false)
  const stopButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const stoppingText = useRef<HTMLParagraphElement>(null)
  // where keyboard focus goes when the button that had it is swapped out (scan C-F7)
  const [focusNext, setFocusNext] = useState<'cancel' | 'stopping' | null>(null)
  const active = version.status === 'queued' || version.status === 'running'
  // a cancel that was asked for shows until the render has stopped
  const asked = cancelling || (active && (version.cancel_requested || requested))
  useEffect(() => {
    if (confirming) stopButton.current?.focus()
  }, [confirming])
  useEffect(() => {
    if (focusNext === 'cancel') cancelButton.current?.focus()
    if (focusNext === 'stopping') stoppingText.current?.focus()
    setFocusNext(null)
  }, [focusNext])
  const cancel = async () => {
    setCancelling(true)
    setCancelError(null)
    setFocusNext('stopping')
    try {
      await onCancel()
      setRequested(true)
      setConfirming(false)
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : 'The render could not be cancelled.')
      setConfirming(false)
      setFocusNext('cancel')
    } finally {
      setCancelling(false)
    }
  }
  const cameras = version.progress?.cameras ?? []
  const steps = stageSteps(version.stage, version.status)

  return (
    <section className="rprogress" aria-labelledby="rprogress-title">
      <h2 id="rprogress-title" className="rprogress__title">
        {version.status === 'queued'
          ? 'Waiting to start'
          : version.status === 'running'
            ? `Rendering: ${version.stage_label?.toLowerCase() ?? 'starting'}`
            : version.status === 'cancelled'
              ? 'Cancelled'
              : 'The render stopped'}
      </h2>
      {waitingText && <p className="rprogress__note">{waitingText}</p>}
      {lost && active && (
        <div className="rprogress__cancel">
          <p className="rprogress__error" role="status">
            Lost connection with the server: what is shown here is from before it was lost.
          </p>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onReconnect}>
            Reconnect
          </button>
        </div>
      )}
      {active && !lost && (
        <div className="rprogress__cancel">
          {asked ? (
            <p ref={stoppingText} className="rprogress__note" role="status" tabIndex={-1}>
              Stopping the render…
            </p>
          ) : confirming ? (
            <>
              <span id={`rprogress-ask-${version.uuid}`} className="rprogress__note">
                Stop this render? What it has done so far is lost.
              </span>
              <button
                ref={stopButton}
                type="button"
                className="btn btn--primary btn--sm"
                aria-describedby={`rprogress-ask-${version.uuid}`}
                onClick={() => void cancel()}
              >
                Stop render
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => {
                  setConfirming(false)
                  setFocusNext('cancel')
                }}
              >
                Keep rendering
              </button>
            </>
          ) : (
            <button ref={cancelButton} type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirming(true)}>
              Cancel render
            </button>
          )}
          {cancelError && (
            <p className="rprogress__error" role="alert">
              {cancelError}
            </p>
          )}
        </div>
      )}
      <ol className="rprogress__steps">
        {steps.map((s) => (
          <li key={s.key} className={`rprogress__step rprogress__step--${s.state}`}>
            <span className="rprogress__mark" aria-hidden="true">{STEP_MARK[s.state]}</span> {s.label}
            <span className="sr-only">: {STEP_WORD[s.state]}</span>
          </li>
        ))}
      </ol>
      {cameras.length > 0 && (
        <ul className="rprogress__cams" aria-label="Detection per camera">
          {cameras.map((c) => {
            const share = cameraShare(c)
            const name = cameraName(c, recordings)
            return (
              <li key={c.slot} className={`rprogress__cam rprogress__cam--${c.state}`}>
                <span className="rprogress__camname">{name}</span>
                <span className="rprogress__camtext">{cameraText(c, !active)}</span>
                {share !== null && (
                  <progress className="rprogress__bar" max={1} value={share} aria-label={`${name} detection`}>
                    {Math.round(share * 100)}%
                  </progress>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
