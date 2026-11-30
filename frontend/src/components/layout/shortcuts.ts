// Every keyboard shortcut the site has, for the help (?) button in the top bar. Gianni, 2026-11-29: "The help
// button ... has only one keyboard shortcut and it is meaningless. It is only for the streaming page even though
// we aren't on the streaming page." The group for the page you are on comes first and is marked as such.
// Keep this in step with the handlers: StreamingPage.tsx (R), results/playbackKeys.ts (the take player, also
// used by playground/PlaygroundPage.tsx),
// results/panel.ts moveCursor and QualityPanel.tsx (the joint quality chart),
// components/ui/Modal.tsx and TopNav.tsx (Escape).

export interface Shortcut {
  keys: string
  does: string
}

export interface ShortcutGroup {
  id: 'streaming' | 'player' | 'chart' | 'everywhere'
  title: string
  /** when the keys work, in a few words */
  when?: string
  shortcuts: Shortcut[]
  /** true when this group belongs to the page open now */
  here: boolean
}

const GROUPS: Omit<ShortcutGroup, 'here'>[] = [
  {
    id: 'streaming',
    title: 'Streaming page',
    when: 'when one-letter shortcuts are on in Settings',
    shortcuts: [{ keys: 'R', does: 'Start or stop a take' }],
  },
  {
    id: 'player',
    title: 'Take player',
    when: 'on a motion page or the Playground, while the player has focus',
    shortcuts: [
      { keys: 'K or Space', does: 'Play or pause' },
      { keys: 'J / L', does: 'Back or forward 10 seconds' },
      { keys: ', / .', does: 'One frame back or forward' },
      { keys: 'Arrow keys', does: 'On the time bar: 5 seconds back or forward' },
    ],
  },
  {
    id: 'chart',
    title: 'Joint quality chart',
    when: 'on a motion page, "Show joints", while the chart has focus',
    shortcuts: [
      { keys: 'Left / Right arrow', does: 'Move the cursor one frame' },
      { keys: 'Up / Down arrow', does: 'Move to the joint above or below' },
      { keys: 'Page Up / Page Down', does: 'Move the cursor one second' },
      { keys: 'Home / End', does: 'Start or end of the take' },
      { keys: 'Enter', does: 'Jump the player to the cursor' },
    ],
  },
  {
    id: 'everywhere',
    title: 'Everywhere',
    shortcuts: [
      { keys: 'Tab / Shift+Tab', does: 'Move to the next or previous control' },
      { keys: 'Escape', does: 'Close a dialog or menu, or leave Select mode on the Recordings page' },
    ],
  },
]

/** Which group, if any, belongs to the page at `pathname` */
function groupFor(pathname: string): ShortcutGroup['id'] | null {
  if (pathname === '/streaming' || pathname.startsWith('/streaming/')) return 'streaming'
  // a motion page or a version's results page has the take player
  if (/^\/motions\/[^/]+/.test(pathname)) return 'player'
  // the playground plays takes with the same player
  if (pathname === '/playground' || pathname.startsWith('/playground/')) return 'player'
  return null
}

/** Every group, the one for the page at `pathname` first, then the others in their usual order. */
export function shortcutGroups(pathname: string): ShortcutGroup[] {
  const here = groupFor(pathname)
  const groups = GROUPS.map((g) => ({ ...g, here: g.id === here }))
  return [...groups.filter((g) => g.here), ...groups.filter((g) => !g.here)]
}
