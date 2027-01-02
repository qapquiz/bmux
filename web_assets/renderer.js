// bmux web — WireRow canvas renderer (P1.3). All drawing happens in device
// pixels: the caller sizes the canvas backing store to round(css * dpr) and
// measures monospace cells snapped to integer device pixels, so there are no
// subpixel seams between cells at any zoom level.
//
// Row paint order per the wire spec: clear the row to term_bg, fill every
// WireBgSpan quad across [start_col, end_col), then draw every WireRun
// (run.bg cell span, then shaped text with SGR decorations), then the
// DECSCUSR cursor. Changed rows only (row-signature diffing per canvas).

export const FONT_STACK = "'Cascadia Mono', 'JetBrainsMono Nerd Font', 'JetBrains Mono', 'Fira Code', Consolas, ui-monospace, monospace"
export const LINE_HEIGHT = 1.25

const CUBE = [0, 95, 135, 175, 215, 255]

// Precomputed [r, g, b] in 0..1 for xterm-256 cube (16..231) and grayscale (232..255).
const XTERM256_RGB = (() => {
  const lut = new Array(256)
  for (let n = 16; n < 232; n++) {
    const i = n - 16
    lut[n] = [CUBE[(i / 36) | 0] / 255, CUBE[((i / 6) | 0) % 6] / 255, CUBE[i % 6] / 255]
  }
  for (let n = 232; n < 256; n++) {
    const v = (8 + (n - 232) * 10) / 255
    lut[n] = [v, v, v]
  }
  return lut
})()

export const ATTR = Object.freeze({
  BOLD: 1, DIM: 2, ITALIC: 4, UNDERLINE: 8, BLINK: 16, REVERSE: 32,
  HIDDEN: 64, STRIKE: 128, UNDERCURL: 256, OVERLINE: 512,
})

const DIM_ALPHA = 0.6

// Parses "#RRGGBB", "#RGB", or "rgb(r,g,b)" into [r, g, b] in 0..1.
export function parseCssRgb(str) {
  if (typeof str !== 'string') return [0, 0, 0]
  const s = str.trim()
  if (s[0] === '#') {
    if (s.length === 7) {
      const n = parseInt(s.slice(1), 16)
      if (!Number.isNaN(n)) return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
    } else if (s.length === 4) {
      const r = parseInt(s[1], 16)
      const g = parseInt(s[2], 16)
      const b = parseInt(s[3], 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [(r * 17) / 255, (g * 17) / 255, (b * 17) / 255]
      }
    }
  } else if (s.startsWith('rgb')) {
    const m = /rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(s)
    if (m) return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255]
  }
  return [0, 0, 0]
}

const PALETTE_RGB_CACHE = new WeakMap()

// Lazily caches parsed [r, g, b] arrays by palette identity so hot render loops never parse strings or mutate frozen objects.
export function paletteRgb(pal) {
  let rgb = PALETTE_RGB_CACHE.get(pal)
  if (rgb) return rgb
  const ansi = new Array(16)
  for (let i = 0; i < 16; i++) ansi[i] = parseCssRgb(pal.ansi?.[i])
  rgb = {
    termFg: parseCssRgb(pal.termFg),
    termBg: parseCssRgb(pal.termBg),
    cursorBg: parseCssRgb(pal.cursorBg),
    cursorFg: parseCssRgb(pal.cursorFg),
    selection: parseCssRgb(pal.selection),
    selectionFg: parseCssRgb(pal.selectionFg),
    ansi,
  }
  PALETTE_RGB_CACHE.set(pal, rgb)
  return rgb
}

// Resolves one WireColor ("Default" | {"Indexed":{"0":n}} | {"Rgb":{r,g,b}}) to [r, g, b] in 0..1.
export function colorRgb(wire, pal, isFg) {
  const rgb = paletteRgb(pal)
  if (wire == null || wire === 'Default') return isFg ? rgb.termFg : rgb.termBg
  if (wire.Indexed) {
    const n = wire.Indexed['0']
    if (n < 16) return rgb.ansi[n]
    if (n < 256) return XTERM256_RGB[n]
    return isFg ? rgb.termFg : rgb.termBg
  }
  if (wire.Rgb) return [wire.Rgb.r / 255, wire.Rgb.g / 255, wire.Rgb.b / 255]
  return isFg ? rgb.termFg : rgb.termBg
}

// Resolves one WireColor ("Default" | {"Indexed":{"0":n}} | {"Rgb":{r,g,b}}).
export function colorOf(wire, pal, isFg) {
  if (wire == null || wire === 'Default') return isFg ? pal.termFg : pal.termBg
  if (wire.Indexed) {
    const n = wire.Indexed['0']
    if (n < 16) return pal.ansi[n]
    if (n < 232) {
      const i = n - 16
      return `rgb(${CUBE[(i / 36) | 0]},${CUBE[((i / 6) | 0) % 6]},${CUBE[i % 6]})`
    }
    const v = 8 + (n - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  if (wire.Rgb) return `rgb(${wire.Rgb.r},${wire.Rgb.g},${wire.Rgb.b})`
  return isFg ? pal.termFg : pal.termBg
}

// Snaps monospace cell metrics to integer device pixels.
export function measureCellMetrics(fontSizeCss, dpr) {
  const probe = document.createElement('canvas')
  const ctx = probe.getContext('2d')
  const fontPx = fontSizeCss * dpr
  ctx.font = `400 ${fontPx}px ${FONT_STACK}`
  // Average over a run of glyphs for sub-cell-width precision, then ceil-snap.
  const m = ctx.measureText('MMMMMMMMMM')
  const cellW = Math.max(1, Math.ceil(m.width / 10))
  const cellH = Math.max(1, Math.ceil(fontSizeCss * LINE_HEIGHT * dpr))
  return { cellW, cellH, fontPx }
}

// ---------------------------------------------------------------------------
// Crisp geometric glyphs (box drawing, block elements, braille). Returns true
// when the code point was handled; unknown glyphs fall back to the font.
// ---------------------------------------------------------------------------

// Box drawing: arms mask (U|D|L|R) with per-axis weights; shape 0 = square,
// 1 = rounded corner arc, 2 = double (two offset bands).
const U = 1, D = 2, L = 4, R = 8
const BOX = new Map([
  [0x2500, { a: L | R, h: 1 }], [0x2501, { a: L | R, h: 2 }],
  [0x2502, { a: U | D, v: 1 }], [0x2503, { a: U | D, v: 2 }],
  [0x250c, { a: R | D, h: 1, v: 1 }], [0x2510, { a: L | D, h: 1, v: 1 }],
  [0x2514, { a: R | U, h: 1, v: 1 }], [0x2518, { a: L | U, h: 1, v: 1 }],
  [0x250f, { a: R | D, h: 2, v: 2 }], [0x2513, { a: L | D, h: 2, v: 2 }],
  [0x2517, { a: R | U, h: 2, v: 2 }], [0x251b, { a: L | U, h: 2, v: 2 }],
  [0x251c, { a: U | D | R, h: 1, v: 1 }], [0x2524, { a: U | D | L, h: 1, v: 1 }],
  [0x252c, { a: L | R | D, h: 1, v: 1 }], [0x2534, { a: L | R | U, h: 1, v: 1 }],
  [0x253c, { a: U | D | L | R, h: 1, v: 1 }],
  [0x2523, { a: U | D | R, h: 2, v: 2 }], [0x252b, { a: U | D | L, h: 2, v: 2 }],
  [0x2533, { a: L | R | D, h: 2, v: 2 }], [0x253b, { a: L | R | U, h: 2, v: 2 }],
  [0x254b, { a: U | D | L | R, h: 2, v: 2 }],
  // Half lines and heavy halves.
  [0x2574, { a: L, h: 1 }], [0x2575, { a: U, v: 1 }], [0x2576, { a: R, h: 1 }], [0x2577, { a: D, v: 1 }],
  [0x2578, { a: L, h: 2 }], [0x2579, { a: U, v: 2 }], [0x257a, { a: R, h: 2 }], [0x257b, { a: D, v: 2 }],
  // Dashed variants rendered as their solid base (dash phase is not
  // discernible at terminal cell sizes).
  [0x2504, { a: L | R, h: 1 }], [0x2505, { a: L | R, h: 2 }],
  [0x2506, { a: U | D, v: 1 }], [0x2507, { a: U | D, v: 2 }],
  [0x2508, { a: L | R, h: 1 }], [0x2509, { a: L | R, h: 2 }],
  [0x254c, { a: L | R, h: 1 }], [0x254d, { a: L | R, h: 2 }],
  [0x254e, { a: U | D, v: 1 }], [0x254f, { a: U | D, v: 2 }],
  // Double lines: two offset bands per arm.
  [0x2550, { a: L | R, h: 1, s: 2 }], [0x2551, { a: U | D, v: 1, s: 2 }],
  [0x2554, { a: R | D, h: 1, v: 1, s: 2 }], [0x2557, { a: L | D, h: 1, v: 1, s: 2 }],
  [0x255a, { a: R | U, h: 1, v: 1, s: 2 }], [0x255d, { a: L | U, h: 1, v: 1, s: 2 }],
  [0x2560, { a: U | D | R, h: 1, v: 1, s: 2 }], [0x2563, { a: U | D | L, h: 1, v: 1, s: 2 }],
  [0x2566, { a: L | R | D, h: 1, v: 1, s: 2 }], [0x2569, { a: L | R | U, h: 1, v: 1, s: 2 }],
  [0x256c, { a: U | D | L | R, h: 1, v: 1, s: 2 }],
  // Rounded corners.
  [0x256d, { a: R | D, s: 1 }], [0x256e, { a: L | D, s: 1 }],
  [0x256f, { a: L | U, s: 1 }], [0x2570, { a: R | U, s: 1 }],
])

const DIAG = new Map([
  [0x2571, 'ne'], [0x2572, 'nw'], [0x2573, 'x'],
])

function drawBoxArms(ctx, entry, x, y, cw, ch) {
  const unit = Math.min(cw, ch)
  const t1 = Math.max(1, Math.round(unit / 8))
  const strokeSeg = (x0, y0, x1, y1, weight) => {
    const t = weight === 2 ? t1 * 2 : t1
    if (Math.abs(y0 - y1) < 0.01) ctx.fillRect(x + x0 * cw, y + y0 * ch - t / 2, (x1 - x0) * cw, t)
    else ctx.fillRect(x + x0 * cw - t / 2, y + y0 * ch, t, (y1 - y0) * ch)
  }
  const a = entry.a
  if (entry.s === 1) {
    // Rounded corner: quarter arc joining the two arms seamlessly at cell edges.
    const midX = x + cw / 2
    const midY = y + ch / 2
    const hx = (a & R) ? x + cw : x
    const vy = (a & D) ? y + ch : y
    ctx.beginPath()
    ctx.lineWidth = t1
    ctx.strokeStyle = ctx.fillStyle
    ctx.moveTo(hx, midY)
    ctx.arcTo(midX, midY, midX, vy, unit / 2)
    ctx.lineTo(midX, vy)
    ctx.stroke()
    return
  }
  const off = 0.16
  const armSegs = []
  if (a & U) armSegs.push([0.5, 0, 0.5, 0.5, entry.v || 1])
  if (a & D) armSegs.push([0.5, 0.5, 0.5, 1, entry.v || 1])
  if (a & L) armSegs.push([0, 0.5, 0.5, 0.5, entry.h || 1])
  if (a & R) armSegs.push([0.5, 0.5, 1, 0.5, entry.h || 1])
  for (const [x0, y0, x1, y1, w] of armSegs) {
    if (entry.s === 2) {
      // Double: offset each arm perpendicular to its axis.
      if (y0 === y1) { strokeSeg(x0, y0 - off, x1, y1 - off, w); strokeSeg(x0, y0 + off, x1, y1 + off, w) }
      else { strokeSeg(x0 - off, y0, x1 - off, y1, w); strokeSeg(x0 + off, y0, x1 + off, y1, w) }
    } else {
      strokeSeg(x0, y0, x1, y1, w)
    }
  }
  if (entry.s === 2 && (a === (R | D) || a === (L | D) || a === (R | U) || a === (L | U))) {
    // Corner connector: join the offset bands with a small elbow.
    const sx = (a & L) ? off : 1 - off
    const sy = (a & U) ? off : 1 - off
    strokeSeg(sx, sy, (a & L) ? off + 1 - off : sx, sy, 1)
    strokeSeg(sx, sy, sx, (a & U) ? 1 : 1 - off, 1)
  }
}

function drawDiagGlyph(ctx, kind, x, y, cw, ch) {
  const t = Math.max(1, Math.round(Math.min(cw, ch) / 8))
  ctx.beginPath()
  ctx.lineWidth = kind === 'x' ? t : t * 2
  ctx.strokeStyle = ctx.fillStyle
  if (kind === 'ne') { ctx.moveTo(x, y + ch); ctx.lineTo(x + cw, y) }
  else if (kind === 'nw') { ctx.moveTo(x, y); ctx.lineTo(x + cw, y + ch) }
  else {
    ctx.moveTo(x, y + ch); ctx.lineTo(x + cw, y)
    ctx.moveTo(x, y); ctx.lineTo(x + cw, y + ch)
  }
  ctx.stroke()
  ctx.lineWidth = 0
}

const BRAILLE_DOTS = [
  [0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [0, 3], [1, 3],
]

export function hasCustomGlyph(code) {
  return (code >= 0x2800 && code <= 0x28ff) ||
    (code >= 0x2580 && code <= 0x259f) ||
    DIAG.has(code) ||
    BOX.has(code)
}

export function drawGlyph(ctx, code, x, y, cw, ch, color) {
  // Braille (U+2800..U+28FF): dot bitfield, drawn as crisp round dots.
  if (code >= 0x2800 && code <= 0x28ff) {
    const bits = code - 0x2800
    if (bits === 0) return true
    ctx.fillStyle = color
    const dw = cw / 2
    const dh = ch / 4
    const r = Math.max(1, Math.min(dw, dh) * 0.38)
    for (let i = 0; i < 8; i++) {
      if (!(bits & (1 << i))) continue
      const [col, row] = BRAILLE_DOTS[i]
      ctx.beginPath()
      ctx.arc(x + dw * (col + 0.5), y + dh * (row + 0.5), r, 0, Math.PI * 2)
      ctx.fill()
    }
    return true
  }

  // Block elements (U+2580..U+259F). Snap splits to integer device pixels so
  // adjacent half-blocks/quadrants tile seamlessly with zero subpixel seams.
  if (code >= 0x2580 && code <= 0x259f) {
    ctx.fillStyle = color
    const topH = Math.floor(ch / 2)
    const botH = ch - topH
    const leftW = Math.round(cw / 2)
    const rightW = cw - leftW
    if (code === 0x2580) { ctx.fillRect(x, y, cw, topH); return true }
    if (code <= 0x2588) {
      const h = Math.max(1, Math.round(ch * (code - 0x2580) / 8))
      ctx.fillRect(x, y + ch - h, cw, h)
      return true
    }
    if (code <= 0x258f) {
      ctx.fillRect(x, y, Math.max(1, Math.round(cw * (0x2590 - code) / 8)), ch)
      return true
    }
    if (code === 0x2590) { ctx.fillRect(x + leftW, y, rightW, ch); return true }
    if (code === 0x2591 || code === 0x2592 || code === 0x2593) {
      const prev = ctx.globalAlpha
      ctx.globalAlpha = prev * (code === 0x2591 ? 0.25 : code === 0x2592 ? 0.5 : 0.75)
      ctx.fillRect(x, y, cw, ch)
      ctx.globalAlpha = prev
      return true
    }
    if (code === 0x2594) { ctx.fillRect(x, y, cw, Math.max(1, Math.round(ch / 8))); return true }
    if (code === 0x2595) {
      const w = Math.max(1, Math.round(cw / 8))
      ctx.fillRect(x + cw - w, y, w, ch)
      return true
    }
    const q = quadrantMask(code)
    if (q & 1) ctx.fillRect(x, y, leftW, topH)
    if (q & 2) ctx.fillRect(x + leftW, y, rightW, topH)
    if (q & 4) ctx.fillRect(x, y + topH, leftW, botH)
    if (q & 8) ctx.fillRect(x + leftW, y + topH, rightW, botH)
    return q !== 0
  }

  // Diagonals (╱ ╲ ╳).
  const diag = DIAG.get(code)
  if (diag) {
    ctx.fillStyle = color
    drawDiagGlyph(ctx, diag, x, y, cw, ch)
    return true
  }

  // Box drawing.
  const box = BOX.get(code)
  if (box) {
    ctx.fillStyle = color
    drawBoxArms(ctx, box, x, y, cw, ch)
    return true
  }
  return false
}

function quadrantMask(code) {
  switch (code) {
    case 0x2596: return 4 // ▖ LL
    case 0x2597: return 8 // ▗ LR
    case 0x2598: return 1 // ▘ UL
    case 0x2599: return 1 | 4 | 8 // ▙ UL+LL+LR
    case 0x259a: return 1 | 8 // ▚ UL+LR
    case 0x259b: return 1 | 2 | 4 // ▛
    case 0x259c: return 1 | 2 | 8 // ▜ UL+UR+LR
    case 0x259d: return 2 // ▝ UR
    case 0x259e: return 2 | 4 // ▞ UR+LL
    case 0x259f: return 2 | 4 | 8 // ▟ UR+LL+LR
    default: return 0
  }
}

// Approximate visual width in cells (wide CJK/fullwidth ranges count 2).
export function visualWidth(text) {
  let w = 0
  for (const ch of text) {
    w += isWide(ch.codePointAt(0)) ? 2 : 1
  }
  return w
}

export function isWide(c) {
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
    (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x20000 && c <= 0x3fffd)
}

// ---------------------------------------------------------------------------
// Pane painting
// ---------------------------------------------------------------------------

// Finds the character displayed at 0-based `col` on a WireRow (for the cursor
// glyph inversion).
function cellCharAt(row, col) {
  for (const run of row.runs || []) {
    let c = run.start_col
    for (const ch of run.text) {
      const w = isWide(ch.codePointAt(0)) ? 2 : 1
      if (col >= c && col < c + w) return ch
      c += w
    }
  }
  return ''
}

function rowSignature(row) {
  let sig = ''
  for (const s of row.bg_spans || []) sig += `B${s.start_col}-${s.end_col}${colorKey(s.color)};`
  for (const r of row.runs || []) sig += `R${r.start_col}${r.text}|${colorKey(r.fg)}|${colorKey(r.bg)}|${r.attrs};`
  return sig
}

function colorKey(wire) {
  if (wire == null || wire === 'Default') return 'D'
  if (wire.Indexed) return `i${wire.Indexed['0']}`
  if (wire.Rgb) return `r${wire.Rgb.r},${wire.Rgb.g},${wire.Rgb.b}`
  return String(wire)
}

// Paints one WirePaneFrame onto its canvas, redrawing changed rows only.
export function paintPaneFrame(canvas, frame, env) {
  const ctx = canvas.getContext('2d')
  const pal = env.palette
  const { cellW, cellH } = env
  const rows = frame.rows || []
  const rowCount = rows.length
  const canvasW = canvas.width
  const canvasH = canvas.height

  ctx.textBaseline = 'middle'

  // Full repaint when the canvas was resized or the row count changed
  // (resize race: frame dims may lag SetPaneSizes briefly).
  const resizeKey = `${canvasW}x${canvasH}x${rowCount}`
  if (canvas._resizeKey !== resizeKey) {
    canvas._resizeKey = resizeKey
    canvas._sigs = null
    ctx.fillStyle = pal.termBg
    ctx.fillRect(0, 0, canvasW, canvasH)
  }
  // Selection or hover-link changes force the affected rows to repaint.
  const selEpoch = env.selectionEpoch || 0
  if (canvas._selEpoch !== selEpoch) {
    canvas._selEpoch = selEpoch
    canvas._sigs = null
  }
  const palEpoch = env.paletteEpoch || 0
  if (canvas._palEpoch !== palEpoch) {
    canvas._palEpoch = palEpoch
    canvas._sigs = null
    ctx.fillStyle = pal.termBg
    ctx.fillRect(0, 0, canvasW, canvasH)
  }
  const hoverKey = env.hoverLink ? `${env.hoverLink.row}:${env.hoverLink.c0}:${env.hoverLink.c1}` : ''
  if (canvas._hoverKey !== hoverKey) {
    const prev = canvas._hoverKey
    canvas._hoverKey = hoverKey
    if (canvas._sigs) {
      for (const part of [prev, hoverKey]) {
        if (!part) continue
        const r = Number(part.split(':')[0])
        if (r < rowCount) canvas._sigs[r] = null
      }
    }
  }
  if (!canvas._sigs) canvas._sigs = new Array(rowCount).fill(null)
  const sigs = canvas._sigs

  // Force-repaint cursor rows when the cursor moves, blinks, changes shape,
  // or focus flips (hollow cursor).
  const curKey = `${frame.cursor_visible}|${frame.cursor_shape}|${env.blinkOn}|${env.focused}|${frame.cursor_row}|${frame.cursor_col}`
  const cursorRow = frame.cursor_visible && frame.cursor_row < rowCount ? frame.cursor_row : -1
  if (canvas._curKey !== curKey) {
    const prev = canvas._curRow
    if (prev != null && prev >= 0 && prev < rowCount) sigs[prev] = null
    canvas._curKey = curKey
  }
  canvas._curRow = cursorRow

  for (let r = 0; r < rowCount; r++) {
    const row = rows[r] || { bg_spans: [], runs: [] }
    const sig = rowSignature(row)
    const force = r === cursorRow
    if (!force && sigs[r] === sig) continue
    sigs[r] = sig
    const y = r * cellH
    ctx.fillStyle = pal.termBg
    ctx.fillRect(0, y, canvasW, cellH)
    for (const span of row.bg_spans || []) {
      ctx.fillStyle = colorOf(span.color, pal, false)
      ctx.fillRect(span.start_col * cellW, y, (span.end_col - span.start_col) * cellW, cellH)
    }
    paintRuns(ctx, row, y, cellW, cellH, pal, env)
    if (env.selection && r >= env.selection.r0 && r <= env.selection.r1) {
      const c0 = r === env.selection.r0 ? env.selection.c0 : 0
      const c1 = r === env.selection.r1 ? env.selection.c1 : (env.cols || 1e9)
      if (c1 >= c0) paintSelectionSpan(ctx, row, c0, c1, y, cellW, cellH, pal, env)
    }
    if (env.hoverLink && env.hoverLink.row === r) {
      ctx.fillStyle = pal.termFg
      ctx.fillRect(env.hoverLink.c0 * cellW, y + cellH - 2, (env.hoverLink.c1 - env.hoverLink.c0 + 1) * cellW, 1)
    }
    if (force) drawCursor(ctx, frame, y, cellW, cellH, pal, env)
  }
}

function paintRuns(ctx, row, rowY, cellW, cellH, pal, env) {
  const baseline = rowY + cellH / 2
  const runs = row.runs || []
  // Pass 1: paint all run backgrounds first so a following run's bg never
  // clips a preceding wide symbol (●, ○, ▸, ◆) or italic overhang.
  for (const run of runs) {
    const attrs = run.attrs | 0
    const bg = (attrs & ATTR.REVERSE) ? colorOf(run.fg, pal, true) : colorOf(run.bg, pal, false)
    if (bg !== pal.termBg || (attrs & ATTR.REVERSE)) {
      ctx.fillStyle = bg
      ctx.fillRect(run.start_col * cellW, rowY, visualWidth(run.text) * cellW, cellH)
    }
  }
  // Pass 2: paint glyphs and SGR decorations over all backgrounds.
  for (const run of runs) {
    const attrs = run.attrs | 0
    if (attrs & ATTR.HIDDEN) continue
    const fg = (attrs & ATTR.REVERSE) ? colorOf(run.bg, pal, false) : colorOf(run.fg, pal, true)
    const dim = (attrs & ATTR.DIM) !== 0
    ctx.globalAlpha = dim ? DIM_ALPHA : 1
    ctx.fillStyle = fg
    ctx.font = `${attrs & ATTR.BOLD ? 700 : 400} ${attrs & ATTR.ITALIC ? 'italic ' : ''}${env.fontPx}px ${FONT_STACK}`
    // Split the run: geometric glyphs at exact cell positions, text chunks via
    // fillText (monospace advance keeps column alignment).
    let chunkStart = -1
    let chunk = ''
    let cell = run.start_col
    const flushChunk = () => {
      if (chunk) ctx.fillText(chunk, chunkStart * cellW, baseline)
      chunk = ''
      chunkStart = -1
    }
    for (const ch of run.text) {
      const code = ch.codePointAt(0)
      if (drawGlyph(ctx, code, cell * cellW, rowY, cellW, cellH, fg)) {
        flushChunk()
      } else if (code > 0x7e) {
        // Non-ASCII symbols/Nerd Font glyphs may have wider advances than cellW;
        // draw individually so subsequent characters stay locked to the cell grid.
        flushChunk()
        ctx.fillText(ch, cell * cellW, baseline)
      } else {
        if (chunkStart < 0) chunkStart = cell
        chunk += ch
      }
      cell += isWide(code) ? 2 : 1
    }
    flushChunk()
    ctx.globalAlpha = 1
    if (attrs & (ATTR.UNDERLINE | ATTR.UNDERCURL | ATTR.STRIKE | ATTR.OVERLINE)) {
      drawDecorations(ctx, attrs, run.start_col, cell, rowY, cellW, cellH, fg)
    }
  }
}

function drawDecorations(ctx, attrs, startCol, endCell, rowY, cellW, cellH, fg) {
  ctx.fillStyle = fg
  ctx.globalAlpha = (attrs & ATTR.DIM) ? DIM_ALPHA : 1
  const t = Math.max(1, Math.round(cellH / 14))
  const width = (endCell - startCol) * cellW
  const x = startCol * cellW
  if (attrs & ATTR.UNDERLINE) ctx.fillRect(x, rowY + cellH - t * 1.5, width, t)
  if (attrs & ATTR.UNDERCURL) {
    const r = Math.max(1.5, t * 1.2)
    const y = rowY + cellH - t * 1.5 - r * 0.4
    const n = Math.max(1, Math.round(width / (r * 2)))
    ctx.beginPath()
    for (let i = 0; i < n; i++) {
      const cx = x + i * r * 2 + r
      ctx.moveTo(cx - r, y + r * 0.5)
      ctx.arc(cx, y + r * 0.5, r, Math.PI, 0, false)
    }
    ctx.lineWidth = Math.max(1, t - 1)
    ctx.strokeStyle = fg
    ctx.stroke()
    ctx.lineWidth = 0
  }
  if (attrs & ATTR.STRIKE) ctx.fillRect(x, rowY + cellH / 2 - t / 2, width, t)
  if (attrs & ATTR.OVERLINE) ctx.fillRect(x, rowY + t * 0.5, width, t)
  ctx.globalAlpha = 1
}

// DECSCUSR shapes: 0 default (block), 1 block-blink, 2 block, 3/4 underline,
// 5/6 bar; odd shapes blink, unfocused draws a hollow outline instead.
function drawCursor(ctx, frame, rowY, cellW, cellH, pal, env) {
  if (!frame.cursor_visible) return
  const shape = frame.cursor_shape | 0
  const x = frame.cursor_col * cellW
  if (!env.focused) {
    ctx.strokeStyle = pal.termFg
    ctx.lineWidth = 1
    ctx.strokeRect(x + 0.5, rowY + 0.5, cellW - 1, cellH - 1)
    ctx.lineWidth = 0
    return
  }
  if ((shape === 1 || shape === 3 || shape === 5) && !env.blinkOn) return
  ctx.fillStyle = pal.cursorBg
  if (shape === 3 || shape === 4) {
    const h = Math.max(2, Math.round(cellH / 6))
    ctx.fillRect(x, rowY + cellH - h, cellW, h)
    return
  }
  if (shape === 5 || shape === 6) {
    const bar = Math.max(2, Math.round(cellW / 5))
    ctx.fillRect(x, rowY, bar, cellH)
    return
  }
  // Block (shape 0, 1, 2)
  ctx.fillRect(x, rowY, cellW, cellH)
  const row = (frame.rows || [])[frame.cursor_row]
  const ch = row ? cellCharAt(row, frame.cursor_col) : ''
  if (ch) {
    ctx.fillStyle = pal.cursorFg
    ctx.font = `400 ${env.fontPx}px ${FONT_STACK}`
    ctx.fillText(ch, x, rowY + cellH / 2)
  }
}

// Selection overlay: fill the selected span, then redraw its glyphs in
// selectionFg so text stays legible over the highlight.
function paintSelectionSpan(ctx, row, c0, c1, rowY, cellW, cellH, pal, env) {
  ctx.fillStyle = pal.selection
  ctx.fillRect(c0 * cellW, rowY, (c1 - c0 + 1) * cellW, cellH)
  const fgSel = pal.selectionFg
  const baseline = rowY + cellH / 2
  let chunk = ''
  let chunkStart = -1
  const flushChunk = () => {
    if (chunk) ctx.fillText(chunk, chunkStart * cellW, baseline)
    chunk = ''
    chunkStart = -1
  }
  for (const run of row.runs || []) {
    // Cells advance within each run from its own start column; resetting per
    // run keeps sparse/indented rows aligned with the painted columns.
    let cell = run.start_col
    ctx.fillStyle = fgSel
    ctx.font = `${run.attrs & ATTR.BOLD ? 700 : 400} ${run.attrs & ATTR.ITALIC ? 'italic ' : ''}${env.fontPx}px ${FONT_STACK}`
    for (const ch of run.text) {
      const code = ch.codePointAt(0)
      const wCells = isWide(code) ? 2 : 1
      if (cell + wCells - 1 >= c0 && cell <= c1) {
        if (drawGlyph(ctx, code, cell * cellW, rowY, cellW, cellH, fgSel)) {
          flushChunk()
        } else if (code > 0x7e) {
          flushChunk()
          ctx.fillText(ch, cell * cellW, baseline)
        } else {
          if (chunkStart < 0) chunkStart = cell
          chunk += ch
        }
      }
      cell += wCells
    }
    flushChunk()
  }
}

// Finds the OSC 8 hyperlink span covering 0-based (col, row), if any.
export function linkAt(rows, col, row) {
  const r = rows[row]
  if (!r || !r.links) return null
  for (const link of r.links) {
    if (col >= link.start_col && col < link.end_col) return link
  }
  return null
}
