/**
 * Self-contained ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1-10).
 * Includes GF(256) Reed-Solomon error correction, block interleaving, alignment patterns,
 * 15-bit BCH format info, 18-bit BCH version info, and 8-mask penalty evaluation.
 */

export type ECLevel = 'L' | 'M' | 'Q' | 'H'

interface VersionSpec {
  version: number
  dataCodewords: number
  ecPerBlock: number
  blocks1: number
  dataPerBlock1: number
  blocks2: number
  dataPerBlock2: number
  alignments: number[]
  remainderBits: number
}

// ISO/IEC 18004 Table 7 & Table 9 specs for Error Correction Level M (Versions 1..10)
const VERSION_SPECS_M: VersionSpec[] = [
  { version: 1, dataCodewords: 16, ecPerBlock: 10, blocks1: 1, dataPerBlock1: 16, blocks2: 0, dataPerBlock2: 0, alignments: [], remainderBits: 0 },
  { version: 2, dataCodewords: 28, ecPerBlock: 16, blocks1: 1, dataPerBlock1: 28, blocks2: 0, dataPerBlock2: 0, alignments: [6, 18], remainderBits: 7 },
  { version: 3, dataCodewords: 44, ecPerBlock: 26, blocks1: 1, dataPerBlock1: 44, blocks2: 0, dataPerBlock2: 0, alignments: [6, 22], remainderBits: 7 },
  { version: 4, dataCodewords: 64, ecPerBlock: 18, blocks1: 2, dataPerBlock1: 32, blocks2: 0, dataPerBlock2: 0, alignments: [6, 26], remainderBits: 7 },
  { version: 5, dataCodewords: 86, ecPerBlock: 24, blocks1: 2, dataPerBlock1: 43, blocks2: 0, dataPerBlock2: 0, alignments: [6, 30], remainderBits: 7 },
  { version: 6, dataCodewords: 108, ecPerBlock: 16, blocks1: 4, dataPerBlock1: 27, blocks2: 0, dataPerBlock2: 0, alignments: [6, 34], remainderBits: 7 },
  { version: 7, dataCodewords: 124, ecPerBlock: 18, blocks1: 4, dataPerBlock1: 31, blocks2: 0, dataPerBlock2: 0, alignments: [6, 22, 38], remainderBits: 0 },
  { version: 8, dataCodewords: 154, ecPerBlock: 22, blocks1: 2, dataPerBlock1: 38, blocks2: 2, dataPerBlock2: 39, alignments: [6, 24, 42], remainderBits: 0 },
  { version: 9, dataCodewords: 182, ecPerBlock: 22, blocks1: 3, dataPerBlock1: 36, blocks2: 2, dataPerBlock2: 37, alignments: [6, 26, 46], remainderBits: 0 },
  { version: 10, dataCodewords: 216, ecPerBlock: 26, blocks1: 4, dataPerBlock1: 43, blocks2: 1, dataPerBlock2: 44, alignments: [6, 28, 50], remainderBits: 0 },
]

// GF(256) lookup tables with primitive polynomial 0x11d (285)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsComputeEC(data: number[], ecLen: number): number[] {
  const gen = rsGeneratorPoly(ecLen)
  const buf = new Array<number>(data.length + ecLen).fill(0)
  for (let i = 0; i < data.length; i++) buf[i] = data[i]
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i]
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        buf[i + j] ^= gfMul(gen[j], coef)
      }
    }
  }
  return buf.slice(data.length)
}

function computeFormatBits(maskPattern: number): number {
  // EC Level M = 0b00
  const data = (0 << 3) | (maskPattern & 0x7)
  let rem = data << 10
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) {
      rem ^= 0x537 << i
    }
  }
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version: number): number {
  let rem = version << 12
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) {
      rem ^= 0x1f25 << i
    }
  }
  return (version << 12) | rem
}

function isMaskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function buildBitstream(bytes: Uint8Array, spec: VersionSpec): boolean[] {
  const bits: boolean[] = []
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push(Boolean((val >> i) & 1))
    }
  }

  // Byte mode indicator (0100) + character count (8 bits for v1..9, 16 bits for v10)
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8)
  for (const b of bytes) pushBits(b, 8)

  const totalDataBits = spec.dataCodewords * 8
  const terminatorLen = Math.min(4, totalDataBits - bits.length)
  for (let i = 0; i < terminatorLen; i++) bits.push(false)
  while (bits.length % 8 !== 0) bits.push(false)

  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (bits.length < totalDataBits) {
    pushBits(padBytes[padIdx % 2], 8)
    padIdx++
  }

  // Split into data codewords & RS blocks
  const dataCodewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) {
      v = (v << 1) | (bits[i + j] ? 1 : 0)
    }
    dataCodewords.push(v)
  }

  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let offset = 0
  for (let b = 0; b < spec.blocks1; b++) {
    const blk = dataCodewords.slice(offset, offset + spec.dataPerBlock1)
    offset += spec.dataPerBlock1
    dataBlocks.push(blk)
    ecBlocks.push(rsComputeEC(blk, spec.ecPerBlock))
  }
  for (let b = 0; b < spec.blocks2; b++) {
    const blk = dataCodewords.slice(offset, offset + spec.dataPerBlock2)
    offset += spec.dataPerBlock2
    dataBlocks.push(blk)
    ecBlocks.push(rsComputeEC(blk, spec.ecPerBlock))
  }

  // Interleave data codewords, then EC codewords
  const interleaved: number[] = []
  const maxDataLen = Math.max(spec.dataPerBlock1, spec.dataPerBlock2)
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i])
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i])
    }
  }

  const outBits: boolean[] = []
  for (const cw of interleaved) {
    for (let i = 7; i >= 0; i--) outBits.push(Boolean((cw >> i) & 1))
  }
  for (let i = 0; i < spec.remainderBits; i++) outBits.push(false)
  return outBits
}

function buildBaseMatrix(spec: VersionSpec): { matrix: (boolean | null)[][]; isFunction: boolean[][] } {
  const size = spec.version * 4 + 17
  const matrix: (boolean | null)[][] = Array.from({ length: size }, () => Array(size).fill(null))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))

  const setFunc = (r: number, c: number, val: boolean) => {
    matrix[r][c] = val
    isFunction[r][c] = true
  }

  const placeFinder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const nr = r0 + r
        const nc = c0 + c
        if (nr >= 0 && nr < size && nc >= 0 && nc < size) {
          const dark =
            (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
            (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4)
          setFunc(nr, nc, dark)
        }
      }
    }
  }

  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Alignment patterns
  for (const ar of spec.alignments) {
    for (const ac of spec.alignments) {
      if (
        (ar <= 8 && ac <= 8) ||
        (ar <= 8 && ac >= size - 8) ||
        (ar >= size - 8 && ac <= 8)
      ) {
        continue
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFunc(ar + dr, ac + dc, dark)
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0
    if (!isFunction[6][i]) setFunc(6, i, dark)
    if (!isFunction[i][6]) setFunc(i, 6, dark)
  }

  // Reserve format info cells + dark module
  for (let i = 0; i <= 8; i++) {
    if (!isFunction[8][i]) setFunc(8, i, false)
    if (!isFunction[i][8]) setFunc(i, 8, false)
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false)
    if (i > size - 8) setFunc(i, 8, false)
  }
  setFunc(size - 8, 8, true)

  // Version info (versions 7..10)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >> i) & 1)
      const a = Math.floor(i / 3)
      const b = (i % 3) + size - 11
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  return { matrix, isFunction }
}

function applyFormatBits(matrix: boolean[][], maskPattern: number): void {
  const size = matrix.length
  const fmt = computeFormatBits(maskPattern)
  for (let i = 0; i < 15; i++) {
    const bit = Boolean((fmt >> i) & 1)
    // Copy 1: LSB (i=0) at (0, 8) .. MSB (i=14) at (8, 0)
    if (i < 6) matrix[i][8] = bit
    else if (i < 8) matrix[i + 1][8] = bit
    else matrix[8][14 - i] = bit

    // Copy 2: LSB (i=0) at (8, size-1) .. MSB (i=14) at (size-1, 8)
    if (i < 8) matrix[8][size - 1 - i] = bit
    else matrix[size - 15 + i][8] = bit
  }
}

function evaluatePenalty(m: boolean[][]): number {
  const n = m.length
  let penalty = 0

  // Rule 1: runs of >= 5 same-color modules
  for (let r = 0; r < n; r++) {
    let runColor = m[r][0]
    let runLen = 1
    for (let c = 1; c < n; c++) {
      if (m[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = m[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }
  for (let c = 0; c < n; c++) {
    let runColor = m[0][c]
    let runLen = 1
    for (let r = 1; r < n; r++) {
      if (m[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = m[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c]
      if (m[r][c + 1] === v && m[r + 1][c] === v && m[r + 1][c + 1] === v) {
        penalty += 3
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like pattern (dark-light-dark-dark-dark-light-dark with 4 light either side)
  const matchesFinderLike = (seq: boolean[]): boolean => {
    const p1 = [true, false, true, true, true, false, true, false, false, false, false]
    const p2 = [false, false, false, false, true, false, true, true, true, false, true]
    return p1.every((v, idx) => seq[idx] === v) || p2.every((v, idx) => seq[idx] === v)
  }
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchesFinderLike(m[r].slice(c, c + 11))) penalty += 40
    }
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r <= n - 11; r++) {
      const colSlice = Array.from({ length: 11 }, (_, k) => m[r + k][c])
      if (matchesFinderLike(colSlice)) penalty += 40
    }
  }

  // Rule 4: dark ratio deviation from 50%
  let darkCount = 0
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (m[r][c]) darkCount++
    }
  }
  const pct = (darkCount * 100) / (n * n)
  const k = Math.floor(Math.abs(pct - 50) / 5)
  penalty += k * 10
  return penalty
}

export function generateQRCodeMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  let spec = VERSION_SPECS_M[VERSION_SPECS_M.length - 1]
  for (const candidate of VERSION_SPECS_M) {
    const headerBits = 4 + (candidate.version >= 10 ? 16 : 8)
    const maxBytes = Math.floor((candidate.dataCodewords * 8 - headerBits) / 8)
    if (bytes.length <= maxBytes) {
      spec = candidate
      break
    }
  }

  const bits = buildBitstream(bytes, spec)
  const { matrix: base, isFunction } = buildBaseMatrix(spec)
  const size = base.length

  // Place data bits in two-column zigzag
  let bitIdx = 0
  let right = size - 1
  let upward = true
  while (right > 0) {
    if (right === 6) right--
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (const c of [right, right - 1]) {
        if (!isFunction[r][c]) {
          base[r][c] = bitIdx < bits.length ? bits[bitIdx++] : false
        }
      }
    }
    right -= 2
    upward = !upward
  }

  let bestMatrix: boolean[][] | null = null
  let bestPenalty = Infinity

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((cell, c) => {
        const b = Boolean(cell)
        return isFunction[r][c] ? b : isMaskBit(mask, r, c) ? !b : b
      }),
    )
    applyFormatBits(candidate, mask)
    const p = evaluatePenalty(candidate)
    if (p < bestPenalty) {
      bestPenalty = p
      bestMatrix = candidate
    }
  }

  return bestMatrix ?? base.map((row) => row.map((cell) => Boolean(cell)))
}

/**
 * Returns an SVG string representing the QR code.
 */
export function generateQRCodeSVG(text: string, cellSize = 6, margin = 4): string {
  const matrix = generateQRCodeMatrix(text)
  const size = matrix.length
  const totalSize = (size + margin * 2) * cellSize

  let rects = ''
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        const x = (c + margin) * cellSize
        const y = (r + margin) * cellSize
        rects += `<rect x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" fill="currentColor" />`
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" width="${totalSize}" height="${totalSize}" shape-rendering="crispEdges">${rects}</svg>`
}
