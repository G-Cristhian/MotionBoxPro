import { useEffect, useRef, useState, type ReactNode } from 'react'
import './Modal.css'

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

export function Modal({
  title,
  subtitle,
  onClose,
  wide = false,
  children,
}: {
  title: string
  subtitle?: string
  onClose: () => void
  /** A wider box, for content like a grid of previews */
  wide?: boolean
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Moves focus into the dialog when it opens. The dialog box itself takes it, not its first control,
  // because some content arrives after it opens (a loading line becomes a form), so the first control
  // isn't known yet. A field that asked for focus itself (autoFocus) keeps it.
  //
  // On close, focus goes back to whatever had it when the dialog opened, usually the button that opened
  // it. That is read during the first render, before an autoFocus field inside moves focus. It goes back
  // only once the dialog has left the page (StrictMode's practice unmount leaves it there), only if focus
  // was in the dialog or dropped to the page, and only if the opener is still on the page.
  const [opener] = useState(() => document.activeElement as HTMLElement | null)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus()
    return () => {
      if (!dialog || dialog.isConnected) return
      const active = document.activeElement
      const focusWasOurs = !active || active === document.body || dialog.contains(active)
      if (focusWasOurs && opener && opener !== document.body && opener.isConnected) opener.focus()
    }
  }, [opener])

  // Keeps Tab and Shift+Tab inside the dialog. The list is read on each press because the
  // content changes while it is open (a loading line becomes a form, a choice adds fields).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.getClientRects().length > 0,
      )
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement as HTMLElement | null
      // From outside, or from the dialog box itself (where Shift+Tab would leave it), go to an end
      if (!active || active === dialog || !dialog.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="modal__backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className={wide ? 'modal modal--wide' : 'modal'}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h2>{title}</h2>
        {subtitle && <p className="modal__sub">{subtitle}</p>}
        {children}
      </div>
    </div>
  )
}
