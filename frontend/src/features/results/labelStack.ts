// Keeps the camera labels in the 3D view from covering each other. No React or three.js; tested in
// test/labelStack.test.ts.

/** A label's box on screen, in pixels from the top left of the view. */
export interface LabelBox {
  left: number
  top: number
  width: number
  height: number
  /** what the label belongs to (its camera's number), so its place can be kept from one frame to the next */
  id?: number
}

/**
 * The order to place labels in: lowest first, so the lowest stays where it is. Labels whose own boxes overlap form
 * a group, and a group whose labels were all on screen last frame keeps last frame's order (`previous`, by id):
 * otherwise two stacked labels would swap places, a jump of a whole label, the moment their cameras cross while
 * the view turns. Once they no longer overlap, the group splits and each label goes back to its height.
 * Returns indexes into `boxes`.
 */
export function labelOrder(boxes: LabelBox[], gap = 4, previous: readonly number[] = []): number[] {
  const idOf = (i: number) => boxes[i].id ?? i
  const lowestFirst = (a: number, b: number) => boxes[b].top - boxes[a].top || a - b
  // the groups of labels that overlap, directly or through each other
  const group = boxes.map((_, i) => i)
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i])))
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      if (overlaps(boxes[i], boxes[j], gap)) group[root(j)] = root(i)
    }
  }
  const groups = new Map<number, number[]>()
  boxes.forEach((_, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), i]))
  const rank = new Map(previous.map((id, n) => [id, n]))
  const ordered = [...groups.values()].map((members) =>
    members.every((i) => rank.has(idOf(i)))
      ? members.sort((a, b) => rank.get(idOf(a))! - rank.get(idOf(b))!)
      : members.sort(lowestFirst),
  )
  // groups by their lowest label; they do not overlap, so their order only matters once a label is moved
  ordered.sort((a, b) => lowestFirst([...a].sort(lowestFirst)[0], [...b].sort(lowestFirst)[0]))
  return ordered.flat()
}

/**
 * How far up (in pixels) to move each label so no two overlap; negative moves it down. The lowest label stays
 * where it is, and each label above it that would cover one already placed moves up just above it, with `gap`
 * pixels between. So the labels keep their order from top to bottom, move as little as they can, and move away
 * from the camera drawings under them. A label that would leave the top of the view (`minTop`) goes just under
 * the labels it meets instead. `order` is the placing order, from labelOrder.
 */
export function stackLabels(
  boxes: LabelBox[],
  gap = 4,
  minTop = -Infinity,
  order: readonly number[] = labelOrder(boxes, gap),
): number[] {
  const placed: LabelBox[] = []
  const up = boxes.map(() => 0)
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
