/**
 * The style of the header's "Export take" button (motion page review, 2026-11-30). Until the motion has a finished
 * version there is nothing to export and the next step is Start rendering, so Export take is drawn plain (ghost) and
 * Start rendering is the one purple button on the page. With a finished version it is purple again. Either way it
 * opens the Export tab, which says why export is off when it is.
 */
export function headerExportStyle(versions: readonly { status: string }[]): 'btn--primary' | 'btn--ghost' {
  return versions.some((v) => v.status === 'done') ? 'btn--primary' : 'btn--ghost'
}
