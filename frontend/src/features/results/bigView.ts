import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

/**
 * Big view of the capture quality card (local build for the 1 December demo, Gianni 2026-11-30: "The tab to see
 * all of the information is way too small"). Turning it on hides the 3D drawing (its play bar stays) and the side
 * panel, and asks the browser to show the left column full screen, the way a video player does. The browser's own
 * Escape then leaves it. Where full screen is refused or not offered, the same layout stays inside the page and
 * Escape or the button leaves it.
 *
 * `available` is false while there is no quality card (no finished version): Big view then turns itself off,
 * so its button can never be left behind out of reach.
 */
export function useBigView(target: RefObject<HTMLElement | null>, available: boolean) {
  const [big, setBig] = useState(false)
  // the column went full screen this time (as opposed to the in-page layout)
  const wasFullscreen = useRef(false)

  const leave = useCallback(() => {
    const el = target.current
    if (el && typeof document !== 'undefined' && document.fullscreenElement === el) {
      // fullscreenchange below turns Big view off once the browser has left full screen
      document.exitFullscreen().catch(() => {
        wasFullscreen.current = false
        setBig(false)
      })
      return
    }
    wasFullscreen.current = false
    setBig(false)
  }, [target])

  const toggle = useCallback(() => {
    if (big) {
      leave()
      return
    }
    setBig(true)
    const el = target.current
    if (!el || typeof el.requestFullscreen !== 'function') return
    el.requestFullscreen({ navigationUI: 'hide' }).then(
      () => {
        wasFullscreen.current = true
      },
      // refused (a browser setting, an iframe without permission): keep the in-page layout
      () => {
        wasFullscreen.current = false
      },
    )
  }, [big, leave, target])

  // the browser left full screen (its Escape, F11, another window): Big view ends with it
  useEffect(() => {
    const onChange = () => {
      if (wasFullscreen.current && document.fullscreenElement !== target.current) {
        wasFullscreen.current = false
        setBig(false)
      }
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [target])

  // in-page Big view: Escape leaves it, unless something else used that Escape (a menu, a dialog, a text field)
  useEffect(() => {
    if (!big) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // only one that is showing: the site's phone menu sheet, for one, stays on the page with visibility: hidden
      const open = document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]')
      const t = e.target as HTMLElement | null
      const leaves = escapeLeavesBigView({
        key: e.key,
        defaultPrevented: e.defaultPrevented,
        fullscreen: document.fullscreenElement !== null,
        popupShowing: [...open].some(showing),
        targetTag: t?.tagName ?? '',
        targetEditable: t?.isContentEditable ?? false,
      })
      if (leaves) leave()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [big, leave])

  // no quality card any more (a rerun started, the version went away): leave Big view
  useEffect(() => {
    if (big && !available) leave()
  }, [big, available, leave])

  // leaving the page while full screen gives the screen back
  useEffect(() => {
    const el = target.current
    return () => {
      if (el && document.fullscreenElement === el) void document.exitFullscreen().catch(() => {})
    }
  }, [target])

  return { big, toggle }
}

/** drawn and seen: not display: none, not visibility: hidden, not fully transparent */
function showing(el: HTMLElement): boolean {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const style = getComputedStyle(el)
  return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.opacity !== '0'
}

/**
 * Whether an Escape press leaves the in-page Big view. Not when full screen (the browser's own Escape leaves
 * that), not when something else took it (a menu or dialog showing, a text field, a handler that called
 * preventDefault).
 */
export function escapeLeavesBigView(press: {
  key: string
  defaultPrevented: boolean
  fullscreen: boolean
  popupShowing: boolean
  targetTag: string
  targetEditable: boolean
}): boolean {
  if (press.key !== 'Escape' || press.defaultPrevented || press.fullscreen || press.popupShowing) return false
  return !press.targetEditable && !['INPUT', 'TEXTAREA', 'SELECT'].includes(press.targetTag.toUpperCase())
}

/** The camera shown alone (Enlarge), or null for all of them: one no longer in the file shows them all again. */
export function cameraShownAlone(cameraIds: readonly string[], enlarged: string | null): string | null {
  return enlarged !== null && cameraIds.includes(enlarged) ? enlarged : null
}

/** Enlarge on a camera: the same camera again goes back to all of them; another camera takes its place. */
export function nextEnlarged(current: string | null, pressed: string): string | null {
  return current === pressed ? null : pressed
}
