import { useEffect, useRef, type RefObject } from 'react'

// Closing a dialog or menu by clicking outside it counts only a whole click outside: the press and the
// release both outside. Gianni, 2026-11-29: "You shouldn't be able to click inside of the page and then
// release outside of the page and it clicks out. You need to click down on the outside and then lift up on
// the mouse click. Same thing for the menus. A click needs to see the down press, and only activate on the
// up release." Browsers send the click to the closest element holding both ends, so a press inside a dialog
// released on its backdrop used to count as a click on the backdrop.

/** True when a press that started at `down` and ended at `up` is a whole click outside every element in `inside`. */
export function isOutsideClick(down: EventTarget | null, up: EventTarget | null, inside: (Element | null)[]): boolean {
  const within = (t: EventTarget | null) => t instanceof Node && inside.some((el) => el?.contains(t))
  return down !== null && up !== null && !within(down) && !within(up)
}

/**
 * Calls `onOutside` after a press and release that both land outside the given elements (a menu and the
 * button that opens it), while `active`. A press inside that is dragged out, or a press outside dragged in,
 * does nothing.
 */
export function useOutsideClick(refs: RefObject<Element | null>[], onOutside: () => void, active: boolean) {
  const latest = useRef(onOutside)
  latest.current = onOutside
  useEffect(() => {
    if (!active) return
    let down: EventTarget | null = null
    const onDown = (e: PointerEvent) => {
      down = e.target
    }
    const onUp = (e: PointerEvent) => {
      if (isOutsideClick(down, e.target, refs.map((r) => r.current))) latest.current()
      down = null
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('pointerup', onUp, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('pointerup', onUp, true)
    }
    // the refs are stable objects; onOutside is read through `latest`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
}
