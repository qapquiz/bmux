// Pure-logic and mock-WebGL2 tests for web_assets/gl-renderer.js and
// shared helpers in web_assets/renderer.js — run with `node --test` (no npm).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AtlasPacker,
  isColorEmoji,
  GlPaneRenderer,
  createPaneRenderer,
} from '../web_assets/gl-renderer.js'
import {
  ATTR,
  isWide,
  drawGlyph,
  paintPaneFrame,
  parseCssRgb,
  colorRgb,
} from '../web_assets/renderer.js'
import { StatusBar, brailleSpinner } from '../web_assets/chrome.js'
import { THEMES } from '../web_assets/theme.js'

function approxRgb(actual, expected, eps = 1e-5) {
  assert.equal(actual.length, 3)
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `channel ${i}: ${actual[i]} vs ${expected[i]}`)
  }
}

test('AtlasPacker shelf packing, row wrap, 1 px padding no-overlap, full -> null, reset()', () => {
  const packer = new AtlasPacker(32, 32, 1)
  const rects = []
  // Row 0: 10px wide + 1px pad -> x = 0, 11, 22 (width 10 each -> ends at 10, 21, 32)
  const a = packer.alloc(10, 12)
  const b = packer.alloc(10, 12)
  const c = packer.alloc(10, 14)
  assert.deepEqual(a, { x: 0, y: 0 })
  assert.deepEqual(b, { x: 11, y: 0 })
  assert.deepEqual(c, { x: 22, y: 0 })
  rects.push({ ...a, w: 10, h: 12 }, { ...b, w: 10, h: 12 }, { ...c, w: 10, h: 14 })

  // Next alloc wraps to shelf at y = max(12,12,14) + 1 = 15.
  const d = packer.alloc(16, 15)
  assert.deepEqual(d, { x: 0, y: 15 })
  rects.push({ ...d, w: 16, h: 15 })

  // Remaining on shelf 1: x = 17, width 15 -> 16px wide wraps to y = 31, height 10 overflows 32 -> null.
  assert.equal(packer.alloc(16, 10), null)

  // Verify 1 px padding / no-overlap invariant across all allocated rectangles.
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const r1 = rects[i], r2 = rects[j]
      const sepX = r1.x + r1.w + 1 <= r2.x || r2.x + r2.w + 1 <= r1.x
      const sepY = r1.y + r1.h + 1 <= r2.y || r2.y + r2.h + 1 <= r1.y
      assert.ok(sepX || sepY, `rects ${i} and ${j} violate 1px padding`)
    }
  }

  // Invalid sizes return null.
  assert.equal(packer.alloc(0, 10), null)
  assert.equal(packer.alloc(33, 10), null)

  // reset() reuses space from (0, 0).
  packer.reset()
  assert.deepEqual(packer.alloc(10, 12), { x: 0, y: 0 })
})

test('parseCssRgb handles #RRGGBB, #RGB, and rgb(r,g,b)', () => {
  approxRgb(parseCssRgb('#ff8000'), [1, 128 / 255, 0])
  approxRgb(parseCssRgb('#0f0'), [0, 1, 0])
  approxRgb(parseCssRgb('#ABC'), [0xaa / 255, 0xbb / 255, 0xcc / 255])
  approxRgb(parseCssRgb('rgb(10, 20, 30)'), [10 / 255, 20 / 255, 30 / 255])
  approxRgb(parseCssRgb('rgba(255,0,127,0.5)'), [1, 0, 127 / 255])
})

test('colorRgb resolves Default, ANSI-16, xterm-256 cube & grayscale, and Rgb with palette caching', () => {
  const pal = { ...THEMES.dark }
  const fg0 = colorRgb('Default', pal, true)
  const bg0 = colorRgb('Default', pal, false)
  approxRgb(fg0, parseCssRgb(pal.termFg))
  approxRgb(bg0, parseCssRgb(pal.termBg))
  // Repeated lookup returns cached array identity without reallocating.
  assert.equal(colorRgb('Default', pal, true), fg0)
  assert.equal(colorRgb({ Indexed: { 0: 1 } }, pal, true), colorRgb({ Indexed: { 0: 1 } }, pal, true))
  approxRgb(colorRgb({ Indexed: { 0: 1 } }, pal, true), parseCssRgb(pal.ansi[1]))
  // xterm-256 cube index 196 = 16 + 5*36 + 0*6 + 0 -> rgb(255, 0, 0)
  approxRgb(colorRgb({ Indexed: { 0: 196 } }, pal, true), [1, 0, 0])
  // xterm-256 grayscale index 232 -> v = 8
  approxRgb(colorRgb({ Indexed: { 0: 232 } }, pal, true), [8 / 255, 8 / 255, 8 / 255])
  // xterm-256 grayscale index 255 -> v = 238
  approxRgb(colorRgb({ Indexed: { 0: 255 } }, pal, true), [238 / 255, 238 / 255, 238 / 255])
  // Truecolor Rgb
  approxRgb(colorRgb({ Rgb: { r: 12, g: 34, b: 56 } }, pal, true), [12 / 255, 34 / 255, 56 / 255])
  // Frozen palette does not throw and caches cleanly via WeakMap
  const frozenPal = Object.freeze({ ...THEMES.dark })
  const frozenFg = colorRgb('Default', frozenPal, true)
  approxRgb(frozenFg, parseCssRgb(frozenPal.termFg))
  assert.equal(colorRgb('Default', frozenPal, true), frozenFg)
})

test('isColorEmoji distinguishes color emoji from BMP symbols, box/braille, and CJK', () => {
  assert.equal(isColorEmoji('🚀', '🚀'.codePointAt(0)), true)
  assert.equal(isColorEmoji('⚠️', '⚠️'.codePointAt(0)), true)
  assert.equal(isColorEmoji('a', 'a'.codePointAt(0)), false)
  assert.equal(isColorEmoji('✓', '✓'.codePointAt(0)), false)
  assert.equal(isColorEmoji('◆', '◆'.codePointAt(0)), false)
  assert.equal(isColorEmoji('✕', '✕'.codePointAt(0)), false)
  assert.equal(isColorEmoji('⠋', '⠋'.codePointAt(0)), false)
  assert.equal(isColorEmoji('─', '─'.codePointAt(0)), false)
  assert.equal(isColorEmoji('你', '你'.codePointAt(0)), false)
  assert.equal(isWide('你'.codePointAt(0)), true)
})

function makeMockGl() {
  const counts = {
    shadersCompiled: 0, programsLinked: 0, texSubImage2D: 0,
    bufferData: 0, bufferSubData: 0, drawCalls: [],
    deletedPrograms: 0, deletedBuffers: 0, deletedVaos: 0,
    deletedTextures: 0, deletedShaders: 0, loseContextCalls: 0,
  }
  const noop = () => {}
  const base = {
    createShader: (type) => ({ type }),
    compileShader: () => { counts.shadersCompiled++ },
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => { counts.deletedShaders++ },
    createProgram: () => ({ id: counts.programsLinked + 1 }),
    linkProgram: () => { counts.programsLinked++ },
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => { counts.deletedPrograms++ },
    getUniformLocation: (_p, name) => ({ name }),
    createBuffer: () => ({ buf: true }),
    bufferData: (_t, size) => { counts.bufferData++; counts.lastBufferDataSize = size },
    bufferSubData: () => { counts.bufferSubData++ },
    deleteBuffer: () => { counts.deletedBuffers++ },
    createVertexArray: () => ({ vao: true }),
    deleteVertexArray: () => { counts.deletedVaos++ },
    createTexture: () => ({ tex: true }),
    texSubImage2D: () => { counts.texSubImage2D++ },
    deleteTexture: () => { counts.deletedTextures++ },
    drawArraysInstanced: (mode, first, vertCount, instCount) => {
      counts.drawCalls.push({ mode, first, vertCount, instCount })
    },
    getExtension: (name) => name === 'WEBGL_lose_context'
      ? { loseContext: () => { counts.loseContextCalls++ } }
      : null,
  }
  const gl = new Proxy(base, {
    get: (t, k) => (k in t ? t[k] : typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? k : noop),
  })
  return { gl, counts }
}

function makeMockScratch() {
  const fillTexts = []
  const noop = () => {}
  const ctx = new Proxy(
    { globalAlpha: 1, textBaseline: 'alphabetic', fillStyle: '#000', font: '', fillText: (ch) => { fillTexts.push(ch) } },
    { get: (t, k) => (k in t ? t[k] : noop) },
  )
  return { width: 0, height: 0, fillTexts, getContext: () => ctx }
}

function makeMockCanvas(width = 800, height = 480) {
  const listeners = new Map()
  return {
    width, height, listeners,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev, fn) => { if (listeners.get(ev) === fn) listeners.delete(ev) },
  }
}

function makeEnv(overrides = {}) {
  return {
    palette: THEMES.dark, cellW: 10, cellH: 20, fontPx: 14,
    blinkOn: true, focused: true, paletteEpoch: 0, selection: null, hoverLink: null, cols: 80,
    ...overrides,
  }
}

test('GlPaneRenderer mock-WebGL2 smoke: compile, glyph dedup, 2-3 draw calls, buffer reuse, row-ref cache, dispose', () => {
  const { gl, counts } = makeMockGl()
  const scratch = makeMockScratch()
  const mockCanvas = makeMockCanvas()

  const renderer = new GlPaneRenderer(mockCanvas, { gl, scratchCanvas: scratch })
  assert.equal(counts.shadersCompiled, 4)
  assert.equal(counts.programsLinked, 2)
  assert.equal(mockCanvas.listeners.has('webglcontextlost'), true)

  const row0 = {
    bg_spans: [{ start_col: 0, end_col: 5, color: { Rgb: { r: 20, g: 30, b: 40 } } }],
    runs: [{
      start_col: 0,
      text: 'aab✓🚀',
      fg: 'Default',
      bg: 'Default',
      attrs: ATTR.UNDERLINE,
    }],
  }
  const row1 = {
    bg_spans: [],
    runs: [{
      start_col: 0,
      text: 'a─',
      fg: { Indexed: { 0: 2 } },
      bg: { Indexed: { 0: 4 } },
      attrs: 0,
    }],
  }
  const frame = {
    cursor_visible: true,
    cursor_row: 1,
    cursor_col: 1,
    cursor_shape: 2, // block
    rows: [row0, row1],
  }
  const env = makeEnv()

  // Frame 1: 'a' appears 3 times across row0 & row1, uploaded ONCE; 'b', '✓', '🚀', '─' each once -> 5 uploads.
  renderer.paint(frame, env)
  assert.equal(counts.texSubImage2D, 5)
  // '─' uses drawGlyph, while 'a', 'b', '✓', '🚀' use fillText.
  assert.deepEqual(scratch.fillTexts, ['a', 'b', '✓', '🚀'])
  // 3 draw calls: bgQuads (bg_span + run1.bg + solid block cursor = 3), glyphs (7 non-space), fgQuads (underline = 1).
  assert.equal(counts.drawCalls.length, 3)
  assert.equal(counts.drawCalls[0].instCount, 3)
  assert.equal(counts.drawCalls[1].instCount, 7)
  assert.equal(counts.drawCalls[2].instCount, 1)
  // Index 4 ('🚀') must carry negative alpha (-1) for full-color emoji path.
  assert.equal(renderer.glyphBuf.data[4 * 12 + 11], -1)
  // Index 3 ('✓') and index 6 ('─') are monochrome, so positive alpha (+1) tinted path.
  assert.equal(renderer.glyphBuf.data[3 * 12 + 11], 1)
  assert.equal(renderer.glyphBuf.data[6 * 12 + 11], 1)

  const bufferDataAfterF1 = counts.bufferData
  const subDataAfterF1 = counts.bufferSubData

  // Frame 2: same row0 reference hits row cache (0 new texSubImage2D uploads, no bufferData reallocations!).
  counts.drawCalls.length = 0
  renderer.paint(frame, env)
  assert.equal(counts.texSubImage2D, 5)
  assert.equal(counts.bufferData, bufferDataAfterF1)
  assert.equal(counts.bufferSubData, subDataAfterF1 + 3)
  assert.equal(counts.drawCalls.length, 3)

  // Frame 3: unfocused bar cursor / no decorations -> 2 draw calls when fgQuads or bgQuads is empty.
  counts.drawCalls.length = 0
  const frameNoDeco = {
    cursor_visible: false,
    cursor_row: 0,
    cursor_col: 0,
    cursor_shape: 0,
    rows: [row1],
  }
  renderer.paint(frameNoDeco, env)
  // row1 has bgQuad (1) and glyphs (2), zero fgQuads -> exactly 2 drawArraysInstanced calls!
  assert.equal(counts.drawCalls.length, 2)

  // Buffer growth test: push enough bg quads to exceed initial 512-quad staging capacity.
  const hugeRow = {
    bg_spans: Array.from({ length: 600 }, (_, i) => ({
      start_col: i,
      end_col: i + 1,
      color: { Rgb: { r: 1, g: 2, b: 3 } },
    })),
    runs: [],
  }
  renderer.paint({ cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0, rows: [hugeRow] }, env)
  assert.ok(renderer.bgBuf.data.length >= 600 * 8)
  assert.ok(counts.bufferData > bufferDataAfterF1)

  // Dispose releases all GL resources, detaches contextlost listener, and drops the WebGL slot.
  renderer.dispose()
  assert.equal(mockCanvas.listeners.has('webglcontextlost'), false)
  assert.equal(counts.deletedPrograms, 2)
  assert.equal(counts.deletedBuffers, 3)
  assert.equal(counts.deletedVaos, 3)
  assert.equal(counts.deletedTextures, 1)
  assert.equal(counts.loseContextCalls, 1)
})

test('GlPaneRenderer resets atlas cleanly on metrics change and atlas overflow', () => {
  const { gl, counts } = makeMockGl()
  const scratch = makeMockScratch()
  const renderer = new GlPaneRenderer(makeMockCanvas(), { gl, scratchCanvas: scratch })

  // Fill with enough unique chars at huge tile size (cellW=400, cellH=400 -> max 4 tiles in 1024x1024).
  const envBig = makeEnv({ cellW: 400, cellH: 400 })
  renderer.paint({
    cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0,
    rows: [{ bg_spans: [], runs: [{ start_col: 0, text: 'abcde', fg: 'Default', bg: 'Default', attrs: 0 }] }],
  }, envBig)
  // Overflow occurred after 4 tiles, triggering atlas reset + re-pack from row 0 (up to 4 tiles fit in fresh atlas).
  assert.ok(renderer._atlasEpoch >= 1)
  assert.ok(renderer.glyphMap.size <= 4)

  // Metrics change resets atlas and clears glyphMap.
  const prevEpoch = renderer._atlasEpoch
  const envSmall = { ...envBig, cellW: 10, cellH: 20 }
  renderer.paint({
    cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0,
    rows: [{ bg_spans: [], runs: [{ start_col: 0, text: 'x', fg: 'Default', bg: 'Default', attrs: 0 }] }],
  }, envSmall)
  assert.equal(renderer._atlasEpoch, prevEpoch + 1)
  assert.equal(renderer.glyphMap.size, 1)
  assert.equal(renderer.glyphMap.has('x|0|0'), true)
  assert.ok(counts.texSubImage2D > 0)
  renderer.dispose()
})

test('createPaneRenderer falls back cleanly to 2d when WebGL2 returns null', () => {
  let ctx2dCalled = 0
  const mock2d = {
    fillStyle: '',
    textBaseline: 'middle',
    fillRect: () => {},
  }
  const canvas = {
    width: 100,
    height: 40,
    getContext: (kind) => {
      if (kind === 'webgl2') return null
      if (kind === '2d') { ctx2dCalled++; return mock2d }
      return null
    },
  }
  const r = createPaneRenderer(canvas, 'auto')
  assert.equal(r.backend, '2d')
  r.paint({ cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0, rows: [] }, {
    palette: THEMES.dark, cellW: 10, cellH: 20, fontPx: 14, blinkOn: true, focused: true,
  })
  assert.equal(ctx2dCalled, 1)
  r.dispose()
})

test('GlPaneRenderer solid block cursor only inverts glyph fg on cursor row, not other rows at cursor_col', () => {
  const { gl } = makeMockGl()
  const scratch = makeMockScratch()
  const renderer = new GlPaneRenderer(makeMockCanvas(200, 80), { gl, scratchCanvas: scratch })

  const pal = Object.freeze({ ...THEMES.dark })
  const cursorFg = parseCssRgb(pal.cursorFg)
  const termFg = parseCssRgb(pal.termFg)

  const frame = {
    cursor_visible: true,
    cursor_row: 0,
    cursor_col: 0,
    cursor_shape: 2, // solid block
    rows: [
      { bg_spans: [], runs: [{ start_col: 0, text: 'AB', fg: 'Default', bg: 'Default', attrs: 0 }] },
      { bg_spans: [], runs: [{ start_col: 0, text: 'CD', fg: 'Default', bg: 'Default', attrs: 0 }] },
    ],
  }
  const env = makeEnv({ palette: pal, cols: 20 })

  renderer.paint(frame, env)
  // 4 glyphs emitted in order: (0,0)='A', (0,1)='B', (1,0)='C', (1,1)='D'
  assert.equal(renderer.glyphBuf.len, 4 * 12)
  const glyphColorAt = (idx) => [
    renderer.glyphBuf.data[idx * 12 + 8],
    renderer.glyphBuf.data[idx * 12 + 9],
    renderer.glyphBuf.data[idx * 12 + 10],
  ]
  // Row 0 col 0 gets cursorFg; row 0 col 1, row 1 col 0, row 1 col 1 keep termFg.
  approxRgb(glyphColorAt(0), cursorFg)
  approxRgb(glyphColorAt(1), termFg)
  approxRgb(glyphColorAt(2), termFg)
  approxRgb(glyphColorAt(3), termFg)

  // Also verify row-cache invalidates when palette object identity changes even with same paletteEpoch.
  const pal2 = Object.freeze({ ...THEMES.light })
  const lightTermFg = parseCssRgb(pal2.termFg)
  renderer.paint(frame, { ...env, palette: pal2 })
  approxRgb(glyphColorAt(2), lightTermFg)

  renderer.dispose()
})

test('drawGlyph renders block elements (U+2580..U+259F) with exact integer pixel partitions', () => {
  const capture = (code, cw, ch) => {
    const rects = []
    const ctx = { fillStyle: '', globalAlpha: 1, fillRect(x, y, w, h) { rects.push({ x, y, w, h }) } }
    assert.equal(drawGlyph(ctx, code, 0, 0, cw, ch, '#fff'), true)
    return rects
  }

  for (const [cw, ch] of [[10, 20], [9, 19]]) {
    const [upper] = capture(0x2580, cw, ch) // ▀
    const [lower] = capture(0x2584, cw, ch) // ▄
    assert.deepEqual(upper, { x: 0, y: 0, w: cw, h: Math.floor(ch / 2) })
    assert.deepEqual(lower, { x: 0, y: upper.h, w: cw, h: ch - upper.h })
    assert.deepEqual(capture(0x2588, cw, ch), [{ x: 0, y: 0, w: cw, h: ch }]) // █

    let prevH = 0
    for (let code = 0x2581; code <= 0x2588; code++) {
      const [r] = capture(code, cw, ch)
      assert.equal(r.y + r.h, ch)
      assert.ok(r.h >= prevH && r.h <= ch)
      prevH = r.h
    }

    const [left] = capture(0x258c, cw, ch)  // ▌
    const [right] = capture(0x2590, cw, ch) // ▐
    assert.deepEqual(left, { x: 0, y: 0, w: Math.round(cw / 2), h: ch })
    assert.deepEqual(right, { x: left.w, y: 0, w: cw - left.w, h: ch })

    // ▙ (UL+LL+LR) has LR, not UR; ▛ (UL+UR+LL) has UR, not LR.
    const q99 = capture(0x2599, cw, ch)
    const q9b = capture(0x259b, cw, ch)
    assert.ok(q99.some((r) => r.x === left.w && r.y === upper.h))
    assert.ok(!q99.some((r) => r.x === left.w && r.y === 0))
    assert.ok(q9b.some((r) => r.x === left.w && r.y === 0))
    assert.ok(!q9b.some((r) => r.x === left.w && r.y === upper.h))
  }
})

test('drawGlyph renders rounded box corners (╭╮╯╰) connecting cell edge midpoints', () => {
  const trace = (code) => {
    const ops = []
    const ctx = {
      fillStyle: '', strokeStyle: '', lineWidth: 0,
      beginPath() {},
      moveTo(x, y) { ops.push(['move', x, y]) },
      arcTo(x1, y1, x2, y2, r) { ops.push(['arcTo', x1, y1, x2, y2, r]) },
      lineTo(x, y) { ops.push(['line', x, y]) },
      stroke() { ops.push(['stroke', this.lineWidth]) },
    }
    assert.equal(drawGlyph(ctx, code, 0, 0, 10, 20, '#fff'), true)
    return ops
  }
  assert.deepEqual(trace(0x256d), [['move', 10, 10], ['arcTo', 5, 10, 5, 20, 5], ['line', 5, 20], ['stroke', 1]])
  assert.deepEqual(trace(0x256e), [['move', 0, 10], ['arcTo', 5, 10, 5, 20, 5], ['line', 5, 20], ['stroke', 1]])
  assert.deepEqual(trace(0x256f), [['move', 0, 10], ['arcTo', 5, 10, 5, 0, 5], ['line', 5, 0], ['stroke', 1]])
  assert.deepEqual(trace(0x2570), [['move', 10, 10], ['arcTo', 5, 10, 5, 0, 5], ['line', 5, 0], ['stroke', 1]])
})

test('GlPaneRenderer expands atlas tile for wide symbols (●, ○, ▸) and italic overhang', () => {
  const { gl } = makeMockGl()
  const draws = []
  const metrics = {
    '●': { width: 15.6, actualBoundingBoxLeft: -3, actualBoundingBoxRight: 13 },
    'f': { width: 7.8, actualBoundingBoxLeft: 1.2, actualBoundingBoxRight: 9.4 },
    'a': { width: 7.8, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 7 },
  }
  const noop = () => {}
  const ctx = new Proxy({
    globalAlpha: 1, textBaseline: 'alphabetic', fillStyle: '#000', font: '',
    measureText: (ch) => metrics[ch],
    fillText: (ch, x) => { draws.push({ ch, x, w: scratch.width }) },
  }, { get: (t, k) => (k in t ? t[k] : noop) })
  const scratch = { width: 0, height: 0, getContext: () => ctx }

  const renderer = new GlPaneRenderer(makeMockCanvas(320, 80), { gl, scratchCanvas: scratch })
  renderer.paint({
    cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0,
    rows: [{
      bg_spans: [],
      runs: [
        { start_col: 0, text: '● a', fg: 'Default', bg: 'Default', attrs: 0 },
        { start_col: 3, text: 'f', fg: 'Default', bg: 'Default', attrs: ATTR.ITALIC },
      ],
    }],
  }, makeEnv({ cellW: 8, cellH: 17, fontPx: 13 }))

  assert.deepEqual(draws, [{ ch: '●', x: 0, w: 13 }, { ch: 'a', x: 0, w: 8 }, { ch: 'f', x: 2, w: 12 }])
  assert.deepEqual(
    [0, 12, 24].map((o) => [renderer.glyphBuf.data[o], renderer.glyphBuf.data[o + 2]]),
    [[0, 13], [16, 8], [22, 12]],
  )
  renderer.dispose()
})

test('StatusBar.update animates braille spinner across ticks when panes are working', () => {
  const els = Object.fromEntries(['#mode-pill', '#status-session', '#status-counts', '#status-flash']
    .map((k) => [k, { textContent: '', className: '', dataset: {} }]))
  const bar = new StatusBar({ querySelector: (sel) => els[sel] })
  const sess = { session_name: 'dev', panes: [{ alive: true, status: { state: 'Working', needs_attention: false } }] }
  bar.update(sess, 'NORMAL', 0)
  assert.equal(els['#status-counts'].textContent, `${brailleSpinner(0)} 1 working`)
  bar.update(sess, 'NORMAL', 1)
  assert.equal(els['#status-counts'].textContent, `${brailleSpinner(1)} 1 working`)
  assert.notEqual(brailleSpinner(0), brailleSpinner(1))
})

test('Canvas 2D paintPaneFrame paints all run backgrounds before any run text', () => {
  const ops = []
  const ctx = {
    fillStyle: '', globalAlpha: 1, textBaseline: 'alphabetic', font: '',
    fillRect() { ops.push('rect') },
    fillText() { ops.push('text') },
  }
  const rowBg = { Rgb: { r: 24, g: 24, b: 24 } }
  paintPaneFrame({ width: 200, height: 40, getContext: () => ctx }, {
    cursor_visible: false, cursor_row: 0, cursor_col: 0, cursor_shape: 0,
    rows: [{
      bg_spans: [],
      runs: [
        { start_col: 0, text: '●', fg: { Rgb: { r: 80, g: 220, b: 140 } }, bg: rowBg, attrs: 0 },
        { start_col: 1, text: ' ', fg: 'Default', bg: rowBg, attrs: 0 },
        { start_col: 2, text: 'Ran', fg: { Rgb: { r: 230, g: 180, b: 60 } }, bg: rowBg, attrs: 1 },
      ],
    }],
  }, makeEnv({ cellW: 8, cellH: 17, fontPx: 13 }))
  assert.ok(ops.indexOf('text') > ops.lastIndexOf('rect'))
})
