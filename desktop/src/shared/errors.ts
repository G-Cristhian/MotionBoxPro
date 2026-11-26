/**
 * The text of an error to show the person. Electron wraps an error thrown in the main process as
 * "Error invoking remote method 'read-text': Error: ENOENT: ..."; the wrapper names the app's own
 * plumbing, not the cause, so it is dropped and the original message is kept whole.
 */
export function errorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}
