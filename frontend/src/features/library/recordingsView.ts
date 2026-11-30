import type { Recording } from '@/types'
import type { SortDir } from '../motions/motionsView'

/**
 * The Recordings page's filter, search, sort and count, as the Motions page has them (motionsView.ts). Kept free of
 * React so the unit tests can load it on its own.
 */

/** '' is every recording; the others say whether a recording is a camera of any motion */
export type PlacementFilter = '' | 'in' | 'out'

export const PLACEMENT_FILTERS: { value: PlacementFilter; label: string; dot: string }[] = [
  { value: '', label: 'All recordings', dot: 'all' },
  { value: 'in', label: 'In a motion', dot: 'done' },
  { value: 'out', label: 'Not in a motion', dot: 'draft' },
]

export type RecordingSortKey = 'name' | 'created' | 'duration' | 'size'

export const RECORDING_SORT_LABEL: Record<RecordingSortKey, string> = {
  name: 'Name',
  created: 'Date uploaded',
  duration: 'Length',
  size: 'File size',
}

/** Each field's usual order: Name A–Z, newest first, longest first, largest first. */
export const RECORDING_DEFAULT_DIR: Record<RecordingSortKey, SortDir> = {
  name: 'asc',
  created: 'desc',
  duration: 'desc',
  size: 'desc',
}

export const RECORDINGS_VIEW_KEY = 'motionboxpro.recordingsView'

const byName = (a: Recording, b: Recording) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
const time = (iso?: string) => (iso ? new Date(iso).getTime() : 0)

/** The recordings in the chosen order; unknown lengths and sizes count as 0. Ties go by name, A–Z either way. */
export function sortRecordings(
  recordings: Recording[],
  key: RecordingSortKey,
  dir: SortDir = RECORDING_DEFAULT_DIR[key],
): Recording[] {
  const ascending: Record<RecordingSortKey, (a: Recording, b: Recording) => number> = {
    name: byName,
    created: (a, b) => time(a.createdAt) - time(b.createdAt),
    duration: (a, b) => (a.durationS ?? 0) - (b.durationS ?? 0),
    size: (a, b) => (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0),
  }
  const sign = dir === 'asc' ? 1 : -1

  return [...recordings].sort((a, b) => sign * ascending[key](a, b) || byName(a, b))
}

/** The recordings in the placement (all for '') whose name contains the search text, any case. */
export function filterRecordings(recordings: Recording[], placement: PlacementFilter, search: string): Recording[] {
  const text = search.trim().toLowerCase()

  return recordings.filter(
    (r) =>
      (placement === '' || (placement === 'in') === r.motions.length > 0) &&
      (!text || r.name.toLowerCase().includes(text)),
  )
}

/** How many recordings each placement would show, for the filter's counts. */
export function placementCounts(recordings: Recording[]): Record<string, number> {
  const inMotion = recordings.filter((r) => r.motions.length > 0).length

  return { '': recordings.length, in: inMotion, out: recordings.length - inMotion }
}

/** "13 recordings", or "3 of 13 recordings" while a filter or search hides some; `noun` for a folder's "videos". */
export function recordingCountText(shown: number, total: number, noun: [string, string] = ['recording', 'recordings']): string {
  const word = total === 1 ? noun[0] : noun[1]

  return shown === total ? `${total} ${word}` : `${shown} of ${total} ${word}`
}
