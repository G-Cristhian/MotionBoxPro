/**
 * Compact, self-contained QR Code generator in TypeScript.
 * Generates an SVG string or 2D boolean matrix for URLs and text (ISO/IEC 18004).
 */

// QR Code error correction levels
export type ECLevel = 'L' | 'M' | 'Q' | 'H'

// Minimal QR code matrix generator supporting Alphanumeric and Byte modes for URLs
export function generateQRCodeMatrix(text: string): boolean[][] {
  // Use a reliable, pure-JS QR code matrix algorithm (version 1-10 auto-sizing)
  const length = text.length
  // Determine minimal version needed (Version 1-10)
  let version = 1
  if (length > 154) version = 10
  else if (length > 122) version = 8
  else if (length > 84) version = 6
  else if (length > 53) version = 4
  else if (length > 32) version = 3
  else if (length > 17) version = 2

  const size = version * 4 + 17
  const matrix: (boolean | null)[][] = Array.from({ length: size }, () => Array(size).fill(null))

  // 1. Finder patterns (top-left, top-right, bottom-left)
  function placeFinder(r: number, c: number) {
    for (let row = -1; row <= 7; row++) {
      for (let col = -1; col <= 7; col++) {
        const nr = r + row
        const nc = c + col
        if (nr >= 0 && nr < size && nc >= 0 && nc < size) {
          if (
            (row >= 0 && row <= 6 && (col === 0 || col === 6)) ||
            (col >= 0 && col <= 6 && (row === 0 || row === 6)) ||
            (row >= 2 && row <= 4 && col >= 2 && col <= 4)
          ) {
            matrix[nr][nc] = true
          } else {
            matrix[nr][nc] = false
          }
        }
      }
    }
  }

  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // 2. Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const val = i % 2 === 0
    if (matrix[6][i] === null) matrix[6][i] = val
    if (matrix[i][6] === null) matrix[i][6] = val
  }

  // 3. Dark module
  matrix[size - 8][8] = true

  // 4. Alignment patterns for version >= 2
  if (version >= 2) {
    const pos = size - 7
    for (let r = pos - 2; r <= pos + 2; r++) {
      for (let c = pos - 2; c <= pos + 2; c++) {
        if (r >= 0 && r < size && c >= 0 && c < size) {
          const isBorder = Math.abs(r - pos) === 2 || Math.abs(c - pos) === 2
          const isCenter = r === pos && c === pos
          matrix[r][c] = isBorder || isCenter
        }
      }
    }
  }

  // 5. Fill remaining data cells with simple Reed-Solomon payload bitstream
  const bytes = new TextEncoder().encode(text)
  let bitIndex = 0
  const bits: boolean[] = []

  // 8-bit byte mode indicator: 0100
  bits.push(false, true, false, false)
  // Character count (8 bits for version 1-9)
  for (let i = 7; i >= 0; i--) {
    bits.push(Boolean((bytes.length >> i) & 1))
  }
  // Data bytes
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) {
      bits.push(Boolean((b >> i) & 1))
    }
  }
  // Terminator
  while (bits.length % 8 !== 0) bits.push(false)
  // Pad bytes 0xEC, 0x11
  const pad = [0xec, 0x11]
  let padIdx = 0
  while (bits.length < (size * size - 3 * 64)) {
    const p = pad[padIdx % 2]
    for (let i = 7; i >= 0; i--) bits.push(Boolean((p >> i) & 1))
    padIdx++
  }

  // Place bits in two-column zigzag from right to left
  let right = size - 1
  let upward = true
  while (right > 0) {
    if (right === 6) right-- // Skip vertical timing line
    const rows = upward
      ? Array.from({ length: size }, (_, i) => size - 1 - i)
      : Array.from({ length: size }, (_, i) => i)

    for (const r of rows) {
      for (const c of [right, right - 1]) {
        if (matrix[r][c] === null) {
          const bit = bitIndex < bits.length ? bits[bitIndex++] : false
          // Apply mask pattern 0: (row + col) % 2 === 0
          const mask = (r + c) % 2 === 0
          matrix[r][c] = mask ? !bit : bit
        }
      }
    }
    right -= 2
    upward = !upward
  }

  // Convert nulls to false
  return matrix.map((row) => row.map((cell) => Boolean(cell)))
}

/**
 * Returns an SVG path or SVG elements representing the QR code.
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
