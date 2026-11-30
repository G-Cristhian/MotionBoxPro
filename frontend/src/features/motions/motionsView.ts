import type { Motion } from '@/types'

/**
 * The statuses the filter offers, in the order the dropdown lists them ('' is "All statuses"). The same as
 * MOTION_STATUS_LABEL's keys (lib/motions.ts), listed here so the unit tests can load this file on its own.
 */
export const STATUS_FILTERS = ['draft', 'queued', 'running', 'done', 'failed', 'cancelled']

export type SortKey = 'name' | 'updated' | 'created' | 'status'

export const SORT_LABEL: Record<SortKey, string> = {
  name: 'Name',
  updated: 'Last updated',
  created: 'Date created',
  status: 'Status',
}

export type ViewMode = 'grid' | 'list'

const VIEW_KEY = 'motionboxpro.motionsView'

/** The grid or list view the user last picked on this browser; grid the first time. */
export function loadView(): ViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function saveView(view: ViewMode): void {
  try {
    localStorage.setItem(VIEW_KEY, view)
  } catch {
    // private mode or storage full: the choice lasts for this visit only
  }
}

const byName = (a: Motion, b: Motion) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
const time = (iso?: string) => (iso ? new Date(iso).getTime() : 0)

/**
 * The motions in the chosen order: Name A–Z; Last updated and Date created newest first; Status in the
 * filter's order (Draft, Queued, Running, Done, Failed, Cancelled), unknown statuses last. Ties go by name.
 */
export function sortMotions(motions: Motion[], key: SortKey): Motion[] {
  const rank = (s: string) => {
    const i = STATUS_FILTERS.indexOf(s)
    return i === -1 ? STATUS_FILTERS.length : i
  }
  const compare: Record<SortKey, (a: Motion, b: Motion) => number> = {
    name: byName,
    updated: (a, b) => time(b.lastEdited) - time(a.lastEdited) || byName(a, b),
    created: (a, b) => time(b.createdAt) - time(a.createdAt) || byName(a, b),
    status: (a, b) => rank(a.status) - rank(b.status) || byName(a, b),
  }

  return [...motions].sort(compare[key])
}

/** The motions with the status (all of them for '') whose name contains the search text, any case. */
export function filterMotions(motions: Motion[], status: string, search: string): Motion[] {
  const text = search.trim().toLowerCase()

  return motions.filter((m) => (!status || m.status === status) && (!text || m.name.toLowerCase().includes(text)))
}

/** "13 motions", or "3 of 13 motions" while a filter or search hides some. */
export function countText(shown: number, total: number): string {
  const noun = total === 1 ? 'motion' : 'motions'

  return shown === total ? `${total} ${noun}` : `${shown} of ${total} ${noun}`
}
