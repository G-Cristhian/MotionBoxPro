import { useEffect, useState } from 'react'
import { ClockIcon } from '@/components/ui/Icons'
import { Modal } from '@/components/ui/Modal'

interface Props {
  open: boolean
  onClose: () => void
  takeId: string
  duration: number
  cameras: string[]
  initialHeightM?: number
  onProcess: (offsets: Record<string, number>, heightM: number, smoother: string) => Promise<void>
}

export function CameraSyncModal({
  open,
  onClose,
  takeId,
  duration,
  cameras,
  initialHeightM = 1.75,
  onProcess,
}: Props) {
  // Offsets in frames relative to reference camera (cam 0)
  const [offsets, setOffsets] = useState<Record<string, number>>(() => {
    const init: Record<string, number> = {}
    cameras.forEach((cid) => {
      init[cid] = 0
    })
    return init
  })

  const [heightM, setHeightM] = useState(initialHeightM)
  const [smoother, setSmoother] = useState('savgol')
  const [processing, setProcessing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const init: Record<string, number> = {}
    cameras.forEach((cid) => {
      init[cid] = 0
    })
    setOffsets(init)
    setHeightM(initialHeightM)
    setError(null)
  }, [open, takeId, cameras, initialHeightM])

  if (!open) return null

  const handleNudge = (camId: string, delta: number) => {
    setOffsets((prev) => ({
      ...prev,
      [camId]: (prev[camId] || 0) + delta,
    }))
  }

  const handleProcess = async () => {
    setProcessing(true)
    setError(null)
    try {
      await onProcess(offsets, heightM, smoother)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Processing failed')
    } finally {
      setProcessing(false)
    }
  }

  return (
    <Modal
      onClose={onClose}
      title="Adjust Camera Sync & Offsets"
      subtitle={`Take: ${takeId} · Duration: ${duration}s`}
      icon={<ClockIcon size={20} />}
      // while the take is processing, as the footer's Cancel
      closeDisabled={processing}
      // wide, so a camera's five nudge buttons fit on one line
      wide
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <p className="page-sub" style={{ margin: 0 }}>
          Fine-tune the synchronization between camera tracks before running full 3D reconstruction.
          Live camera streams are captured simultaneously; nudge individual camera frames if needed to account for stream latency.
        </p>

        <div className="stack" style={{ gap: 14 }}>
          {cameras.map((cid, idx) => {
            const currentOffset = offsets[cid] || 0
            return (
              <div
                key={cid}
                style={{
                  padding: 14,
                  borderRadius: 'var(--r-md)',
                  border: '1px solid var(--line-card)',
                  // white, so the dialog's soft grey buttons (popout.css) stand out from the card
                  background: 'var(--surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span className="dot dot--live" />
                    <strong>{cid}</strong>
                    {idx === 0 && (
                      <span className="badge badge--suit">Reference Camera</span>
                    )}
                  </div>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>
                    {currentOffset > 0 ? `+${currentOffset}` : currentOffset} frames ({((currentOffset / 30) * 1000).toFixed(0)} ms)
                  </span>
                </div>

                {/* Nudge Buttons */}
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => handleNudge(cid, -5)}
                    aria-label={`Nudge ${cid} back 5 frames`}
                  >
                    -5 frames
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => handleNudge(cid, -1)}
                    aria-label={`Nudge ${cid} back 1 frame`}
                  >
                    -1 frame
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => setOffsets((prev) => ({ ...prev, [cid]: 0 }))}
                    aria-label={`Reset ${cid} offset`}
                  >
                    Reset (0)
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => handleNudge(cid, 1)}
                    aria-label={`Nudge ${cid} forward 1 frame`}
                  >
                    +1 frame
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => handleNudge(cid, 5)}
                    aria-label={`Nudge ${cid} forward 5 frames`}
                  >
                    +5 frames
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <label className="field">
            <span className="field__label">Performer Height (m)</span>
            <input
              type="number"
              className="select"
              step="0.01"
              min="1.0"
              max="2.5"
              value={heightM}
              onChange={(e) => setHeightM(parseFloat(e.target.value) || 1.75)}
            />
          </label>

          <label className="field">
            <span className="field__label">Motion Smoothing</span>
            <select
              className="select"
              value={smoother}
              onChange={(e) => setSmoother(e.target.value)}
            >
              <option value="savgol">Savitzky-Golay (Balanced)</option>
              <option value="butterworth">Butterworth (Low-pass)</option>
              <option value="none">None (Raw 3D Trajectory)</option>
            </select>
          </label>
        </div>

        {error && (
          <div role="alert" style={{ color: 'var(--pink-strong)', fontSize: 13, fontWeight: 600 }}>
            {error}
          </div>
        )}

        {/* the column's own gap already spaces the footer from the content above */}
        <div className="pop__foot" style={{ marginTop: 0 }}>
          <div className="pop__btns">
            <button type="button" className="btn btn--ghost" onClick={onClose} disabled={processing}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={handleProcess}
              disabled={processing}
            >
              {processing ? 'Processing Pipeline…' : 'Apply & Process 3D Motion'}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
