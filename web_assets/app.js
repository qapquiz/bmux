// bmux web PWA shell — WebSocket client, connection state machine, Block seam
// with the pixel layout walker, keyboard/IME/paste input, and the native-feel
// chrome wiring (sidebar, status bar, triage overlay, dividers, selection,
// clipboard bridge, live theme sync). Zero-npm ES module served by `bmux web`.

import { applyTheme, currentTheme, activePalette, systemPrefersDark, THEME_NAMES } from './theme.js'
import { measureCellMetrics, linkAt, FONT_STACK } from './renderer.js'
import { createPaneRenderer } from './gl-renderer.js'
import { KeyRouter, accumulateWheel } from './keymap.js'
import { Sidebar, StatusBar, TriageOverlay, Toast, attentionCounts, actAsButton, brailleSpinner, paneDisplayName } from './chrome.js'
import { decodeBinaryFrameDelta } from './wire.js'

const MIN_DAEMON_VERSION = '0.1.15'
const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000]
const RECONNECT_MAX_MS = 5000
const PONG_TIMEOUT_MS = 5000

const HEADER_H = 22     // must match .block-header height in app.css
const DIVIDER_PX = 2    // crisp pixel gap between panes (SetSplitRatio span)
const PAD_X = 6         // terminal canvas inner padding, CSS px (keep in sync with .block canvas margins in app.css)
const PAD_Y = 4
let fontSizeCss = 13 // Ctrl+= / Ctrl+- / Ctrl+0 zooms; persisted in bmux.web.prefs
const BLINK_MS = 530
const SIDEBAR_TICK_MS = 120
const rendererParam = new URLSearchParams(location.search).get('renderer')
const rendererMode = rendererParam === '2d' || rendererParam === 'gl' ? rendererParam : 'auto'

// Mouse event kinds + selection kinds (wire constants).
const MOUSE = { PRESS: 0, RELEASE: 1, DRAG: 2, MOVE: 3, SCROLL_UP: 4, SCROLL_DOWN: 5 }
const SEL_KIND = { CHAR: 0, WORD: 1, LINE: 2 }

const $ = (id) => document.getElementById(id)

function setText(id, text) {
  const el = $(id)
  if (el.textContent !== text) el.textContent = text
}

function show(el, on) {
  el.hidden = !on
}

// --- persisted UI prefs (single localStorage key, best-effort) ---
const PREFS_KEY = 'bmux.web.prefs'
let prefs = loadPrefs()

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {} } catch { return {} }
}

function savePrefs(patch) {
  prefs = { ...prefs, ...patch }
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch {}
}

// Numeric-aware semver compare ("0.1.9" < "0.1.15").
export function compareVersions(a, b) {
  const pa = String(a).split('.')
  const pb = String(b).split('.')
  for (let i = 0; i < 3; i++) {
    const d = (Number(pa[i]) || 0) - (Number(pb[i]) || 0)
    if (d) return d
  }
  return 0
}

// ---------------------------------------------------------------------------
// Block seam — the shell owns chrome & pixel layout; each Block owns its
// content rect. Only BlockKind.Terminal exists today; future dynamic UI blocks
// (approvals, diffs, viewers) plug into the same workspace/zoom/focus system.
// ---------------------------------------------------------------------------

export const BlockKind = Object.freeze({ Terminal: 'terminal' })

export class BlockMeta {
  constructor({ id, workspaceId, title = '', subtitle = '', alive = false, zoomed = false, active = false, status = null, exitCode = null }) {
    this.id = id
    this.workspaceId = workspaceId
    this.title = title
    this.subtitle = subtitle
    this.alive = alive
    this.zoomed = zoomed
    this.active = active
    this.status = status
    this.exitCode = exitCode
  }
}

export class TerminalBlock {
  constructor(meta, onFallback) {
    this.kind = BlockKind.Terminal
    this.meta = meta
    this.root = document.createElement('div')
    this.root.className = 'block'
    this.header = document.createElement('div')
    this.header.className = 'block-header'
    this.dotEl = document.createElement('span')
    this.dotEl.className = 'dot'
    this.titleEl = document.createElement('span')
    this.titleEl.className = 'title'
    this.badgeEl = document.createElement('span')
    this.badgeEl.className = 'badge'
    this.header.append(this.dotEl, this.titleEl, this.badgeEl)
    this.canvas = document.createElement('canvas')
    this.root.append(this.header, this.canvas)
    this.rect = null
    this.contentRect = null
    this.cellDims = { cols: 0, rows: 0 }
    this.frame = null
    this._onFallback = onFallback || null
    this.renderer = createPaneRenderer(this.canvas, rendererMode, () => this.fallbackTo2d())
  }

  fallbackTo2d() {
    if (this.renderer && this.renderer.backend === '2d') return
    this.renderer?.dispose()
    const next = document.createElement('canvas')
    next.width = this.canvas.width
    next.height = this.canvas.height
    next.style.width = this.canvas.style.width
    next.style.height = this.canvas.style.height
    this.canvas.replaceWith(next)
    this.canvas = next
    this.renderer = createPaneRenderer(next, '2d')
    if (this._onFallback) this._onFallback(this)
  }

  dispose() {
    this.renderer?.dispose()
    this.renderer = null
    this.root.remove()
  }

  // The shell assigns each visible block its pixel rect; the terminal canvas
  // lives in the content rect below the block header. Pinning edge panes with
  // right/bottom: 0 avoids fractional-DPR overflow against #blocks' clip rect.
  layout(rect, contentRect, stageW, stageH) {
    this.rect = rect
    this.contentRect = contentRect
    const s = this.root.style
    const atRight = rect.x + rect.width === stageW
    const atBottom = rect.y + rect.height === stageH
    s.left = `${rect.x}px`
    s.top = `${rect.y}px`
    s.right = atRight ? '0' : ''
    s.width = atRight ? '' : `${rect.width}px`
    s.bottom = atBottom ? '0' : ''
    s.height = atBottom ? '' : `${rect.height}px`
  }

  renderHeader(tick = 0) {
    const m = this.meta
    this.dotEl.textContent = m.alive ? '●' : '○'
    this.dotEl.classList.toggle('active', m.active)
    const zoomTag = m.zoomed ? ' [Z]' : ''
    const scrollTag = m.scrollOffset > 0 ? ` [+${m.scrollOffset}]` : ''
    this.titleEl.textContent = `${m.title || `pane ${m.id}`}${zoomTag}${scrollTag}${m.subtitle ? ' — ' + m.subtitle : ''}`
    const st = m.status
    let badge = ''
    if (!m.alive) badge = `exit ${m.exitCode ?? '?'}`
    else if (st && st.state === 'Blocked') badge = `◆ ${st.kind || st.state.toLowerCase()}`
    else if (st && st.state === 'Error') badge = '✕ err'
    else if (st && st.state === 'Done' && st.needs_attention) badge = '✓ done'
    else if (st && st.state === 'Working') {
      const sp = brailleSpinner(tick)
      badge = st.progress != null ? `${sp} ${st.progress}%` : `${sp} run`
    }
    this.badgeEl.textContent = badge
    this.badgeEl.className = `badge st-${(!m.alive ? 'error' : (st?.state || 'idle')).toLowerCase()}`
    this.header.classList.toggle('active', m.active)
    this.root.classList.toggle('active', m.active)
    this.header.classList.toggle('blocked', m.alive && st?.state === 'Blocked')
    this.header.classList.toggle('error', !m.alive || (st?.state === 'Error' && st.needs_attention))
  }
}

// ---------------------------------------------------------------------------
// BlockHost — pixel layout, dividers, selection, mouse routing
// ---------------------------------------------------------------------------

export class BlockHost {
  constructor(stageEl, blocksEl, client) {
    this.stage = stageEl
    this.blocksEl = blocksEl
    this.client = client
    client.host = this
    this.blocks = new Map() // pane id -> TerminalBlock
    this.dividerEls = new Map() // "nodeId:axis" -> {el, span, nodeId, axis}
    this.cellW = 0
    this.cellH = 0
    this.fontPx = 0
    this.dpr = 1
    this.lastFrame = null
    this.lastSizes = new Map() // pane id -> {cols, rows}
    this.blinkOn = true
    this.focused = document.hasFocus()
    this.layoutRaf = 0
    this.selection = null // {paneId, anchor:[c,r], focus:[c,r], kind}
    this.selectionEpoch = 0
    this.paletteEpoch = 0
    this.lastClick = { time: 0, cell: null, count: 0 }
    this.dividerDrag = null
    this.lastRatioSent = null
    this.hoverLink = null
    this.spinTick = 0

    new ResizeObserver(() => this.scheduleLayout()).observe(this.stage)
    addEventListener('resize', () => this.scheduleLayout())
    addEventListener('focus', () => { this.focused = true; this.scheduleLayout() })
    addEventListener('blur', () => { this.focused = false; this.scheduleLayout() })
    this.watchDpr()
    document.fonts?.ready.then(() => { this.measureCells(); this.scheduleLayout() })
    setInterval(() => {
      this.blinkOn = !this.blinkOn
      if (this.lastFrame) this.scheduleLayout()
    }, BLINK_MS)
  }

  watchDpr() {
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    mq.addEventListener('change', () => {
      this.measureCells()
      this.scheduleLayout()
      this.watchDpr()
    }, { once: true })
  }

  measureCells() {
    this.dpr = window.devicePixelRatio || 1
    const m = measureCellMetrics(fontSizeCss, this.dpr)
    this.cellW = m.cellW
    this.cellH = m.cellH
    this.fontPx = m.fontPx
  }

  activePaneId() {
    const s = this.lastFrame && this.lastFrame.session
    return s ? s.active_pane : null
  }

  activeKittyEvents() {
    const p = this.activePaneFrame()
    return !!(p && p.kitty_event_types)
  }

  activePaneFrame() {
    const id = this.activePaneId()
    if (id == null || !this.lastFrame) return null
    return this.lastFrame.panes.find((f) => f.pane_id === id) || null
  }

  scheduleLayout() {
    if (this.layoutRaf) return
    this.layoutRaf = requestAnimationFrame(() => {
      this.layoutRaf = 0
      if (this.lastFrame) this.renderFrame(this.lastFrame)
    })
  }

  tickSpinners(tick) {
    this.spinTick = tick
    for (const block of this.blocks.values()) {
      if (block.meta.alive && block.meta.status?.state === 'Working') {
        block.renderHeader(tick)
      }
    }
  }

  // Syncs BlockMeta set from one RenderFrame payload, then walks the split
  // tree into pixel rects, paints dirty rows, syncs dividers, and reports
  // SetPaneSizes when any pane's integer (cols, rows) changed.
  renderFrame(f0) {
    this.lastFrame = f0
    const sess = f0.session
    const active = sess.workspaces.find((w) => w.id === sess.active_ws) || null
    const activeIds = new Set(active ? active.pane_ids : [])

    // A workspace switch cancels any in-flight divider drag / selection.
    if (this.dividerDrag && this.dividerDrag.wsId !== sess.active_ws) this.endDividerDrag()
    if (this.selection && this.selection.wsId !== sess.active_ws) this.clearSelection()

    for (const [id, block] of this.blocks) {
      if (!activeIds.has(id)) {
        block.dispose()
        this.blocks.delete(id)
        this.lastSizes.delete(id)
      }
    }
    for (const p of sess.panes) {
      if (!activeIds.has(p.id)) continue
      let block = this.blocks.get(p.id)
      if (!block) {
        block = new TerminalBlock(
          new BlockMeta({ id: p.id, workspaceId: p.workspace_id }),
          (b) => {
            this.wireCanvasMouse(b)
            this.scheduleLayout()
          },
        )
        this.blocks.set(p.id, block)
        this.blocksEl.append(block.root)
        this.wireBlockMouse(block)
      }
      const m = block.meta
      m.title = paneDisplayName(p)
      m.subtitle = p.status && p.status.app && p.status.app !== m.title ? p.status.app : ''
      m.alive = p.alive
      m.zoomed = active != null && active.zoomed_pane === p.id
      m.active = sess.active_pane === p.id
      m.status = p.status
      m.exitCode = p.exit_code
      m.scrollOffset = f0.panes.find((pf) => pf.pane_id === p.id)?.scroll_offset ?? 0
    }

    // Only panes in frame.panes are visible (the zoomed workspace streams the
    // zoomed pane alone); hide stale roots so they cannot stack on top of it.
    const visibleIds = new Set(f0.panes.map((p) => p.pane_id))
    for (const [id, block] of this.blocks) {
      block.root.style.display = visibleIds.has(id) ? '' : 'none'
    }

    this.layoutPanes(f0)
    if (this.onFrameRendered) this.onFrameRendered(f0)
  }

  layoutPanes(f0) {
    const { width, height } = this.stage.getBoundingClientRect()
    const W = Math.floor(width)
    const H = Math.floor(height)
    if (W < 1 || H < 1) return
    if (this.cellW === 0) this.measureCells()

    const { panes: rects, dividers } = this.computeRects(f0, W, H)
    this.syncDividers(dividers, f0.session.active_ws)
    const pal = activePalette()

    const sizes = []
    for (const [paneId, rect] of rects) {
      const block = this.blocks.get(paneId)
      if (!block) continue
      const content = {
        x: rect.x, y: rect.y + HEADER_H,
        width: rect.width, height: Math.max(1, rect.height - HEADER_H),
      }
      block.layout(rect, content, W, H)
      // Inner padding lives between .block edges and the canvas (see PAD_X/
      // PAD_Y and the .block canvas margins in app.css); cellFromEvent reads
      // the canvas rect, so the padding stays exact with no extra math.
      const canvasW = Math.max(1, content.width - 2 * PAD_X)
      const canvasH = Math.max(1, content.height - 2 * PAD_Y)
      const devW = Math.max(1, Math.round(canvasW * this.dpr))
      const devH = Math.max(1, Math.round(canvasH * this.dpr))
      if (block.canvas.width !== devW) block.canvas.width = devW
      if (block.canvas.height !== devH) block.canvas.height = devH
      block.canvas.style.width = `${canvasW}px`
      block.canvas.style.height = `${canvasH}px`
      block.cellDims = {
        cols: Math.max(1, Math.floor(devW / this.cellW)),
        rows: Math.max(1, Math.floor(devH / this.cellH)),
      }
      block.renderHeader(this.spinTick)
    }
    for (const p of f0.panes) {
      const block = this.blocks.get(p.pane_id)
      if (!block || !block.rect) continue
      block.frame = p
      const env = this.paintEnv(p.pane_id, block)
      block.renderer.paint(p, env)
      const prev = this.lastSizes.get(p.pane_id)
      if (!prev || prev.cols !== block.cellDims.cols || prev.rows !== block.cellDims.rows) {
        this.lastSizes.set(p.pane_id, { ...block.cellDims })
        sizes.push({ pane_id: p.pane_id, cols: block.cellDims.cols, rows: block.cellDims.rows })
      }
    }
    if (sizes.length && this.client && this.client.state === 'attached') {
      this.client.send({ SetPaneSizes: { sizes } })
    }

    // Anchor the hidden IME textarea at the active pane's cursor cell so
    // composition popups appear where the user is typing.
    const activeId = this.activePaneId()
    const block = activeId != null ? this.blocks.get(activeId) : null
    const frame = activeId != null && this.lastFrame
      ? this.lastFrame.panes.find((p) => p.pane_id === activeId)
      : null
    if (block && block.rect && frame) {
      const crect = block.canvas.getBoundingClientRect()
      const x = crect.left + (frame.cursor_col * this.cellW) / this.dpr
      const y = crect.top + (frame.cursor_row * this.cellH) / this.dpr
      const ime = $('ime')
      ime.style.left = `${Math.round(x)}px`
      ime.style.top = `${Math.round(y)}px`
    }
  }

  paintEnv(paneId, block) {
    let selection = null
    if (this.selection && this.selection.paneId === paneId) {
      const s = this.selection
      const [ac, ar] = s.anchor
      const [fc, fr] = s.focus
      const r0 = Math.min(ar, fr)
      const r1 = Math.max(ar, fr)
      const c0 = ar <= fr ? (ar === fr ? Math.min(ac, fc) : ac) : fc
      const c1 = ar <= fr ? (ar === fr ? Math.max(ac, fc) : fc) : ac
      const maxRow = (block.frame ? block.frame.rows.length : block.cellDims.rows) - 1
      selection = {
        r0: Math.max(0, Math.min(r0, maxRow)),
        r1: Math.max(0, Math.min(r1, maxRow)),
        c0, c1,
      }
    }
    const hover = this.hoverLink && this.hoverLink.paneId === paneId
      ? { row: this.hoverLink.row, c0: this.hoverLink.c0, c1: this.hoverLink.c1 }
      : null
    return {
      palette: activePalette(),
      cellW: this.cellW,
      cellH: this.cellH,
      fontPx: this.fontPx,
      blinkOn: this.blinkOn,
      focused: this.focused && block.meta.active,
      selectionEpoch: this.selectionEpoch,
      paletteEpoch: this.paletteEpoch,
      selection,
      hoverLink: hover,
      cols: block.cellDims.cols,
    }
  }

  // Native layout: ignore WirePaneFrame.rect entirely (TUI fallback); derive
  // every pane's pixel bounds from layout_tree, or give the zoomed pane the
  // whole stage. Also collects the divider gaps with their split spans.
  computeRects(f0, W, H) {
    const out = new Map()
    const dividers = []
    const active = f0.session.workspaces.find((w) => w.id === f0.session.active_ws)
    const zoomed = active ? active.zoomed_pane : null
    if (zoomed != null) {
      for (const p of f0.panes) out.set(p.pane_id, { x: 0, y: 0, width: W, height: H })
      return { panes: out, dividers }
    }
    const walk = (node, rect) => {
      if (node == null) return
      if (node.Leaf) {
        out.set(node.Leaf.pane_id, rect)
        return
      }
      const s = node.Split
      if (s.axis === 'Horizontal') {
        const inner = Math.max(1, rect.width - DIVIDER_PX)
        const firstW = Math.round(inner * s.ratio_permille / 1000)
        walk(s.first, { x: rect.x, y: rect.y, width: firstW, height: rect.height })
        dividers.push({
          key: `${s.node_id}:h`, nodeId: s.node_id, axis: 'Horizontal', wsId: f0.session.active_ws,
          x: rect.x + firstW, y: rect.y, w: DIVIDER_PX, h: rect.height, span: { ...rect },
        })
        walk(s.second, { x: rect.x + firstW + DIVIDER_PX, y: rect.y, width: Math.max(1, inner - firstW), height: rect.height })
      } else {
        const inner = Math.max(1, rect.height - DIVIDER_PX)
        const firstH = Math.round(inner * s.ratio_permille / 1000)
        walk(s.first, { x: rect.x, y: rect.y, width: rect.width, height: firstH })
        dividers.push({
          key: `${s.node_id}:v`, nodeId: s.node_id, axis: 'Vertical', wsId: f0.session.active_ws,
          x: rect.x, y: rect.y + firstH, w: rect.width, h: DIVIDER_PX, span: { ...rect },
        })
        walk(s.second, { x: rect.x, y: rect.y + firstH + DIVIDER_PX, width: rect.width, height: Math.max(1, inner - firstH) })
      }
    }
    walk(f0.layout_tree, { x: 0, y: 0, width: W, height: H })
    // Fallback (layout_tree absent): equal slices so nothing is unpainted.
    if (out.size === 0 && f0.panes.length > 0) {
      const n = f0.panes.length
      const slice = Math.floor(W / n)
      f0.panes.forEach((p, i) => {
        out.set(p.pane_id, { x: i * slice, y: 0, width: i === n - 1 ? W - i * slice : slice, height: H })
      })
    }
    return { panes: out, dividers }
  }

  syncDividers(dividers, wsId) {
    for (const [key, entry] of this.dividerEls) {
      if (!dividers.find((d) => d.key === key)) {
        entry.el.remove()
        this.dividerEls.delete(key)
      }
    }
    for (const d of dividers) {
      let entry = this.dividerEls.get(d.key)
      if (!entry) {
        const el = document.createElement('div')
        el.className = `divider ${d.axis === 'Horizontal' ? 'h' : 'v'}`
        el.addEventListener('pointerdown', (e) => this.startDividerDrag(e, d))
        this.blocksEl.append(el)
        entry = { el }
        this.dividerEls.set(d.key, entry)
      }
      const s = entry.el.style
      s.left = `${d.x}px`
      s.top = `${d.y}px`
      s.width = `${d.w}px`
      s.height = `${d.h}px`
      entry.span = d.span
      entry.nodeId = d.nodeId
      entry.axis = d.axis
      entry.wsId = d.wsId
    }
  }

  startDividerDrag(e, d) {
    if (this.dividerDrag) return
    e.preventDefault()
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
    this.dividerDrag = { ...d, pointerId: e.pointerId }
    this.lastRatioSent = null
    this.dividerEls.get(d.key)?.el.classList.add('dragging')
  }

  // Called from window pointermove/up while a drag is active.
  moveDividerDrag(e) {
    const drag = this.dividerDrag
    if (!drag || e.pointerId !== drag.pointerId) return
    const horizontal = drag.axis === 'Horizontal'
    const span = drag.span
    const inner = (horizontal ? span.width : span.height) - DIVIDER_PX
    const srect = this.stage.getBoundingClientRect()
    const pos = horizontal ? e.clientX - srect.left - span.x : e.clientY - srect.top - span.y
    const ratio = Math.max(100, Math.min(900, Math.round((pos * 1000) / Math.max(1, inner))))
    if (ratio !== this.lastRatioSent) {
      this.lastRatioSent = ratio
      this.client.send({ SetSplitRatio: { node_id: drag.nodeId, ratio_permille: ratio } })
    }
  }

  // `e` optional: a pointerup ends only its own drag; pointercancel/workspace
  // switches call it without an event to cancel unconditionally.
  endDividerDrag(e) {
    const drag = this.dividerDrag
    if (!drag || (e && e.pointerId !== drag.pointerId)) return
    this.dividerEls.get(drag.key)?.el.classList.remove('dragging')
    this.dividerDrag = null
    this.lastRatioSent = null
  }

  clearSelection() {
    if (!this.selection) return
    this.selection = null
    this.selectionEpoch++
    this.scheduleLayout()
  }

  // --- per-canvas mouse wiring (selection, child forwarding, links, wheel) ---

  wireCanvasMouse(block) {
    const canvas = block.canvas
    canvas.addEventListener('pointerdown', (e) => this.onBlockPointerDown(e, block))
    canvas.addEventListener('pointermove', (e) => this.onBlockPointerMove(e, block))
    canvas.addEventListener('pointerup', (e) => this.onBlockPointerUp(e, block))
    canvas.addEventListener('wheel', (e) => this.onBlockWheel(e, block), { passive: false })
  }

  wireBlockMouse(block) {
    this.wireCanvasMouse(block)
    block.header.addEventListener('pointerdown', () => this.focusIfInactive(block))
  }

  // Clicks on an unfocused pane canvas/header must also move daemon focus,
  // not just start a local selection drag.
  focusIfInactive(block) {
    if (block.meta.id !== this.activePaneId()) {
      this.client.send({ FocusPane: { pane_id: block.meta.id } })
    }
  }

  // 0-based pane cell from a pointer event, clamped to the pane's grid.
  cellFromEvent(e, block) {
    const rect = block.canvas.getBoundingClientRect()
    const col = Math.floor((e.clientX - rect.left) * this.dpr / this.cellW)
    const row = Math.floor((e.clientY - rect.top) * this.dpr / this.cellH)
    const rows = block.frame ? block.frame.rows.length : block.cellDims.rows
    return {
      col: Math.max(0, Math.min(block.cellDims.cols - 1, col)),
      row: Math.max(0, Math.min(rows - 1, row)),
    }
  }

  bypassMouse(e) {
    return e.shiftKey || e.altKey
  }

  onBlockPointerDown(e, block) {
    if (!block.frame) return
    const cell = this.cellFromEvent(e, block)
    const tracking = block.frame.mouse_tracking | 0
    const altScreen = block.frame.alt_screen

    // Ctrl+Click on an OSC 8 link opens it (http/https only).
    if (e.ctrlKey && e.button === 0) {
      const link = linkAt(block.frame.rows, cell.col, cell.row)
      if (link && /^https?:/i.test(link.uri)) {
        window.open(link.uri, '_blank', 'noopener,noreferrer')
        e.preventDefault()
        return
      }
    }

    // Shift/Alt bypass (or untracked child): bmux-side selection drag.
    if (e.button === 0 && (this.bypassMouse(e) || (tracking === 0 && !altScreen))) {
      e.preventDefault()
      canvasCapture(block, e)
      this.focusIfInactive(block)
      const now = Date.now()
      const same = this.lastClick.cell && this.lastClick.cell.col === cell.col && this.lastClick.cell.row === cell.row
      const count = same && now - this.lastClick.time < 400 ? this.lastClick.count + 1 : 1
      this.lastClick = { time: now, cell, count }
      if (count >= 2) {
        const kind = count === 2 ? SEL_KIND.WORD : SEL_KIND.LINE
        this.selection = { paneId: block.meta.id, wsId: this.lastFrame.session.active_ws, anchor: [cell.col, cell.row], focus: [cell.col, cell.row], kind }
        this.selectionEpoch++
        this.sendYankSelection()
        this.scheduleLayout()
      } else {
        this.clearSelection()
        this.selection = { paneId: block.meta.id, wsId: this.lastFrame.session.active_ws, anchor: [cell.col, cell.row], focus: [cell.col, cell.row], kind: SEL_KIND.CHAR }
        this.selectionEpoch++
        this.scheduleLayout()
      }
      this.dragSelecting = true
      return
    }

    // Child-tracking apps: forward press with focus so the daemon focuses it.
    if (tracking > 0 || altScreen) {
      e.preventDefault()
      canvasCapture(block, e)
      this.childMouseDrag = tracking >= 3
      this.sendMouse(block, MOUSE.PRESS, e, cell, true)
    }
  }

  onBlockPointerMove(e, block) {
    // Hover underline for OSC 8 links.
    if (block.frame && e.buttons === 0) {
      const cell = this.cellFromEvent(e, block)
      const link = linkAt(block.frame.rows, cell.col, cell.row)
      const next = link ? { paneId: block.meta.id, row: cell.row, c0: link.start_col, c1: link.end_col - 1, uri: link.uri } : null
      const changed = (next && (!this.hoverLink || this.hoverLink.uri !== next.uri || this.hoverLink.row !== next.row)) || (!next && this.hoverLink)
      if (changed) {
        this.hoverLink = next
        block.canvas.style.cursor = next ? 'pointer' : ''
        this.scheduleLayout()
      }
    }
    if (!block.frame) return
    const tracking = block.frame.mouse_tracking | 0
    if (this.dragSelecting && this.selection && this.selection.paneId === block.meta.id) {
      const cell = this.cellFromEvent(e, block)
      this.selection.focus = [cell.col, cell.row]
      this.selectionEpoch++
      this.scheduleLayout()
      return
    }
    if (tracking > 0 && this.childMouseDrag) {
      e.preventDefault()
      this.sendMouse(block, MOUSE.DRAG, e, this.cellFromEvent(e, block), false)
    }
  }

  onBlockPointerUp(e, block) {
    if (!block.frame) return
    const tracking = block.frame.mouse_tracking | 0
    if (this.dragSelecting) {
      this.dragSelecting = false
      const sel = this.selection
      if (sel && sel.kind === SEL_KIND.CHAR) {
        if (sel.anchor[0] !== sel.focus[0] || sel.anchor[1] !== sel.focus[1]) this.sendYankSelection()
        else this.clearSelection() // plain single click: drop the stray 1-cell highlight
      }
      return
    }
    this.childMouseDrag = false
    if (tracking >= 2) {
      e.preventDefault()
      this.sendMouse(block, MOUSE.RELEASE, e, this.cellFromEvent(e, block), false)
    }
  }

  onBlockWheel(e, block) {
    if (!block.frame) return
    e.preventDefault()
    if (!e.deltaY || e.ctrlKey) return
    const tracking = block.frame.mouse_tracking | 0
    const altScreen = block.frame.alt_screen
    const rows = block.frame.rows.length || block.cellDims.rows
    const cellHCss = this.cellH / this.dpr

    if (this.bypassMouse(e) || (tracking === 0 && !altScreen)) {
      const { steps, acc } = accumulateWheel(block._wheelAcc, e.deltaY, e.deltaMode, cellHCss, rows, 1)
      block._wheelAcc = acc
      if (steps !== 0) {
        this.client.send({ ScrollPane: { pane_id: block.meta.id, mode: 'delta', delta: steps } })
      }
      return
    }
    const { steps, acc } = accumulateWheel(block._childWheelAcc, e.deltaY, e.deltaMode, cellHCss, rows, 3)
    block._childWheelAcc = acc
    if (steps === 0) return
    const cell = this.cellFromEvent(e, block)
    const kind = steps > 0 ? MOUSE.SCROLL_UP : MOUSE.SCROLL_DOWN
    for (let i = Math.min(5, Math.abs(steps)); i > 0; i--) {
      this.sendMouse(block, kind, e, cell, false)
    }
  }

  sendMouse(block, kind, e, cell, focus) {
    this.client.send({
      PaneInput: {
        0: {
          Mouse: {
            pane_id: block.meta.id, focus, kind,
            button: e.button === 0 ? 0 : e.button === 1 ? 1 : e.button === 2 ? 2 : 3,
            col: cell.col, row: cell.row,
            mods: modsOf(e),
          },
        },
      },
    })
  }

  sendYankSelection() {
    const sel = this.selection
    if (!sel || !this.client) return
    this.client.send({
      YankSelection: {
        pane_id: sel.paneId,
        anchor_col: sel.anchor[0], anchor_row: sel.anchor[1],
        focus_col: sel.focus[0], focus_row: sel.focus[1],
        kind: sel.kind, anchor_scroll_offset: null,
      },
    })
  }
}

function canvasCapture(block, e) {
  try { block.canvas.setPointerCapture(e.pointerId) } catch {}
}

function modsOf(e) {
  let m = 0
  if (e.shiftKey) m |= 1
  if (e.altKey) m |= 2
  if (e.ctrlKey) m |= 4
  if (e.metaKey) m |= 32
  return m
}

// ---------------------------------------------------------------------------
// WebSocket client — Connecting -> Attached -> Disconnected with backoff
// reconnect. While attached, mutations stream without waiting for Ok; the
// daemon pushes urgent Frames instead.
// ---------------------------------------------------------------------------

export class WebMuxClient {
  constructor(host) {
    this.host = host
    this.state = 'disconnected'
    this.ws = null
    this.session = null // Pong payload {pid, session, version}
    this.backoffIdx = 0
    this.reconnectTimer = 0
    this.pongTimer = 0
    this.latestFrame = null
    this.frameRaf = 0
    this.detaching = false
    this.statusTimer = 0
    this.countdownTimer = 0
    this.hasEverAttached = false
    this.onFlash = null
    this.onYanked = null
  }

  start() {
    applyTheme(systemPrefersDark() ? 'dark' : 'light')
    addEventListener('pagehide', () => this.detach())
    this.connect()
  }

  connect() {
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.countdownTimer)
    this.setState('connecting')
    const ws = new WebSocket(`ws://${location.host}/ws${this.sessionQuery()}`)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      this.sendRaw('"Ping"')
      clearTimeout(this.pongTimer)
      this.pongTimer = setTimeout(() => this.fail('handshake timeout'), PONG_TIMEOUT_MS)
    }
    ws.onmessage = (e) => this.onMessage(e)
    ws.onclose = () => this.onClose()
    ws.onerror = () => {}
  }

  sessionQuery() {
    const src = new URLSearchParams(location.search)
    const out = new URLSearchParams()
    const sess = src.get('session')
    if (sess) out.set('session', sess)
    if (src.get('format') !== 'json') out.set('format', 'bin')
    const q = out.toString()
    return q ? `?${q}` : ''
  }

  sendRaw(text) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(text)
  }

  send(obj) {
    this.sendRaw(JSON.stringify(obj))
  }

  onMessage(e) {
    if (e.data instanceof ArrayBuffer) {
      const fd = decodeBinaryFrameDelta(e.data)
      if (fd) this.onFrameDelta(fd)
      return
    }
    let msg
    try {
      msg = JSON.parse(e.data)
    } catch {
      return
    }
    if (msg === 'Ok') return // detached mutation ack; nothing to do while streaming
    if (!msg || typeof msg !== 'object') return
    if (msg.Pong) return this.onPong(msg.Pong)
    if (msg.Frame) return this.onFrame(msg.Frame['0'])
    if (msg.FrameDelta) return this.onFrameDelta(msg.FrameDelta['0'])
    if (msg.Error) return this.flash(`daemon: ${msg.Error.message}`)
    if (msg.Yanked) return this.onYanked && this.onYanked(msg.Yanked)
    // Session / Event / PaneText / StatusList replies are unused until P3.
  }

  onPong(pong) {
    clearTimeout(this.pongTimer)
    if (!pong.version || compareVersions(pong.version, MIN_DAEMON_VERSION) < 0) {
      this.fail(`bmux daemon ${pong.version || '(unknown)'} is too old — need >= ${MIN_DAEMON_VERSION}`)
      return
    }
    this.session = pong
    this.backoffIdx = 0
    const chip = $('session-chip')
    chip.textContent = pong.session
    chip.hidden = false
    // Enter streaming mode; mutations below intentionally do not await acks.
    this.screenCache = new Map() // pane id -> WireRow[] (row-dirty mode)
    this.send({ Attach: { cols: 80, rows: 24, sidebar_visible: false, sidebar_width: 0, native_layout: true, row_diff: true } })
    this.send({ SetColorScheme: { light: activePalette().isLight } })
    this.setState('attached')
  }

  onFrame(f0) {
    // Full frame: refresh the row-dirty cache, then coalesce bursts (keep only
    // the latest frame per animation frame).
    this.screenCache = new Map()
    for (const p of f0.panes) this.screenCache.set(p.pane_id, p.rows)
    this.queueFrame(f0)
  }

  // Row-dirty delta (P4.1): splice changed rows into the cached screen and
  // merge cursor/scroll state into the last full frame's envelope. Structural
  // changes always arrive as full frames, so the envelope is authoritative
  // for session/layout; the delta only patches per-pane rows and cursor.
  onFrameDelta(fd) {
    const envelope = this.latestFrame || this.host.lastFrame
    if (!envelope) return // no full frame yet: daemon sends one first
    for (const pd of fd.panes) {
      const cached = this.screenCache.get(pd.pane_id)
      if (!cached) continue
      for (let i = 0; i < pd.row_idx.length; i++) cached[pd.row_idx[i]] = pd.rows[i]
      const pane = envelope.panes.find((p) => p.pane_id === pd.pane_id)
      if (!pane) continue
      pane.rows = cached
      pane.cursor_visible = pd.cursor_visible
      pane.cursor_row = pd.cursor_row
      pane.cursor_col = pd.cursor_col
      pane.cursor_shape = pd.cursor_shape
      pane.scrollback_len = pd.scrollback_len
      pane.scroll_offset = pd.scroll_offset
      pane.mouse_tracking = pd.mouse_tracking
      pane.alt_screen = pd.alt_screen
      pane.kitty_event_types = pd.kitty_event_types
    }
    envelope.seq = fd.seq
    this.queueFrame(envelope)
  }

  queueFrame(f0) {
    // Coalesce bursts: keep only the latest frame per animation frame.
    this.latestFrame = f0
    if (this.frameRaf) return
    this.frameRaf = requestAnimationFrame(() => {
      this.frameRaf = 0
      const frame = this.latestFrame
      this.latestFrame = null
      if (frame) this.host.renderFrame(frame)
    })
  }

  onClose() {
    clearTimeout(this.pongTimer)
    this.ws = null
    if (this.detaching) {
      this.detaching = false
      this.setState('disconnected', 'Detached')
      return
    }
    const wasAttached = this.state === 'attached'
    this.setState('disconnected', wasAttached ? 'Connection lost' : 'Could not reach bmux web')
    this.scheduleReconnect()
  }

  fail(reason) {
    // Fatal (no auto-reconnect): unsupported daemon, malformed handshake.
    try { this.ws && this.ws.close() } catch {}
    this.ws = null
    this.setState('disconnected', reason)
    show($('reconnect-btn'), true)
    show($('conn-hint'), true)
  }

  scheduleReconnect() {
    const delay = this.backoffIdx < RECONNECT_DELAYS_MS.length
      ? RECONNECT_DELAYS_MS[this.backoffIdx]
      : RECONNECT_MAX_MS
    this.backoffIdx++
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
    this.startCountdown(Math.round(delay / 1000))
  }

  startCountdown(secs) {
    clearTimeout(this.countdownTimer)
    let left = secs
    const tick = () => {
      this.flash(`reconnecting in ${left}s…`)
      if (left > 0) {
        left--
        this.countdownTimer = setTimeout(tick, 1000)
      }
    }
    tick()
  }

  detach() {
    if (this.state === 'attached') {
      this.detaching = true
      this.sendRaw('"Detach"')
    }
  }

  sendPaneKey(ev) {
    if (this.state === 'attached') {
      this.send({ PaneInput: { 0: { Key: { pane_id: null, ...ev } } } })
    }
  }

  sendPaste(text) {
    if (this.state === 'attached') {
      this.send({ PaneInput: { 0: { Paste: { pane_id: null, text } } } })
    }
  }

  sendPaneFocus(gained) {
    if (this.state === 'attached') {
      this.send({ PaneInput: { 0: { Focus: { pane_id: null, gained } } } })
    }
  }

  sendRawInput(text) {
    if (this.state === 'attached') {
      this.send({ SendInput: { pane_id: null, data: text, enter: false } })
    }
  }

  setState(state, reasonText) {
    this.state = state
    const pill = $('state-pill')
    pill.className = `pill ${state}`
    pill.textContent = state
    const card = $('conn-card')
    const blocks = $('blocks')
    if (state === 'attached') {
      this.hasEverAttached = true
      show(card, false)
      show(blocks, true)
      this.flash('')
      return
    }
    // A reconnect attempt keeps the disconnected card (with its reason) on
    // screen — only the very first connect shows "Connecting…".
    if (state === 'connecting' && this.hasEverAttached) return
    show(card, true)
    show(blocks, false)
    // Drop stale live-state chrome: the session survives, but nothing on
    // screen should pretend it is still streaming (the card says so).
    sidebar.el.textContent = ''
    sidebar.sig = ''
    statusBar.counts.textContent = ''
    statusBar.sessionChip.textContent = ''
    statusBar.sig = ''
    host.lastFrame = null
    document.title = 'bmux'
    try { navigator.clearAppBadge?.() } catch {}
    setText('conn-title', state === 'connecting' ? 'Connecting…' : reasonText || 'Disconnected')
    setText('conn-sub', state === 'connecting'
      ? 'Reaching the bmux daemon over its Unix socket.'
      : 'The session keeps running — panes and PTYs survive disconnects.')
    const retryable = state === 'disconnected' && !reasonText?.includes('too old')
    show($('conn-hint'), retryable)
    show($('reconnect-btn'), retryable)
  }

  flash(text) {
    if (this.onFlash) this.onFlash(text)
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const client = new WebMuxClient(null)
const host = new BlockHost($('main'), $('blocks'), client)
const sidebar = new Sidebar($('sidebar'), {
  onWorkspace: (id) => client.send({ FocusWorkspace: { ws_id: id } }),
  onPane: (id) => client.send({ FocusPane: { pane_id: id } }),
})
const statusBar = new StatusBar($('statusbar'))
const triage = new TriageOverlay($('triage'), {
  onFocus: (id) => client.send({ FocusPane: { pane_id: id } }),
  onAck: (id) => client.send({ AckStatus: { pane_id: id } }),
})
const toast = new Toast($('toast'))

let spinTick = 0
setInterval(() => {
  spinTick++
  if (!host.lastFrame) return
  if (sidebar.visible) sidebar.tickSpinner(spinTick)
  statusBar.update(host.lastFrame.session, router.prefixActive ? '^B' : 'NORMAL', spinTick)
  host.tickSpinners(spinTick)
}, SIDEBAR_TICK_MS)

host.onFrameRendered = (f0) => {
  if (sidebar.visible) sidebar.render(f0.session, spinTick)
  statusBar.update(f0.session, router.prefixActive ? '^B' : 'NORMAL', spinTick)
  // Tab title + taskbar badge: surface attention when the window is hidden.
  const c = attentionCounts(f0.session)
  const n = c.blocked + c.error
  const prefix = c.blocked ? `◆ ${c.blocked} ` : c.error ? `✕ ${c.error} ` : ''
  document.title = `${prefix}bmux — ${f0.session.session_name || ''}`
  try {
    if (n > 0) navigator.setAppBadge?.(n)
    else navigator.clearAppBadge?.()
  } catch {}
}

client.onFlash = (text) => {
  statusBar.flashEl.textContent = text
  clearTimeout(client.statusTimer)
  if (text) {
    client.statusTimer = setTimeout(() => { statusBar.flashEl.textContent = '' }, 2500)
  }
}

client.onYanked = async (yanked) => {
  const ok = await toast.deliver(yanked.text)
  if (ok) client.flash(`copied ${yanked.text.length} chars`)
}

// Live OS appearance sync (theme = "system" behavior; a pinned pref wins).
const darkMq = matchMedia('(prefers-color-scheme: dark)')
const themePinned = () => prefs.theme != null && prefs.theme !== 'system'
darkMq.addEventListener('change', () => {
  if (themePinned()) return
  applyTheme(darkMq.matches ? 'dark' : 'light')
  client.send({ SetColorScheme: { light: !darkMq.matches } })
  host.paletteEpoch++
  host.scheduleLayout()
})

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen()
      // Keyboard Lock (Chromium, fullscreen only) passes Ctrl+W/N/T/Tab
      // straight through to the terminal.
      if (navigator.keyboard && navigator.keyboard.lock) {
        await navigator.keyboard.lock(['KeyW', 'KeyN', 'KeyT', 'Tab'])
      }
    } else {
      if (navigator.keyboard && navigator.keyboard.unlock) navigator.keyboard.unlock()
      await document.exitFullscreen()
    }
  } catch {
    // Fullscreen may be denied (e.g. not user-triggered); ignore.
  }
}

const actions = {
  splitH: () => client.send({ SplitPane: { target_pane: null, axis: 'h', command: '', cwd: '', cols: 0, rows: 0 } }),
  splitV: () => client.send({ SplitPane: { target_pane: null, axis: 'v', command: '', cwd: '', cols: 0, rows: 0 } }),
  closePane: () => {
    const id = host.activePaneId()
    if (id == null) return client.flash('no active pane')
    client.send({ ClosePane: { pane_id: id } })
  },
  toggleZoom: () => client.send({ ToggleZoomPane: { pane_id: null } }),
  detach: () => client.detach(),
  toggleSidebar: () => {
    const visible = sidebar.toggle()
    if (!visible) host.clearSelection()
    savePrefs({ sidebarVisible: visible })
    client.flash(visible ? 'sidebar shown' : 'sidebar hidden')
  },
  nextAttention: () => client.send('"FocusNextAttention"'),
  triage: () => {
    if (host.lastFrame?.session) triage.show(host.lastFrame.session, spinTick)
  },
  createWorkspace: () => client.send({ CreateWorkspace: { name: '', command: '', cwd: '', cols: 0, rows: 0 } }),
  nextWorkspace: () => client.send({ CycleWorkspace: { delta: 1 } }),
  prevWorkspace: () => client.send({ CycleWorkspace: { delta: -1 } }),
  focusWsIndex: (i) => client.send({ FocusWorkspaceIndex: { index: i } }),
  focusDir: (dir) => client.send({ FocusDirection: { dir } }),
  resize: (arg) => {
    const id = host.activePaneId()
    if (id == null) return client.flash('no active pane')
    client.send({ ResizePane: { pane_id: id, axis: arg[0], delta_permille: arg[1] } })
  },
  pasteFromClipboard: async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) client.sendPaste(text)
    } catch {
      client.flash('clipboard read denied — paste with Ctrl+V or the browser paste menu')
    }
  },
  copySelection: () => {
    if (host.selection) host.sendYankSelection()
    else client.flash('no selection')
  },
  toggleFullscreen: () => toggleFullscreen(),
  fontZoom: (delta) => {
    fontSizeCss = delta === 0 ? 13 : Math.min(32, Math.max(6, fontSizeCss + delta))
    host.measureCells()
    host.scheduleLayout()
    savePrefs({ fontSize: fontSizeCss })
    client.flash(`font ${fontSizeCss}px`)
  },
  cycleTheme: () => {
    const idx = THEME_NAMES.indexOf(currentTheme())
    const next = THEME_NAMES[(idx + 1) % THEME_NAMES.length]
    applyTheme(next)
    savePrefs({ theme: next })
    client.send({ SetColorScheme: { light: activePalette().isLight } })
    host.paletteEpoch++
    host.scheduleLayout()
    client.flash(`theme: ${next}`)
  },
  resetTheme: () => {
    savePrefs({ theme: 'system' })
    applyTheme(darkMq.matches ? 'dark' : 'light')
    client.send({ SetColorScheme: { light: !darkMq.matches } })
    host.paletteEpoch++
    host.scheduleLayout()
    client.flash('theme: system default')
  },
  deferred: (name) => client.flash(`${name} — not wired yet`),
}

const router = new KeyRouter({
  sendKey: (ev) => client.sendPaneKey(ev),
  sendRaw: (text) => client.sendRawInput(text),
  action: (name, arg) => {
    const fn = actions[name]
    if (fn) fn(arg)
  },
})

// Global pointer handling for divider drags (pointer capture is on the
// divider element; the move/up listeners here keep math in one place).
addEventListener('pointermove', (e) => host.moveDividerDrag(e))
addEventListener('pointerup', (e) => host.endDividerDrag(e))
addEventListener('pointercancel', () => host.endDividerDrag())

// IME: a hidden textarea anchored at the active cursor cell. While composing,
// key events are suppressed; the committed string goes out as a single Key
// press (one scalar) or a bracketed Paste (multi-char).
const ime = $('ime')
let composing = false
ime.addEventListener('compositionstart', () => { composing = true })
ime.addEventListener('compositionend', (e) => {
  composing = false
  const text = e.data || ''
  if (!text) return
  const chars = [...text]
  if (chars.length === 1) {
    const cp = chars[0].codePointAt(0)
    client.sendPaneKey({ code: cp, mods: 0, kind: 1, key: cp, us_key: 0 })
  } else {
    client.sendPaste(text)
  }
})
ime.addEventListener('paste', (e) => {
  e.preventDefault()
  const text = e.clipboardData.getData('text/plain')
  if (text) client.sendPaste(text)
})

// The textarea must stay focused for IME + native paste; the stage steals
// nothing (pointerdown preventDefault) and the router preventDefaults every
// forwarded key so nothing is ever inserted into the textarea.
$('stage').addEventListener('pointerdown', (e) => {
  // Leave text selection / native controls alone inside the connection card
  // and any interactive element.
  if (e.target.closest('#conn-card, button, a, input, select, textarea')) return
  e.preventDefault()
  ime.focus()
})
addEventListener('keydown', (e) => {
  if (composing) return
  if (triage.handleKey(e)) {
    e.preventDefault()
    return
  }
  const routed = router.keydown(e)
  if (routed === 'forwarded') host.clearSelection() // typing resumes: drop stale highlights
  if (routed !== 'ignored') e.preventDefault()
  if (client.state === 'attached') {
    statusBar.update(host.lastFrame?.session, router.prefixActive ? '^B' : 'NORMAL', spinTick)
  }
})
addEventListener('keyup', (e) => {
  if (composing || !host.activeKittyEvents()) return
  if (router.keyup(e) !== 'ignored') e.preventDefault()
})
addEventListener('focus', () => {
  ime.focus()
  client.sendPaneFocus(true)
})
addEventListener('blur', () => client.sendPaneFocus(false))
$('sidebar-btn').addEventListener('click', (e) => {
  e.currentTarget.blur()
  actions.toggleSidebar()
})
actAsButton($('status-counts'), () => actions.triage())
$('conn-cmd').addEventListener('click', () => toast.deliver('bmux web'))
$('fullscreen-btn').addEventListener('click', (e) => {
  e.currentTarget.blur()
  toggleFullscreen()
})
$('reconnect-btn').addEventListener('click', (e) => {
  e.currentTarget.blur()
  client.connect()
})

// Sidebar width drag: same pointer-capture pattern as pane dividers.
const sbResizer = $('sb-resizer')
let sbDrag = null
sbResizer.addEventListener('pointerdown', (e) => {
  e.preventDefault()
  try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
  sbDrag = { pointerId: e.pointerId, startX: e.clientX, startW: sidebar.el.offsetWidth }
  sbResizer.classList.add('dragging')
})
addEventListener('pointermove', (e) => {
  if (!sbDrag || e.pointerId !== sbDrag.pointerId) return
  const w = Math.max(160, Math.min(480, sbDrag.startW + e.clientX - sbDrag.startX))
  sidebar.el.style.width = `${w}px`
})
addEventListener('pointerup', (e) => {
  if (!sbDrag || e.pointerId !== sbDrag.pointerId) return
  sbResizer.classList.remove('dragging')
  savePrefs({ sidebarWidth: sidebar.el.offsetWidth })
  sbDrag = null
})
addEventListener('pointercancel', () => {
  sbResizer.classList.remove('dragging')
  sbDrag = null
})

// Test/automation handle.
window.__bmux = {
  client, host, router, sidebar, statusBar, triage, toast,
  BlockHost, TerminalBlock, BlockMeta, BlockKind, KeyRouter, compareVersions,
  rendererMode,
  rendererBackend: () => host.blocks.values().next().value?.renderer?.backend ?? (rendererMode === '2d' ? '2d' : null),
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

// Restore persisted prefs before the first connect.
if (Number.isFinite(prefs.fontSize) && prefs.fontSize >= 6 && prefs.fontSize <= 32) fontSizeCss = prefs.fontSize
if (Number.isFinite(prefs.sidebarWidth)) {
  sidebar.el.style.width = `${Math.max(160, Math.min(480, Math.round(prefs.sidebarWidth)))}px`
}
if (prefs.sidebarVisible === false) sidebar.el.hidden = true

client.start()
if (themePinned()) applyTheme(prefs.theme) // start() applies the system theme first
ime.focus()
