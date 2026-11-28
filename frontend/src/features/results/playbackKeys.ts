// The results view's playback keys (SPEC "Decided", 10 November 2026; the notebook's
// shortcut-conventions, "Media playback"). They are single keys, so they work only while the
// viewer has focus (WCAG 2.2 success criterion 2.1.4); the page wires them to the viewer region.

export type PlaybackAction =
  | { kind: 'toggle' }
  | { kind: 'jump'; seconds: number }
  | { kind: 'step'; frames: number }
  /** a key the player owns but that does nothing now (a held K or Space): kept from the browser */
  | { kind: 'swallow' }

/** What the key was pressed on: a button (which handles Space itself), the time bar, or anything else. */
export type KeyTarget = 'button' | 'range' | 'other'

export interface KeyPress {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  /** the key is held down and the browser is repeating it */
  repeat: boolean
}

/** The action for this key press, or null to leave the key to the browser. */
export function playbackKey(press: KeyPress, target: KeyTarget): PlaybackAction | null {
  // Ctrl, Cmd and Alt combinations belong to the browser and the system
  if (press.ctrlKey || press.metaKey || press.altKey) return null
  // a held K or Space would flicker between play and pause, so only the first press counts; the
  // repeats are still kept from the browser (Space would scroll the page), except on a button
  if (press.repeat && (press.key === 'k' || press.key === 'K')) return { kind: 'swallow' }
  if (press.repeat && press.key === ' ') return target === 'button' ? null : { kind: 'swallow' }

  switch (press.key) {
    case 'k':
    case 'K':
      return { kind: 'toggle' }
    case ' ':
      // a focused button already presses itself on Space
      return target === 'button' ? null : { kind: 'toggle' }
    case 'j':
    case 'J':
      return { kind: 'jump', seconds: -10 }
    case 'l':
    case 'L':
      return { kind: 'jump', seconds: 10 }
    case ',':
      return { kind: 'step', frames: -1 }
    case '.':
      return { kind: 'step', frames: 1 }
    case 'ArrowLeft':
    case 'ArrowDown':
      return target === 'range' ? { kind: 'jump', seconds: -5 } : null
    case 'ArrowRight':
    case 'ArrowUp':
      return target === 'range' ? { kind: 'jump', seconds: 5 } : null
    default:
      return null
  }
}
