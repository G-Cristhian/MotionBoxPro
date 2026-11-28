/**
 * Reads the clap-times box: blank is null (find the claps from the audio);
 * otherwise one number of seconds per chosen video, camera 0 first. Pure, so
 * the tests use it too.
 *
 * Commas, semicolons and spaces all separate, and empty pieces are dropped, so
 * a stray comma ("1.25, 0.80,") is one time short rather than a clap at 0 s.
 * Each time is a plain decimal with a point: JavaScript's Number would also
 * take 0x10, 1e2 or +1, which no video player shows.
 */
const PLAIN_SECONDS = /^(\d+(\.\d*)?|\.\d+)$/
const DECIMAL_COMMA_HINT = 'Commas separate the times; use a point for decimals (1.25, not 1,25).'

export function parseClapTimes(text: string, videos: number): number[] | null | string {
  const trimmed = text.trim()
  if (!trimmed) return null
  // "1,5 2,5" or "1,25" is a decimal comma, not two times: a group of digits, one comma, digits,
  // standing alone between spaces or semicolons ("1,2,3" and "1.25,0.80" are lists). A stray comma
  // after it ("1,5, 2,5,") does not hide it, and ",5" (half a second, written the decimal-comma
  // way) is one too: split, they would pass as wrong times whenever the count happened to match
  // stray commas around the group (",1,5" or "1,5,") and a trailing point ("1,5.") do not hide it either
  // trailing points and commas go together, in any mix, so ",5." and "1,5.," are caught like ",5" and "1,5"
  const core = (g: string) => g.replace(/[.,]+$/, '').replace(/^,+/, '')
  const decimalComma = (g: string) => /^,+\d+$/.test(g.replace(/[.,]+$/, '')) || /^\d+,\d+$/.test(core(g))
  const group = trimmed.split(/[\s;]+/).find(decimalComma)
  if (group !== undefined) {
    // "10,20" may as well be two whole seconds: say how to write that too, with the user's own numbers
    const pair = core(group).match(/^(\d+),(\d+)$/)
    return pair ? `${DECIMAL_COMMA_HINT} If ${pair[0]} is two times, put a space after the comma (${pair[1]}, ${pair[2]}).` : DECIMAL_COMMA_HINT
  }
  const pieces = trimmed.split(/[\s,;]+/).filter(Boolean)
  const times = pieces.map(Number)
  if (pieces.some((p, i) => !PLAIN_SECONDS.test(p) || !isFinite(times[i]))) {
    return 'Clap times must be numbers of seconds, e.g. 1.25 0.80 1.10'
  }
  if (times.length !== videos) {
    // the decimal hint only where a comma sits between two whole numbers ("1,25,0,80"): with "1.25,0.80"
    // the points are already there, and the hint would send the user looking for a mistake they did not make
    const wholeNumbers = (g: string) => g.split(',').some((t, i, all) => i > 0 && /^\d+$/.test(all[i - 1]) && /^\d+$/.test(t))
    const hint = trimmed.split(/[\s;]+/).some(wholeNumbers) ? ` ${DECIMAL_COMMA_HINT}` : ''
    return `Give ${videos} clap times, one per video in camera order (got ${times.length}).${hint}`
  }
  return times
}
