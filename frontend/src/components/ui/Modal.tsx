import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from './Icons'
import './Modal.css'
import './popout.css'

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/**
 * Where every dialog is drawn: a box at the end of <body>, outside the app, so the app can be made
 * inert while a dialog is open without making the dialog inert too. Made once and kept.
 */
function modalRoot(): HTMLElement {
  let root = document.getElementById('modal-root')
  if (!root) {
    root = document.createElement('div')
    root.id = 'modal-root'
    document.body.appendChild(root)
  }
  return root
}

/**
 * True while a dialog is open. Page-wide shortcuts and triggers check it, so they don't act behind a dialog.
 * Looks only in #modal-root: the phone menu sheet in TopNav is always on the page with role="dialog".
 */
export function isDialogOpen(): boolean {
  return document.getElementById('modal-root')?.querySelector('[role="dialog"]') != null
}

export function Modal({
  title,
  subtitle,
  onClose,
  wide = false,
  icon,
  tone,
  closeDisabled = false,
  children,
}: {
  title: string
  subtitle?: string
  onClose: () => void
  /** A wider box, for content like a grid of previews */
  wide?: boolean
  /**
   * The popout look (popout.css): this icon beside the title in a tinted header, with a close button. Without it
   * the dialog keeps the plain look, so only the dialogs that opt in change.
   */
  icon?: ReactNode
  /** with `icon`: a pink header, for a delete */
  tone?: 'danger'
  /**
   * While the dialog is busy (an upload, a check, a save its Cancel waits for): the header close button is off and
   * Escape and the backdrop do nothing, so the dialog can't be closed some other way than its own buttons allow
   */
  closeDisabled?: boolean
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  // whether the current press started on the backdrop itself
  const backdropDown = useRef(false)
  // and whether it was released there
  const backdropUp = useRef(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !closeDisabled && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, closeDisabled])

  // Moves focus into the dialog when it opens. The dialog box itself takes it, not its first control,
  // because some content arrives after it opens (a loading line becomes a form), so the first control
  // isn't known yet. A field that asked for focus itself (autoFocus) keeps it.
  //
  // On close, focus goes back to whatever had it when the dialog opened, usually the button that opened
  // it. That is read during the first render, before an autoFocus field inside moves focus. It goes back
  // only once the dialog has left the page (StrictMode's practice unmount leaves it there), only if focus
  // was in the dialog or dropped to the page, and only if the opener is still on the page.
  //
  // While it is open, everything else on the page is inert (issue #182, as the phone menu does with
  // D-087): no focus, clicks or screen-reader reading behind it. Only what this dialog made inert is
  // released when it closes, so an element that was already inert stays so.
  const [opener] = useState(() => document.activeElement as HTMLElement | null)
  useEffect(() => {
    const dialog = dialogRef.current
    const root = modalRoot()
    const behind = Array.from(document.body.children).filter((el) => el !== root && !el.hasAttribute('inert'))
    behind.forEach((el) => el.setAttribute('inert', ''))
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus()
    return () => {
      // first, so the opener can take focus again
      behind.forEach((el) => el.removeAttribute('inert'))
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

  return createPortal(
    // the backdrop closes the dialog only on a whole click on it: pressed and released there (outsidePress.ts),
    // so a press inside the dialog dragged out onto the backdrop keeps it open
    <div
      className="modal__backdrop"
      onPointerDown={(e) => {
        backdropDown.current = e.target === e.currentTarget
        backdropUp.current = false
      }}
      // the release must land on the backdrop too: a press there dragged onto the dialog keeps it open (scan 3, A-F2)
      onPointerUp={(e) => {
        backdropUp.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        const whole = backdropDown.current && backdropUp.current && e.target === e.currentTarget
        backdropDown.current = false
        backdropUp.current = false
        if (whole && !closeDisabled) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className={['modal', wide && 'modal--wide', icon && 'modal--pop'].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {icon ? (
          <>
            <header className={tone === 'danger' ? 'pop__head pop__head--danger' : 'pop__head'}>
              <span className="pop__icon">{icon}</span>
              <div className="pop__titles">
                <h2>{title}</h2>
                {subtitle && <p className="pop__sub">{subtitle}</p>}
              </div>
              <button type="button" className="pop__close" aria-label="Close" onClick={onClose} disabled={closeDisabled}>
                <CloseIcon size={16} />
              </button>
            </header>
            <div className="pop__body">{children}</div>
          </>
        ) : (
          <>
            <h2>{title}</h2>
            {subtitle && <p className="modal__sub">{subtitle}</p>}
            {children}
          </>
        )}
      </div>
    </div>,
    modalRoot(),
  )
}
