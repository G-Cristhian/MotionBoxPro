import { useLayoutEffect, type RefObject } from 'react'

/** Whether a box that scrolls sideways has more to its right than it shows (1 px of slack for rounding). */
export function hasMoreRight(scrollLeft: number, clientWidth: number, scrollWidth: number): boolean {
  return scrollLeft + clientWidth < scrollWidth - 1
}

/**
 * Marks a box that scrolls sideways with `data-more-right` while part of it is hidden to the right, so CSS can fade
 * its right edge (global.css) and a reader can see the table goes on, on a phone (motion page review, 2026-11-30).
 * Checked on scroll and whenever the box or what is inside it changes size.
 */
export function useScrollFade(ref: RefObject<HTMLElement | null>, ready = true) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!ready || !el) return
    const set = () => el.toggleAttribute('data-more-right', hasMoreRight(el.scrollLeft, el.clientWidth, el.scrollWidth))
    set()
    el.addEventListener('scroll', set, { passive: true })
    const observer = new ResizeObserver(set)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => {
      el.removeEventListener('scroll', set)
      observer.disconnect()
    }
  }, [ref, ready])
}
