import { useLayoutEffect, type RefObject } from 'react'

/**
 * Sets `--fit-top` on the element: how far its top is from the top of the page, in px. CSS sizes the element to the
 * rest of the window with it (`height: calc(100dvh - var(--fit-top))`), so a page whose columns scroll inside
 * themselves fits one screen (tab mock-ups follow-up, 2026-11-30: "minimize scrolling"). Measured, not assumed: the
 * top nav and the header bar above it change height with the text size setting and when the bar wraps.
 * `ready`: the element is on the page (pages that show a loading state first pass false until it is).
 */
export function useFitToWindow(ref: RefObject<HTMLElement | null>, ready = true) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!ready || !el) return
    const set = () => {
      const top = Math.round(el.getBoundingClientRect().top + window.scrollY)
      el.style.setProperty('--fit-top', `${top}px`)
    }
    set()
    // what sits above it can change height without the window changing size (the header bar wrapping, text size)
    const observer = new ResizeObserver(set)
    if (el.previousElementSibling) observer.observe(el.previousElementSibling)
    observer.observe(document.body)
    window.addEventListener('resize', set)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', set)
    }
  }, [ref, ready])
}
