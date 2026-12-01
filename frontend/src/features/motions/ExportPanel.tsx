import { useEffect, useId, useState } from 'react'
import { ExportIcon } from '@/components/ui/Icons'
import {
  downloadVersionExport,
  EXPORT_FORMAT_ID,
  EXPORT_FORMATS,
  versionLabel,
  type ApiMotionVersion,
  type ExportFormat,
} from '@/lib/motions'

interface ExportPanelProps {
  motionUuid: string
  motionName: string
  /** the version the viewer shows; null when the motion has none yet */
  version: ApiMotionVersion | null
  /** the newest finished version, if any: named when the shown one can't be exported */
  latestDone?: ApiMotionVersion | null
  /** the chosen format, kept by the page so it survives switching versions */
  format: ExportFormat
  onFormatChange: (format: ExportFormat) => void
}

function duration(seconds: number) {
  // rounded to tenths before splitting, so 59.97 s reads 1:00.0, not 0:60.0
  const tenths = Math.round(seconds * 10)
  const m = Math.floor(tenths / 600)
  const s = (tenths - m * 600) / 10
  return `${m}:${s.toFixed(1).padStart(4, '0')}`
}

/** Why the chosen version can't be exported, or null when it can. Points to a finished version if there is one. */
function blockedReason(version: ApiMotionVersion | null, latestDone: ApiMotionVersion | null): string | null {
  if (!version) return 'Process the motion first; there is nothing to export yet.'
  if (version.status === 'done') return null
  const reason =
    version.status === 'failed'
      ? `Version ${version.number} failed, so it has nothing to export.`
      : version.status === 'cancelled'
        ? `Version ${version.number} was cancelled, so it has nothing to export.`
        : `Version ${version.number} is still processing. It can be exported once it is done.`
  return latestDone && latestDone.uuid !== version.uuid
    ? `${reason} Version ${latestDone.number} is finished: pick it in the version menu at the top to export it.`
    : reason
}

/**
 * The Export tab: download the version the viewer shows as BVH, JSON or CSV. Shows that version's
 * real frame rate and length, says why the button is off when it is, and reports a failed download.
 */
export function ExportPanel({
  motionUuid,
  motionName,
  version,
  latestDone = null,
  format,
  onFormatChange,
}: ExportPanelProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const reasonId = useId()
  // fixed, so the header's "Export take" button can put focus here (one Export panel per page)
  const formatId = EXPORT_FORMAT_ID
  const blocked = blockedReason(version, latestDone)

  // a message about one version doesn't carry over to another
  useEffect(() => {
    setError(null)
    setSaved(null)
  }, [version?.uuid, version?.status])

  // "330 at 30 fps (0:11.0)", as far as the version knows them (tab mock-ups, 2026-11-30)
  const frames = version
    ? [
        version.frame_count != null ? `${version.frame_count}` : null,
        version.fps != null ? `at ${Math.round(version.fps * 10) / 10} fps` : null,
        version.duration_s != null ? `(${duration(version.duration_s)})` : null,
      ]
        .filter(Boolean)
        .join(' ')
    : ''

  async function onExport() {
    if (!version || blocked) return
    setBusy(true)
    setError(null)
    setSaved(null)
    try {
      setSaved(await downloadVersionExport(motionUuid, motionName, version.number, format))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="stack tcard exportp" style={{ gap: 14 }}>
      <h2 className="tcard__title">Export take</h2>
      <dl className="tcard__rows">
        <div>
          <dt>Take</dt>
          <dd>{motionName}</dd>
        </div>
        {version && (
          <div>
            <dt>Version</dt>
            <dd>{versionLabel(version)}</dd>
          </div>
        )}
        {frames && (
          <div>
            <dt>Frames</dt>
            <dd>{frames}</dd>
          </div>
        )}
      </dl>
      <div className="field">
        <label className="field__label" htmlFor={formatId}>
          Format
        </label>
        <select
          id={formatId}
          className="select"
          value={format}
          onChange={(e) => onFormatChange(e.target.value as ExportFormat)}
        >
          {EXPORT_FORMATS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      <button
        type="button"
        className="btn btn--primary"
        onClick={onExport}
        disabled={blocked !== null || busy}
        aria-describedby={blocked ? reasonId : undefined}
        aria-busy={busy}
      >
        <ExportIcon />
        {busy ? 'Exporting…' : 'Export take'}
      </button>
      {blocked && (
        <p id={reasonId} style={{ color: 'var(--muted)', fontSize: 13 }}>
          {blocked}
        </p>
      )}
      {error && (
        <p role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13 }}>
          The export failed: {error}
        </p>
      )}
      <p role="status" style={{ color: 'var(--muted)', fontSize: 13 }}>
        {saved ? `Saved ${saved}.` : ''}
      </p>
    </div>
  )
}
