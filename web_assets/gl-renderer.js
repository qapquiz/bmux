// bmux web — WebGL2 instanced glyph-atlas pane renderer (P4.3).
// Shares color/glyph helpers from renderer.js with zero duplication, packs
// glyphs lazily into a 1024x1024 RGBA8 atlas via texSubImage2D (zero
// getImageData readback), and renders each frame in 2-3 instanced draw calls.

import {
  FONT_STACK, ATTR, isWide, visualWidth, hasCustomGlyph, drawGlyph,
  colorRgb, paletteRgb, paintPaneFrame,
} from './renderer.js'

const ATLAS_SIZE = 1024
const FLOATS_PER_QUAD = 8   // a_rect(4) + a_color(4)
const FLOATS_PER_GLYPH = 12 // a_rect(4) + a_uv(4) + a_color(4)
const DIM_ALPHA = 0.6

// True for pictographic/emoji code points or variation-selector emoji sequences,
// keeping BMP symbols (✓, ◆, ✕, ⠋, box drawing, braille) monochrome-tinted.
export function isColorEmoji(ch, code = ch ? ch.codePointAt(0) : 0) {
  return code >= 0x1f300 || (typeof ch === 'string' && ch.includes('\ufe0f'))
}

// Pure shelf rectangle packer with configurable padding (default 1 px) so
// neighboring glyphs never bleed into each other.
export class AtlasPacker {
  constructor(width = ATLAS_SIZE, height = ATLAS_SIZE, padding = 1) {
    this.width = width
    this.height = height
    this.padding = padding
    this.x = 0
    this.y = 0
    this.shelfH = 0
  }

  alloc(w, h) {
    if (w <= 0 || h <= 0 || w > this.width || h > this.height) return null
    if (this.x + w > this.width) {
      this.y += this.shelfH + this.padding
      this.x = 0
      this.shelfH = 0
    }
    if (this.y + h > this.height) return null
    const pos = { x: this.x, y: this.y }
    this.x += w + this.padding
    if (h > this.shelfH) this.shelfH = h
    return pos
  }

  reset() {
    this.x = 0
    this.y = 0
    this.shelfH = 0
  }
}

const QUAD_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_color;
uniform vec2 u_res;
out vec4 v_color;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 px = a_rect.xy + corner * a_rect.zw;
  vec2 clip = (px / u_res) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = a_color;
}`

const QUAD_FS = `#version 300 es
precision highp float;
in vec4 v_color;
out vec4 outColor;
void main() {
  outColor = v_color;
}`

const GLYPH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_uv;
layout(location = 2) in vec4 a_color;
uniform vec2 u_res;
out vec2 v_uv;
out vec4 v_color;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 px = a_rect.xy + corner * a_rect.zw;
  vec2 clip = (px / u_res) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, corner);
  v_color = a_color;
}`

const GLYPH_FS = `#version 300 es
precision highp float;
uniform sampler2D u_atlas;
in vec2 v_uv;
in vec4 v_color;
out vec4 outColor;
void main() {
  vec4 tex = texture(u_atlas, v_uv);
  if (v_color.a >= 0.0) {
    outColor = vec4(v_color.rgb, v_color.a * tex.a);
  } else {
    outColor = vec4(tex.rgb, tex.a * (-v_color.a));
  }
}`

function compileShader(gl, type, src) {
  const sh = gl.createShader(type)
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) || 'shader compile failed'
    gl.deleteShader(sh)
    throw new Error(info)
  }
  return sh
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) || 'program link failed'
    gl.deleteProgram(prog)
    throw new Error(info)
  }
  return prog
}

function makeBufferState(gl, initialFloats) {
  return {
    data: new Float32Array(initialFloats),
    len: 0,
    gpuCapBytes: 0,
    vbo: gl.createBuffer(),
  }
}

function ensureCap(buf, extraFloats) {
  const need = buf.len + extraFloats
  if (need <= buf.data.length) return
  let cap = buf.data.length * 2
  while (cap < need) cap *= 2
  const next = new Float32Array(cap)
  next.set(buf.data.subarray(0, buf.len))
  buf.data = next
}

function pushQuad(buf, x, y, w, h, r, g, b, a) {
  ensureCap(buf, FLOATS_PER_QUAD)
  const d = buf.data
  let o = buf.len
  d[o++] = x; d[o++] = y; d[o++] = w; d[o++] = h
  d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a
  buf.len = o
}

function pushGlyph(buf, x, y, w, h, u0, v0, u1, v1, r, g, b, a) {
  ensureCap(buf, FLOATS_PER_GLYPH)
  const d = buf.data
  let o = buf.len
  d[o++] = x; d[o++] = y; d[o++] = w; d[o++] = h
  d[o++] = u0; d[o++] = v0; d[o++] = u1; d[o++] = v1
  d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a
  buf.len = o
}

function appendSlice(buf, slice) {
  if (slice.length === 0) return
  ensureCap(buf, slice.length)
  buf.data.set(slice, buf.len)
  buf.len += slice.length
}

function uploadBuffer(gl, buf) {
  const bytes = buf.len * 4
  gl.bindBuffer(gl.ARRAY_BUFFER, buf.vbo)
  if (bytes > buf.gpuCapBytes) {
    const allocBytes = Math.max(bytes, buf.data.byteLength)
    gl.bufferData(gl.ARRAY_BUFFER, allocBytes, gl.DYNAMIC_DRAW)
    buf.gpuCapBytes = allocBytes
  }
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.data.subarray(0, buf.len))
}

export class GlPaneRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas
    this.backend = 'webgl2'
    this._onFallback = opts.onFallback || null
    this._disposed = false

    const gl = opts.gl || canvas?.getContext?.('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    })
    if (!gl) throw new Error('WebGL2 context unavailable')
    this.gl = gl

    this._onContextLost = (e) => {
      e.preventDefault()
      if (this._disposed) return
      if (this._onFallback) this._onFallback()
    }
    canvas?.addEventListener?.('webglcontextlost', this._onContextLost)

    this.quadProg = linkProgram(gl, QUAD_VS, QUAD_FS)
    this.glyphProg = linkProgram(gl, GLYPH_VS, GLYPH_FS)
    this.quadResLoc = gl.getUniformLocation(this.quadProg, 'u_res')
    this.glyphResLoc = gl.getUniformLocation(this.glyphProg, 'u_res')
    this.glyphAtlasLoc = gl.getUniformLocation(this.glyphProg, 'u_atlas')

    gl.useProgram(this.glyphProg)
    gl.uniform1i(this.glyphAtlasLoc, 0)

    this.bgBuf = makeBufferState(gl, 512 * FLOATS_PER_QUAD)
    this.glyphBuf = makeBufferState(gl, 2048 * FLOATS_PER_GLYPH)
    this.fgBuf = makeBufferState(gl, 256 * FLOATS_PER_QUAD)

    this.bgVao = this._makeVao(this.bgBuf.vbo, 2)
    this.fgVao = this._makeVao(this.fgBuf.vbo, 2)
    this.glyphVao = this._makeVao(this.glyphBuf.vbo, 3)

    this.atlasTex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    this.packer = new AtlasPacker(ATLAS_SIZE, ATLAS_SIZE, 1)
    this.glyphMap = new Map()
    this._rowCache = []
    this._atlasEpoch = 0
    this._metricsKey = ''

    this._scratch = opts.scratchCanvas || null
  }

  _makeVao(vbo, vec4Count) {
    const gl = this.gl
    const vao = gl.createVertexArray()
    const stride = vec4Count * 16
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    for (let loc = 0; loc < vec4Count; loc++) {
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, stride, loc * 16)
      gl.vertexAttribDivisor(loc, 1)
    }
    gl.bindVertexArray(null)
    return vao
  }

  _getScratch(tileW, tileH) {
    let c = this._scratch
    if (!c) {
      c = document.createElement('canvas')
      this._scratch = c
    }
    if (c.width !== tileW) c.width = tileW
    if (c.height !== tileH) c.height = tileH
    return c
  }

  _resetAtlas(clearTexture) {
    this.packer.reset()
    this.glyphMap.clear()
    this._rowCache.length = 0
    this._atlasEpoch++
    if (clearTexture) {
      const gl = this.gl
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ATLAS_SIZE, ATLAS_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
  }

  _ensureGlyph(ch, code, bold, italic, cellW, cellH, fontPx) {
    const key = `${ch}|${bold ? 1 : 0}|${italic ? 1 : 0}`
    let entry = this.glyphMap.get(key)
    if (entry) return entry

    const baseW = isWide(code) ? cellW * 2 : cellW
    const tileH = cellH
    let padLeft = 0
    let tileW = baseW
    const custom = hasCustomGlyph(code)
    const font = custom ? '' : `${bold ? 700 : 400} ${italic ? 'italic ' : ''}${fontPx}px ${FONT_STACK}`

    if (!custom) {
      // Measure actual glyph ink bounds so wide symbols (●, ○, ▸, ◆), emoji,
      // and italic overhangs never clip at cellW.
      const mCtx = this._getScratch(baseW, tileH).getContext('2d')
      mCtx.font = font
      mCtx.textBaseline = 'middle'
      const m = mCtx.measureText?.(ch)
      if (m) {
        padLeft = Math.min(cellW, Math.max(0, Math.ceil(m.actualBoundingBoxLeft || 0)))
        const right = Math.min(baseW + cellW * 2, Math.max(baseW, Math.ceil(m.actualBoundingBoxRight ?? m.width ?? 0)))
        tileW = padLeft + right
      }
    }

    const pos = this.packer.alloc(tileW, tileH)
    if (!pos) return null

    const scratch = this._getScratch(tileW, tileH)
    const ctx = scratch.getContext('2d')
    ctx.clearRect(0, 0, tileW, tileH)
    ctx.globalAlpha = 1
    ctx.textBaseline = 'middle'

    if (custom) {
      drawGlyph(ctx, code, 0, 0, cellW, cellH, '#ffffff')
    } else {
      ctx.fillStyle = '#ffffff'
      ctx.font = font
      ctx.fillText(ch, padLeft, cellH / 2)
    }

    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, pos.x, pos.y, gl.RGBA, gl.UNSIGNED_BYTE, scratch)

    entry = {
      padLeft,
      tileW,
      tileH,
      u0: pos.x / ATLAS_SIZE,
      v0: pos.y / ATLAS_SIZE,
      u1: (pos.x + tileW) / ATLAS_SIZE,
      v1: (pos.y + tileH) / ATLAS_SIZE,
    }
    this.glyphMap.set(key, entry)
    return entry
  }

  paint(frame, env) {
    if (this._disposed) return
    const gl = this.gl
    const pal = env.palette
    const palRgb = paletteRgb(pal)
    const termBg = palRgb.termBg
    const { cellW, cellH, fontPx } = env
    const canvasW = this.canvas.width
    const canvasH = this.canvas.height
    if (canvasW < 1 || canvasH < 1 || cellW < 1 || cellH < 1) return

    const metricsKey = `${cellW}|${cellH}|${fontPx}`
    if (this._metricsKey !== metricsKey) {
      if (this._metricsKey !== '') this._resetAtlas(true)
      this._metricsKey = metricsKey
    }

    const rows = frame.rows || []
    const rowCount = rows.length
    if (this._rowCache.length > rowCount) this._rowCache.length = rowCount

    const curRow = frame.cursor_visible && frame.cursor_row < rowCount ? frame.cursor_row : -1
    const shape = frame.cursor_shape | 0
    const blinkHidden = (shape === 1 || shape === 3 || shape === 5) && !env.blinkOn
    const hasSolidCursor = curRow >= 0 && env.focused && !blinkHidden && (shape === 0 || shape === 1 || shape === 2)

    for (let attempt = 0; attempt < 2; attempt++) {
      this.bgBuf.len = 0
      this.glyphBuf.len = 0
      this.fgBuf.len = 0
      let overflow = false

      for (let r = 0; r < rowCount; r++) {
        const row = rows[r] || { bg_spans: [], runs: [] }
        const isCursorRow = r === curRow
        const isSelRow = env.selection != null && r >= env.selection.r0 && r <= env.selection.r1
        const isHoverRow = env.hoverLink != null && env.hoverLink.row === r
        const cacheable = !isCursorRow && !isSelRow && !isHoverRow

        if (cacheable) {
          const cached = this._rowCache[r]
          if (
            cached &&
            cached.rowRef === row &&
            cached.pal === pal &&
            cached.atlasEpoch === this._atlasEpoch
          ) {
            appendSlice(this.bgBuf, cached.bg)
            appendSlice(this.glyphBuf, cached.glyphs)
            appendSlice(this.fgBuf, cached.fg)
            continue
          }
        }

        const bgStart = this.bgBuf.len
        const glyphStart = this.glyphBuf.len
        const fgStart = this.fgBuf.len
        const rowY = r * cellH

        let selC0 = 0
        let selC1 = -1
        if (isSelRow) {
          selC0 = r === env.selection.r0 ? env.selection.c0 : 0
          selC1 = r === env.selection.r1 ? env.selection.c1 : (env.cols || 1e9)
        }

        // Pass 1a: WireBgSpans
        for (const span of row.bg_spans || []) {
          const c = colorRgb(span.color, pal, false)
          pushQuad(this.bgBuf, span.start_col * cellW, rowY, (span.end_col - span.start_col) * cellW, cellH, c[0], c[1], c[2], 1)
        }

        // Pass 1b + Pass 2 + Pass 3a: WireRuns
        for (const run of row.runs || []) {
          const attrs = run.attrs | 0
          let fg = colorRgb(run.fg, pal, true)
          let bg = colorRgb(run.bg, pal, false)
          if (attrs & ATTR.REVERSE) [fg, bg] = [bg, fg]

          const wCells = visualWidth(run.text)

          if ((attrs & ATTR.REVERSE) || bg[0] !== termBg[0] || bg[1] !== termBg[1] || bg[2] !== termBg[2]) {
            pushQuad(this.bgBuf, run.start_col * cellW, rowY, wCells * cellW, cellH, bg[0], bg[1], bg[2], 1)
          }

          if (attrs & ATTR.HIDDEN) continue

          const bold = (attrs & ATTR.BOLD) !== 0
          const italic = (attrs & ATTR.ITALIC) !== 0
          const baseAlpha = (attrs & ATTR.DIM) ? DIM_ALPHA : 1
          let cell = run.start_col

          for (const ch of run.text) {
            const code = ch.codePointAt(0)
            const chCells = isWide(code) ? 2 : 1

            if (code !== 0x20 && code !== 0) {
              const gEntry = this._ensureGlyph(ch, code, bold, italic, cellW, cellH, fontPx)
              if (!gEntry) {
                if (attempt === 0) { overflow = true; break }
                cell += chCells
                continue
              }

              let gCol = fg
              let gAlpha = baseAlpha
              if (isCursorRow && hasSolidCursor && frame.cursor_col >= cell && frame.cursor_col < cell + chCells) {
                gCol = palRgb.cursorFg
                gAlpha = 1
              } else if (selC1 >= selC0 && cell + chCells - 1 >= selC0 && cell <= selC1) {
                gCol = palRgb.selectionFg
                gAlpha = 1
              }

              const signedAlpha = isColorEmoji(ch, code) ? -gAlpha : gAlpha
              pushGlyph(
                this.glyphBuf,
                cell * cellW - gEntry.padLeft, rowY, gEntry.tileW, gEntry.tileH,
                gEntry.u0, gEntry.v0, gEntry.u1, gEntry.v1,
                gCol[0], gCol[1], gCol[2], signedAlpha,
              )
            }
            cell += chCells
          }
          if (overflow) break

          if (attrs & (ATTR.UNDERLINE | ATTR.UNDERCURL | ATTR.STRIKE | ATTR.OVERLINE)) {
            this._pushDecorations(attrs, run.start_col, cell, rowY, cellW, cellH, fg, baseAlpha)
          }
        }
        if (overflow) break

        // Pass 1c: selection background
        if (isSelRow && selC1 >= selC0) {
          const sc = palRgb.selection
          pushQuad(this.bgBuf, selC0 * cellW, rowY, (selC1 - selC0 + 1) * cellW, cellH, sc[0], sc[1], sc[2], 1)
        }

        // Pass 1d: solid block cursor fill
        if (hasSolidCursor && isCursorRow) {
          const cc = palRgb.cursorBg
          pushQuad(this.bgBuf, frame.cursor_col * cellW, rowY, cellW, cellH, cc[0], cc[1], cc[2], 1)
        }

        // Pass 3b: OSC 8 hover link underline
        if (isHoverRow) {
          const tc = palRgb.termFg
          pushQuad(
            this.fgBuf,
            env.hoverLink.c0 * cellW, rowY + cellH - 2,
            (env.hoverLink.c1 - env.hoverLink.c0 + 1) * cellW, 1,
            tc[0], tc[1], tc[2], 1,
          )
        }

        // Pass 3c: non-block or unfocused hollow cursor
        if (isCursorRow && !hasSolidCursor) {
          const cx = frame.cursor_col * cellW
          if (!env.focused) {
            const tc = palRgb.termFg
            pushQuad(this.fgBuf, cx, rowY, cellW, 1, tc[0], tc[1], tc[2], 1)
            pushQuad(this.fgBuf, cx, rowY + cellH - 1, cellW, 1, tc[0], tc[1], tc[2], 1)
            if (cellH > 2) {
              pushQuad(this.fgBuf, cx, rowY + 1, 1, cellH - 2, tc[0], tc[1], tc[2], 1)
              pushQuad(this.fgBuf, cx + cellW - 1, rowY + 1, 1, cellH - 2, tc[0], tc[1], tc[2], 1)
            }
          } else if (!blinkHidden) {
            const cc = palRgb.cursorBg
            if (shape === 3 || shape === 4) {
              const h = Math.max(2, Math.round(cellH / 6))
              pushQuad(this.fgBuf, cx, rowY + cellH - h, cellW, h, cc[0], cc[1], cc[2], 1)
            } else if (shape === 5 || shape === 6) {
              const bar = Math.max(2, Math.round(cellW / 5))
              pushQuad(this.fgBuf, cx, rowY, bar, cellH, cc[0], cc[1], cc[2], 1)
            }
          }
        }

        if (cacheable) {
          this._rowCache[r] = {
            rowRef: row,
            pal,
            atlasEpoch: this._atlasEpoch,
            bg: this.bgBuf.data.slice(bgStart, this.bgBuf.len),
            glyphs: this.glyphBuf.data.slice(glyphStart, this.glyphBuf.len),
            fg: this.fgBuf.data.slice(fgStart, this.fgBuf.len),
          }
        }
      }

      if (!overflow) break
      this._resetAtlas(true)
    }

    gl.viewport(0, 0, canvasW, canvasH)
    gl.clearColor(termBg[0], termBg[1], termBg[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const drawPass = (prog, resLoc, vao, buf, count) => {
      if (count <= 0) return
      gl.useProgram(prog)
      gl.uniform2f(resLoc, canvasW, canvasH)
      gl.bindVertexArray(vao)
      uploadBuffer(gl, buf)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    }

    drawPass(this.quadProg, this.quadResLoc, this.bgVao, this.bgBuf, this.bgBuf.len / FLOATS_PER_QUAD)
    if (this.glyphBuf.len > 0) {
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex)
      drawPass(this.glyphProg, this.glyphResLoc, this.glyphVao, this.glyphBuf, this.glyphBuf.len / FLOATS_PER_GLYPH)
    }
    drawPass(this.quadProg, this.quadResLoc, this.fgVao, this.fgBuf, this.fgBuf.len / FLOATS_PER_QUAD)
  }

  _pushDecorations(attrs, startCol, endCell, rowY, cellW, cellH, fg, alpha) {
    const t = Math.max(1, Math.round(cellH / 14))
    const x = startCol * cellW
    const width = (endCell - startCol) * cellW
    if (width <= 0) return
    const [r, g, b] = fg
    if (attrs & ATTR.UNDERLINE) {
      pushQuad(this.fgBuf, x, rowY + cellH - t * 1.5, width, t, r, g, b, alpha)
    }
    if (attrs & ATTR.UNDERCURL) {
      const step = Math.max(2, Math.round(t * 2))
      const yBase = rowY + cellH - t * 1.5
      let cx = x
      let up = true
      while (cx < x + width) {
        const w = Math.min(step, x + width - cx)
        pushQuad(this.fgBuf, cx, up ? yBase - t : yBase, w, t, r, g, b, alpha)
        cx += step
        up = !up
      }
    }
    if (attrs & ATTR.STRIKE) {
      pushQuad(this.fgBuf, x, rowY + cellH / 2 - t / 2, width, t, r, g, b, alpha)
    }
    if (attrs & ATTR.OVERLINE) {
      pushQuad(this.fgBuf, x, rowY + t * 0.5, width, t, r, g, b, alpha)
    }
  }

  dispose() {
    if (this._disposed) return
    this._disposed = true
    this.canvas?.removeEventListener?.('webglcontextlost', this._onContextLost)
    const gl = this.gl
    gl.deleteProgram(this.quadProg)
    gl.deleteProgram(this.glyphProg)
    gl.deleteBuffer(this.bgBuf.vbo)
    gl.deleteBuffer(this.glyphBuf.vbo)
    gl.deleteBuffer(this.fgBuf.vbo)
    gl.deleteVertexArray(this.bgVao)
    gl.deleteVertexArray(this.glyphVao)
    gl.deleteVertexArray(this.fgVao)
    gl.deleteTexture(this.atlasTex)
    this.glyphMap.clear()
    this._rowCache.length = 0
    gl.getExtension?.('WEBGL_lose_context')?.loseContext?.()
  }
}

export function createPaneRenderer(canvas, mode = 'auto', onFallback) {
  if (mode !== '2d') {
    try {
      return new GlPaneRenderer(canvas, { onFallback })
    } catch {
      // Fall through to Canvas 2D on the same canvas when WebGL2 is unavailable.
    }
  }
  return {
    backend: '2d',
    paint(frame, env) { paintPaneFrame(canvas, frame, env) },
    dispose() {},
  }
}
