/**
 * The style of the header's "Export take" button (motion page review, 2026-11-30). It is purple only when the version
 * on screen is finished, so it has something to export. Otherwise (no version yet, or the shown one is waiting,
 * running, failed or cancelled) the next step is Start rendering, so Export take is drawn plain (ghost) and Start
 * rendering is the one purple button on the page. Either way it opens the Export tab, which says why export is off
 * and, when an older version is finished, which one to pick.
 */
export function headerExportStyle(shown: { status: string } | null | undefined): 'btn--primary' | 'btn--ghost' {
  return shown?.status === 'done' ? 'btn--primary' : 'btn--ghost'
}
