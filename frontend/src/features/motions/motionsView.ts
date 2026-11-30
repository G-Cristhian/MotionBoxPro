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

/** The grid or list view the user last picked on this browser; grid the first time. Each page has its own key. */
export function loadView(key: string = VIEW_KEY): ViewMode {
  try {
    return localStorage.getItem(key) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function saveView(view: ViewMode, key: string = VIEW_KEY): void {
  try {
    localStorage.setItem(key, view)
  } catch {
    // private mode or storage full: the choice lasts for this visit only
  }
}

const byName = (a: Motion, b: Motion) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
const time = (iso?: string) => (iso ? new Date(iso).getTime() : 0)

export type SortDir = 'asc' | 'desc'

/** Each field's usual order, used when one is picked: Name A–Z, the dates newest first, Status in the filter's order. */
export const DEFAULT_DIR: Record<SortKey, SortDir> = { name: 'asc', updated: 'desc', created: 'desc', status: 'asc' }

/**
 * The motions in the chosen order. Ascending is Name A–Z, the dates oldest first, Status in the filter's order
 * (Draft, Queued, Running, Done, Failed, Cancelled, unknown statuses last); descending turns that round.
 * Without `dir`, each field's usual order (DEFAULT_DIR). Ties go by name, A–Z either way.
 */
export function sortMotions(motions: Motion[], key: SortKey, dir: SortDir = DEFAULT_DIR[key]): Motion[] {
  const rank = (s: string) => {
    const i = STATUS_FILTERS.indexOf(s)
    return i === -1 ? STATUS_FILTERS.length : i
  }
  const ascending: Record<SortKey, (a: Motion, b: Motion) => number> = {
    name: byName,
    updated: (a, b) => time(a.lastEdited) - time(b.lastEdited),
    created: (a, b) => time(a.createdAt) - time(b.createdAt),
    status: (a, b) => rank(a.status) - rank(b.status),
  }
  const sign = dir === 'asc' ? 1 : -1

  return [...motions].sort((a, b) => sign * ascending[key](a, b) || byName(a, b))
}

/** How many of the motions have each status, for the status filter's counts ('' is all of them). */
export function statusCounts(motions: Motion[]): Record<string, number> {
  const counts: Record<string, number> = { '': motions.length }
  for (const m of motions) counts[m.status] = (counts[m.status] ?? 0) + 1

  return counts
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
