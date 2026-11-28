import { useEffect, useRef, useState } from 'react'
import type { ApiMotionRecording, ApiMotionVersion } from '@/lib/motions'
import { cameraShare, cameraText, stageSteps } from './renderProgress'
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
}: {
  version: ApiMotionVersion
  recordings: ApiMotionRecording[]
  /** what to say while it waits for a render slot, if it does */
  waitingText: string | null
  /** stops the render; rejects with a message when the server refused */
  onCancel: () => Promise<void>
}) {
  // Cancel asks once more inline, since the work done so far is lost
  const [confirming, setConfirming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const stopButton = useRef<HTMLButtonElement>(null)
  const active = version.status === 'queued' || version.status === 'running'
  // a cancel that was asked for shows until the render has stopped
  const asked = cancelling || (active && version.cancel_requested)
  useEffect(() => {
    if (confirming) stopButton.current?.focus()
  }, [confirming])
  const cancel = async () => {
    setCancelling(true)
    setCancelError(null)
    try {
      await onCancel()
      setConfirming(false)
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : 'The render could not be cancelled.')
    } finally {
      setCancelling(false)
    }
  }
  const cameras = version.progress?.cameras ?? []
  const steps = stageSteps(version.stage, version.status)
  const nameOf = (slot: number, file: string) => {
    const rec = recordings.find((r) => r.camera_slot === slot)
    return `Cam ${slot + 1} · ${rec?.name || file}`
  }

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
      {active && (
        <div className="rprogress__cancel">
          {asked ? (
            <p className="rprogress__note" role="status">
              Stopping the render…
            </p>
          ) : confirming ? (
            <>
              <span className="rprogress__note">Stop this render? What it has done so far is lost.</span>
              <button ref={stopButton} type="button" className="btn btn--primary btn--sm" onClick={() => void cancel()}>
                Stop render
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirming(false)}>
                Keep rendering
              </button>
            </>
          ) : (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirming(true)}>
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
            const name = nameOf(c.slot, c.name)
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
