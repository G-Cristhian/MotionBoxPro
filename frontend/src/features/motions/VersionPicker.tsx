import { useRef, useState } from 'react'
import { POSE_LABEL, SOURCE_LABEL, type ApiMotionVersion } from '@/lib/motions'
import { CheckIcon, ChevronDownIcon, PlusIcon } from '@/components/ui/Icons'
import { useOutsideClick } from '@/components/ui/outsidePress'
import '@/components/ui/popout.css'
import './versions.css'

/**
 * "v2 · Pipeline · MediaPipe", with the status when the version is not finished yet ("waiting" while it
 * waits for a render slot). While the page has lost its connection to the server, a queued or running
 * version shows "Lost connection" instead.
 */
function versionName(v: ApiMotionVersion, lost: boolean) {
  const pose = v.source === 'pipeline' && POSE_LABEL[v.pose_model] ? ` · ${POSE_LABEL[v.pose_model]}` : ''

  return `v${v.number} · ${SOURCE_LABEL[v.source] ?? v.source}${pose}${versionStatus(v, lost)}`
}

function versionStatus(v: ApiMotionVersion, lost: boolean) {
  if (lost && (v.status === 'queued' || v.status === 'running')) return ' · Lost connection'
  if (v.status === 'done') return ''
  if (v.queue_position) return ' · waiting'

  return ` · ${v.status}`
}

/**
 * The version the motion page shows. Its button opens the list to pick another one, or to
 * start a new version: that takes you to the processing settings, where the pose model is chosen.
 */
export function VersionPicker({
  versions,
  current,
  lost,
  onSelect,
  onNewVersion,
}: {
  versions: ApiMotionVersion[]
  current: ApiMotionVersion | null
  /** the page lost its connection to the server while a render was running */
  lost: boolean
  onSelect: (uuid: string) => void
  /** shows the processing settings; nothing is rendered until Start rendering is pressed there */
  onNewVersion: () => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // a whole click anywhere else (pressed and released outside) closes the list (outsidePress.ts)
  const buttonRef = useRef<HTMLButtonElement>(null)
  useOutsideClick([ref], () => setOpen(false), open, buttonRef)

  return (
    <div className="version" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn--ghost btn--sm version__btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {current ? versionName(current, lost) : 'No version yet'}
        <ChevronDownIcon size={16} />
      </button>

      {/* the pop-out menu look (popout.css), with a tick on the version shown */}
      {open && (
        <div className="pop-menu version__menu" role="menu">
          {versions.map((v) => {
            const shown = v.uuid === current?.uuid

            return (
              <button
                key={v.uuid}
                type="button"
                role="menuitem"
                className="pop-menu__item"
                aria-current={shown}
                data-state={shown ? 'checked' : undefined}
                onClick={() => {
                  onSelect(v.uuid)
                  setOpen(false)
                }}
              >
                <span className="pop-menu__check">{shown && <CheckIcon size={16} />}</span>
                <span className="pop-menu__label">{versionName(v, lost)}</span>
              </button>
            )
          })}
          {versions.length > 0 ? (
            <>
              <div className="pop-menu__sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="pop-menu__item"
                title="Pick the pose model on the left, then press Start rendering"
                onClick={() => {
                  onNewVersion()
                  setOpen(false)
                }}
              >
                <span className="pop-menu__check">
                  <PlusIcon size={16} />
                </span>
                <span className="pop-menu__label">New version</span>
              </button>
            </>
          ) : (
            <p className="version__note">
              Start rendering to save the first result as version 1. After that you can render again, for example with
              another pose model.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
