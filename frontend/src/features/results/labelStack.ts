// Keeps the camera labels in the 3D view from covering each other. No React or three.js; tested in
// test/labelStack.test.ts.

/** A label's box on screen, in pixels from the top left of the view. */
export interface LabelBox {
  left: number
  top: number
  width: number
  height: number
}

/**
 * How far up (in pixels) to move each label so no two overlap; negative moves it down. The lowest label stays
 * where it is, and each label above it that would cover one already placed moves up just above it, with `gap`
 * pixels between. So the labels keep their order from top to bottom, move as little as they can, and move away
 * from the camera drawings under them. A label that would leave the top of the view (`minTop`) goes just under
 * the labels it meets instead.
 */
export function stackLabels(boxes: LabelBox[], gap = 4, minTop = -Infinity): number[] {
  const placed: LabelBox[] = []
  const up = boxes.map(() => 0)
  // lowest first; equal heights keep the order given (camera 1 first)
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[b].top - boxes[a].top || a - b)
  for (const i of order) {
    const box = boxes[i]
    let top = settle(box, placed, gap, (hit) => hit.top - gap - box.height)
    if (top < minTop) top = settle(box, placed, gap, (hit) => hit.top + hit.height + gap)
    placed.push({ ...box, top })
    up[i] = box.top - top
  }
  return up
}

/**
 * Where a label ends when moved past each placed label it meets, always the same way. Each move passes one placed
 * label, which it then never meets again, so this ends.
 */
function settle(box: LabelBox, placed: LabelBox[], gap: number, past: (hit: LabelBox) => number): number {
  let top = box.top
  for (let moves = 0; moves <= placed.length; moves += 1) {
    const hit = placed.find((p) => overlaps({ ...box, top }, p, gap))
    if (!hit) break
    top = past(hit)
  }
  return top
}

function overlaps(a: LabelBox, b: LabelBox, gap: number): boolean {
  return (
    a.left < b.left + b.width &&
    b.left < a.left + a.width &&
    a.top < b.top + b.height + gap &&
    b.top < a.top + a.height + gap
  )
}
