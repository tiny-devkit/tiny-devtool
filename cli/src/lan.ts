import os from 'node:os'

/**
 * Pick the first non-internal IPv4 address for LAN device preview (`tiny dev --lan`).
 */
export function detectLanIpv4(): string | null {
  const ifaces = os.networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        return info.address
      }
    }
  }
  return null
}

/**
 * Build the compact `tiny://e/<host:port>` short link for fast QR scanning (Version 2, 25x25).
 * iOS `ExplorerTarget.parse` expands it to the full manifest + WebSocket endpoints.
 */
export function buildExplorerShortLink(origin: string, appId = 'local'): string {
  const base = origin.replace(/\/+$/, '')
  const stripped = base.replace(/^https?:\/\//, '')
  return appId === 'local'
    ? `tiny://e/${stripped}`
    : `tiny://e/${stripped}/${encodeURIComponent(appId)}`
}

/**
 * Build the `tiny://explorer` deep link scanned by iOS TinyHost (`Tiny Explorer`).
 */
export function buildExplorerDeepLink(origin: string, appId = 'local'): string {
  const base = origin.replace(/\/+$/, '')
  const wsOrigin = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
  const manifestUrl = `${base}/runtime/apps/${encodeURIComponent(appId)}/generated/manifest.json`
  const wsUrl = `${wsOrigin}/__tiny_dev/ws`
  return `tiny://explorer?manifest=${encodeURIComponent(manifestUrl)}&ws=${encodeURIComponent(wsUrl)}`
}

// ---------------------------------------------------------------------------
// Zero-dependency QR Code Matrix Encoder (Byte Mode, ECC Level L, Versions 1..8)
// Renders compact UTF-8 half-block art (`▀`, `▄`, `█`, ` `) for terminal display.
// ---------------------------------------------------------------------------

const QR_VERSION_CAPACITY_L = [0, 17, 32, 53, 78, 106, 134, 154, 192]
const QR_TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242]
const QR_EC_PER_BLOCK_L = [0, 7, 10, 15, 20, 26, 18, 20, 24]
const QR_BLOCKS_L = [0, 1, 1, 1, 1, 1, 2, 2, 2]
const QR_ALIGN_POSITIONS: number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
]

function gfMul(a: number, b: number): number {
  let res = 0
  let aa = a
  let bb = b
  while (bb > 0) {
    if (bb & 1) res ^= aa
    const hi = aa & 0x80
    aa = (aa << 1) & 0xff
    if (hi) aa ^= 0x1d
    bb >>= 1
  }
  return res
}

function rsGenerator(degree: number): number[] {
  let poly = [1]
  let root = 1
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!
      next[j + 1]! ^= gfMul(poly[j]!, root)
    }
    poly = next
    root = gfMul(root, 2)
  }
  return poly
}

function rsRemainder(data: number[], ecLen: number): number[] {
  const gen = rsGenerator(ecLen)
  const rem = new Array<number>(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.shift()
    rem.push(0)
    for (let i = 0; i < ecLen; i++) {
      rem[i]! ^= gfMul(gen[i + 1]!, factor)
    }
  }
  return rem
}

function buildQrMatrix(text: string): boolean[][] | null {
  const bytes = Buffer.from(text, 'utf8')
  let version = 0
  for (let v = 1; v < QR_VERSION_CAPACITY_L.length; v++) {
    if (bytes.length <= QR_VERSION_CAPACITY_L[v]!) {
      version = v
      break
    }
  }
  if (version === 0) return null

  const size = version * 4 + 17
  const totalCw = QR_TOTAL_CODEWORDS[version]!
  const ecPerBlock = QR_EC_PER_BLOCK_L[version]!
  const numBlocks = QR_BLOCKS_L[version]!
  const dataCw = totalCw - ecPerBlock * numBlocks

  // Build bit stream: Byte mode (0100), 8-bit length, payload, terminator, pad bytes
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, 8)
  for (const b of bytes) pushBits(b, 8)
  const maxBits = dataCw * 8
  pushBits(0, Math.min(4, maxBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!
    codewords.push(b)
  }
  let padToggle = 0
  while (codewords.length < dataCw) {
    codewords.push(padToggle++ % 2 === 0 ? 0xec : 0x11)
  }

  // Split into blocks and interleave data + EC codewords
  const shortBlockLen = Math.floor(dataCw / numBlocks)
  const longBlocks = dataCw % numBlocks
  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let cursor = 0
  for (let b = 0; b < numBlocks; b++) {
    const len = shortBlockLen + (b >= numBlocks - longBlocks ? 1 : 0)
    const slice = codewords.slice(cursor, cursor + len)
    cursor += len
    dataBlocks.push(slice)
    ecBlocks.push(rsRemainder(slice, ecPerBlock))
  }
  const finalCw: number[] = []
  const maxDataLen = shortBlockLen + (longBlocks > 0 ? 1 : 0)
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalCw.push(blk[i]!)
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) finalCw.push(blk[i]!)
  }

  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const setFunc = (r: number, c: number, dark: boolean): void => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r]![c] = dark
      isFunc[r]![c] = true
    }
  }

  // Finder patterns + separators
  const drawFinder = (r0: number, c0: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
          && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
        setFunc(r0 + dr, c0 + dc, dark)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const align = QR_ALIGN_POSITIONS[version]!
  for (const r of align) {
    for (const c of align) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format info & dark module; Version >= 7 also reserves version info
  for (let i = 0; i < 9; i++) {
    setFunc(8, i, false)
    setFunc(i, 8, false)
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    setFunc(size - 1 - i, 8, false)
  }
  setFunc(size - 8, 8, true)

  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25)
    const vBits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  // Place data bits with mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r]![c]) continue
        const byteIdx = bitIdx >> 3
        const rawBit = byteIdx < finalCw.length
          ? ((finalCw[byteIdx]! >> (7 - (bitIdx & 7))) & 1) !== 0
          : false
        bitIdx++
        modules[r]![c] = ((r + c) % 2 === 0) ? !rawBit : rawBit
      }
    }
    upward = !upward
  }

  // Format bits for ECC Level L (01) + Mask 0 (000) -> 01000 -> BCH = 0x77c4
  const fmtBits = 0x77c4
  const fmtBit = (i: number): boolean => ((fmtBits >> i) & 1) !== 0
  for (let i = 0; i <= 5; i++) setFunc(8, i, fmtBit(14 - i))
  setFunc(8, 7, fmtBit(8))
  setFunc(8, 8, fmtBit(7))
  setFunc(7, 8, fmtBit(6))
  for (let i = 0; i <= 5; i++) setFunc(5 - i, 8, fmtBit(5 - i))
  for (let i = 0; i <= 7; i++) setFunc(8, size - 1 - i, fmtBit(i))
  for (let i = 0; i <= 6; i++) setFunc(size - 7 + i, 8, fmtBit(14 - i))

  return modules
}

/** Render a crisp white-background, black-module vector SVG QR code (4-module quiet zone). */
export function renderQrSvg(text: string, cellSize = 10): string {
  const matrix = buildQrMatrix(text)
  if (!matrix) return ''
  const quiet = 4
  const n = matrix.length
  const dim = (n + quiet * 2) * cellSize
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r]![c]) {
        const x = (c + quiet) * cellSize
        const y = (r + quiet) * cellSize
        d += `M${x},${y}h${cellSize}v${cellSize}h-${cellSize}z`
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    `<path d="${d}" fill="#000000"/>`,
    `</svg>`,
  ].join('')
}

/** Render a compact UTF-8 terminal QR code (with 2-module quiet zone). */
export function renderTerminalQr(text: string): string {
  const matrix = buildQrMatrix(text)
  if (!matrix) {
    return `[QR omitted: payload length ${text.length} exceeds terminal QR limit]\n${text}`
  }
  const quiet = 2
  const n = matrix.length
  const total = n + quiet * 2
  const dark = (r: number, c: number): boolean => {
    const mr = r - quiet
    const mc = c - quiet
    if (mr < 0 || mr >= n || mc < 0 || mc >= n) return false
    return matrix[mr]![mc]!
  }
  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = ''
    for (let c = 0; c < total; c++) {
      const top = dark(r, c)
      const bottom = r + 1 < total ? dark(r + 1, c) : false
      if (top && bottom) line += '█'
      else if (top && !bottom) line += '▀'
      else if (!top && bottom) line += '▄'
      else line += ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}
