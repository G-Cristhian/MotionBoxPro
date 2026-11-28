import type { ApiMotionVersion } from '@/lib/motions'
import { describe, normalise, otherSmoother, SMOOTHER_LABEL } from './renderSettings'
import './renderPanels.css'

/**
 * The settings a finished render was made with (SPEC-wave2.md item 3, done check 3), beside its results, and
 * "Rerun with <the other smoother>" (item 4, done check 7): a new render with the same settings and pose model
 * but the other smoother. It is a full render, a few minutes for a short take.
 */
export function RenderSettingsSummary({
  version,
  versions,
  cameraNames,
  onRerun,
  rerunDisabled = false,
  rerunning = false,
}: {
  version: ApiMotionVersion
  versions: ApiMotionVersion[]
  cameraNames: string[]
  /** starts the rerun; left out where a rerun can't start */
  onRerun?: () => void
  /** a render of the motion is already waiting or running */
  rerunDisabled?: boolean
  rerunning?: boolean
}) {
  if (version.source !== 'pipeline') return null
  const settings = normalise(version.settings)
  const source = settings.calibration_from ? versions.find((v) => v.uuid === settings.calibration_from) : null
  const lines = describe(settings, cameraNames, source ? `version ${source.number}` : null)
  const other = SMOOTHER_LABEL[otherSmoother(settings.smoother)]

  return (
    <section className="panel" aria-label="Render settings" style={{ marginTop: 16 }}>
      <p className="eyebrow">Render settings</p>
      <ul className="rsettings__summary">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {onRerun && version.status === 'done' && (
        <>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            style={{ marginTop: 10 }}
            disabled={rerunDisabled || rerunning}
            onClick={onRerun}
          >
            {rerunning ? 'Starting…' : `Rerun with ${other}`}
          </button>
          {rerunDisabled && (
            <p className="rsettings__hint">A render of this motion is waiting or running; rerun once it has finished.</p>
          )}
        </>
      )}
    </section>
  )
}
