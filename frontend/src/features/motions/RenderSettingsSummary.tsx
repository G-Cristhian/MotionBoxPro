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
  cameraNames,
  currentHeight = null,
  onRerun,
  rerunDisabled = false,
  rerunning = false,
}: {
  version: ApiMotionVersion
  cameraNames: string[]
  /** the height the next render would use, m; the rerun says so when it differs from this render's */
  currentHeight?: number | null
  /** starts the rerun; left out where a rerun can't start */
  onRerun?: () => void
  /** a render of the motion is already waiting or running */
  rerunDisabled?: boolean
  rerunning?: boolean
}) {
  if (version.source !== 'pipeline') return null
  const settings = normalise(version.settings)
  const lines = describe(settings, cameraNames)
  if (version.height_m !== null) lines.push(`Performer height: ${version.height_m.toFixed(2)} m`)
  const heightChanged =
    currentHeight !== null && version.height_m !== null && Math.abs(currentHeight - version.height_m) > 0.005
  const other = SMOOTHER_LABEL[otherSmoother(settings.smoother)]

  return (
    <section className="tcard" aria-labelledby={`made-with-${version.uuid}`}>
      <h2 id={`made-with-${version.uuid}`} className="tcard__title">
        Version {version.number} was made with
      </h2>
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
          {heightChanged && (
            <p className="rsettings__hint">
              The rerun uses the height set now, {currentHeight?.toFixed(2)} m, not this render's {version.height_m?.toFixed(2)} m.
            </p>
          )}
          {rerunDisabled && (
            <p className="rsettings__hint">A render of this motion is waiting or running; rerun once it has finished.</p>
          )}
        </>
      )}
    </section>
  )
}
