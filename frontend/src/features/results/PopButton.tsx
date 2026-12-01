import { useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useOutsideClick } from '@/components/ui/outsidePress'
import '@/components/ui/popout.css'

/**
 * An icon button that opens a small panel beside it (the viewer's settings, the player's keys). A whole click
 * outside or Escape closes it and puts focus back on the button (outsidePress.ts). The panel is a plain region,
 * not a menu, so it can hold checkboxes and text.
 */
export function PopButton({
  label,
  icon,
  className,
  panelClassName = '',
  children,
}: {
  /** the button's name for screen readers, and its tooltip */
  label: string
  icon: ReactNode
  className: string
  panelClassName?: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  useOutsideClick([wrap], () => setOpen(false), open, button)

  return (
    <div className="popbtn" ref={wrap}>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        {icon}
      </button>
      <div id={panelId} className={`popbtn__panel pop-menu ${panelClassName}`} role="region" aria-label={label} hidden={!open}>
        {children}
      </div>
    </div>
  )
}
