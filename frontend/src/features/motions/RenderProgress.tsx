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
}: {
  version: ApiMotionVersion
  recordings: ApiMotionRecording[]
  /** what to say while it waits for a render slot, if it does */
  waitingText: string | null
}) {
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
      <ol className="rprogress__steps">
        {steps.map((s) => (
          <li key={s.key} className={`rprogress__step rprogress__step--${s.state}`}>
            <span aria-hidden="true">{STEP_MARK[s.state]}</span> {s.label}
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
                <span className="rprogress__camtext">{cameraText(c)}</span>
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
