// bmux web PWA shell — WebSocket client, connection state machine, and the
// Block seam with the pixel layout walker. Zero-npm ES module served by
// `bmux web`.
//
// P1.2: Connecting/Attached/Disconnected machine, Ping -> Pong.version
// handshake, Attach { native_layout: true }, SetColorScheme, rAF frame
// coalescing, Block/BlockMeta/BlockKind.Terminal(TerminalBlock) seam.
// P1.3: layout_tree pixel walker, DPR-snapped cell metrics, SetPaneSizes
// emission, and the WireRow canvas renderer (renderer.js).

import { applyTheme, systemPrefersDark, activePalette } from './theme.js'
import { measureCellMetrics, paintPaneFrame, FONT_STACK } from './renderer.js'

const MIN_DAEMON_VERSION = '0.1.15'
const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000]
const RECONNECT_MAX_MS = 5000
const PONG_TIMEOUT_MS = 5000

const HEADER_H = 22     // must match .block-header height in app.css
const DIVIDER_PX = 2    // crisp pixel gap between panes (SetSplitRatio span)
const FONT_SIZE_CSS = 13 // P2.3 adds persistence + Ctrl+= zoom
const BLINK_MS = 530

const $ = (id) => document.getElementById(id)

function setText(id, text) {
  const el = $(id)
  if (el.textContent !== text) el.textContent = text
}

function show(el, on) {
  el.hidden = !on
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
  constructor({ id, workspaceId, title = '', subtitle = '', alive = false, zoomed = false, active = false, status = null }) {
    this.id = id
    this.workspaceId = workspaceId
    this.title = title
    this.subtitle = subtitle
    this.alive = alive
    this.zoomed = zoomed
    this.active = active
    this.status = status
  }
}

export class TerminalBlock {
  constructor(meta) {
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
  }

  // The shell assigns each visible block its pixel rect; the terminal canvas
  // lives in the content rect below the block header.
  layout(rect, contentRect) {
    this.rect = rect
    this.contentRect = contentRect
    const s = this.root.style
    s.position = 'absolute'
    s.left = `${rect.x}px`
    s.top = `${rect.y}px`
    s.width = `${rect.width}px`
    s.height = `${rect.height}px`
  }

  renderHeader() {
    const m = this.meta
    this.dotEl.textContent = m.alive ? '●' : '○'
    this.dotEl.classList.toggle('active', m.active)
    const zoomTag = m.zoomed ? ' [Z]' : ''
    const scrollTag = m.scrollOffset > 0 ? ` [+${m.scrollOffset}]` : ''
    this.titleEl.textContent = `${m.title || `pane ${m.id}`}${zoomTag}${scrollTag}${m.subtitle ? ' — ' + m.subtitle : ''}`
    const st = m.status
    let badge = ''
    if (!m.alive) badge = `exit ${m.status?.exitCode ?? '?'}`
    else if (st && st.state === 'Blocked') badge = `◆ ${st.kind || st.state.toLowerCase()}`
    else if (st && st.state === 'Error') badge = '✕ err'
    else if (st && st.state === 'Done' && st.needs_attention) badge = '✓ done'
    else if (st && st.state === 'Working') badge = st.progress != null ? `⠋ ${st.progress}%` : '⠋ run'
    this.badgeEl.textContent = badge
    this.badgeEl.className = `badge st-${(!m.alive ? 'error' : (st?.state || 'idle')).toLowerCase()}`
    this.header.classList.toggle('attention', !m.alive || !!(st && st.needs_attention))
  }
}

export class BlockHost {
  constructor(stageEl, blocksEl, client) {
    this.stage = stageEl
    this.blocksEl = blocksEl
    this.client = client
    client.host = this
    this.blocks = new Map() // pane id -> TerminalBlock
    this.cellW = 0
    this.cellH = 0
    this.fontPx = 0
    this.dpr = 1
    this.lastFrame = null
    this.lastSizes = new Map() // pane id -> {cols, rows}
    this.blinkOn = true
    this.focused = document.hasFocus()
    this.layoutRaf = 0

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
    const m = measureCellMetrics(FONT_SIZE_CSS, this.dpr)
    this.cellW = m.cellW
    this.cellH = m.cellH
    this.fontPx = m.fontPx
  }

  scheduleLayout() {
    if (this.layoutRaf) return
    this.layoutRaf = requestAnimationFrame(() => {
      this.layoutRaf = 0
      if (this.lastFrame) this.renderFrame(this.lastFrame)
    })
  }

  // Syncs BlockMeta set from one RenderFrame payload, then walks the split
  // tree into pixel rects, paints dirty rows, and reports SetPaneSizes.
  renderFrame(f0) {
    this.lastFrame = f0
    const sess = f0.session
    const active = sess.workspaces.find((w) => w.id === sess.active_ws) || null
    const activeIds = new Set(active ? active.pane_ids : [])

    for (const [id, block] of this.blocks) {
      if (!activeIds.has(id)) {
        block.root.remove()
        this.blocks.delete(id)
        this.lastSizes.delete(id)
      }
    }
    for (const p of sess.panes) {
      if (!activeIds.has(p.id)) continue
      let block = this.blocks.get(p.id)
      if (!block) {
        block = new TerminalBlock(new BlockMeta({ id: p.id, workspaceId: p.workspace_id }))
        this.blocks.set(p.id, block)
        this.blocksEl.append(block.root)
      }
      const m = block.meta
      m.title = p.name || p.title || p.command || `pane ${p.id}`
      m.subtitle = p.status && p.status.app ? p.status.app : ''
      m.alive = p.alive
      m.zoomed = active != null && active.zoomed_pane === p.id
      m.active = sess.active_pane === p.id
      m.status = p.status
      m.scrollOffset = f0.panes.find((pf) => pf.pane_id === p.id)?.scroll_offset ?? 0
    }

    // Only panes in frame.panes are visible (the zoomed workspace streams the
    // zoomed pane alone); hide stale roots so they cannot stack on top of it.
    const visibleIds = new Set(f0.panes.map((p) => p.pane_id))
    for (const [id, block] of this.blocks) {
      block.root.style.display = visibleIds.has(id) ? '' : 'none'
    }

    this.layoutPanes(f0)
    setText('status-right', `seq ${f0.seq} · ${this.cellW}x${this.cellH}px · ${f0.panes.length} pane${f0.panes.length === 1 ? '' : 's'} · v${this.versionText()}`)
  }

  // Walks layout_tree (or the zoomed pane across the full stage) into pixel
  // rects with crisp DIVIDER_PX gaps, positions blocks, paints frames, and
  // emits SetPaneSizes when any pane's integer (cols, rows) changed.
  layoutPanes(f0) {
    const W = this.stage.clientWidth
    const H = this.stage.clientHeight
    if (W < 1 || H < 1) return
    if (this.cellW === 0) this.measureCells()

    const rects = this.computeRects(f0, W, H)
    const pal = activePalette()
    const env = {
      palette: pal,
      cellW: this.cellW,
      cellH: this.cellH,
      fontPx: this.fontPx,
      blinkOn: this.blinkOn,
      focused: this.focused,
    }

    const sizes = []
    for (const [paneId, rect] of rects) {
      const block = this.blocks.get(paneId)
      if (!block) continue
      const content = {
        x: rect.x, y: rect.y + HEADER_H,
        width: rect.width, height: Math.max(1, rect.height - HEADER_H),
      }
      block.layout(rect, content)
      const devW = Math.max(1, Math.round(content.width * this.dpr))
      const devH = Math.max(1, Math.round(content.height * this.dpr))
      if (block.canvas.width !== devW) block.canvas.width = devW
      if (block.canvas.height !== devH) block.canvas.height = devH
      block.canvas.style.width = `${content.width}px`
      block.canvas.style.height = `${content.height}px`
      block.cellDims = {
        cols: Math.max(1, Math.floor(devW / this.cellW)),
        rows: Math.max(1, Math.floor(devH / this.cellH)),
      }
      block.renderHeader()
    }
    for (const p of f0.panes) {
      const block = this.blocks.get(p.pane_id)
      if (!block || !block.rect) continue
      paintPaneFrame(block.canvas, p, env)
      const prev = this.lastSizes.get(p.pane_id)
      if (!prev || prev.cols !== block.cellDims.cols || prev.rows !== block.cellDims.rows) {
        this.lastSizes.set(p.pane_id, { ...block.cellDims })
        sizes.push({ pane_id: p.pane_id, cols: block.cellDims.cols, rows: block.cellDims.rows })
      }
    }
    if (sizes.length && this.client && this.client.state === 'attached') {
      this.client.send({ SetPaneSizes: { sizes } })
    }
  }

  // Native layout: ignore WirePaneFrame.rect entirely (TUI fallback); derive
  // every pane's pixel bounds from layout_tree, or give the zoomed pane the
  // whole stage.
  computeRects(f0, W, H) {
    const out = new Map()
    const active = f0.session.workspaces.find((w) => w.id === f0.session.active_ws)
    const zoomed = active ? active.zoomed_pane : null
    if (zoomed != null) {
      for (const p of f0.panes) out.set(p.pane_id, { x: 0, y: 0, width: W, height: H })
      return out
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
        walk(s.second, { x: rect.x + firstW + DIVIDER_PX, y: rect.y, width: Math.max(1, inner - firstW), height: rect.height })
      } else {
        const inner = Math.max(1, rect.height - DIVIDER_PX)
        const firstH = Math.round(inner * s.ratio_permille / 1000)
        walk(s.first, { x: rect.x, y: rect.y, width: rect.width, height: firstH })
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
    return out
  }

  versionText() {
    return this.client ? this.client.session.version : '?'
  }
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
  }

  start() {
    applyTheme(systemPrefersDark() ? 'dark' : 'light')
    $('reconnect-btn').addEventListener('click', () => this.connect())
    addEventListener('pagehide', () => this.detach())
    this.connect()
  }

  connect() {
    clearTimeout(this.reconnectTimer)
    this.setState('connecting')
    const ws = new WebSocket(`ws://${location.host}/ws${this.sessionQuery()}`)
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
    const q = new URLSearchParams(location.search).get('session')
    return q ? `?session=${encodeURIComponent(q)}` : ''
  }

  sendRaw(text) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(text)
  }

  send(obj) {
    this.sendRaw(JSON.stringify(obj))
  }

  onMessage(e) {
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
    if (msg.Error) return this.flash(`daemon: ${msg.Error.message}`)
    if (msg.Yanked) return // clipboard bridge lands in P2.3
    // Session / Event / PaneText / StatusList replies are unused until P2.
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
    this.send({ Attach: { cols: 80, rows: 24, sidebar_visible: false, sidebar_width: 0, native_layout: true } })
    this.send({ SetColorScheme: { light: !systemPrefersDark() } })
    this.setState('attached')
  }

  onFrame(f0) {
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
    this.flash(`reconnecting in ${delay / 1000}s…`)
  }

  detach() {
    if (this.state === 'attached') {
      this.detaching = true
      this.sendRaw('"Detach"')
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
      show(card, false)
      show(blocks, true)
      this.flash('')
      return
    }
    show(card, true)
    show(blocks, false)
    setText('conn-title', state === 'connecting' ? 'Connecting…' : reasonText || 'Disconnected')
    setText('conn-sub', state === 'connecting'
      ? 'Reaching the bmux daemon over its Unix socket.'
      : 'The session keeps running — panes and PTYs survive disconnects.')
    const retryable = state === 'disconnected' && !reasonText?.includes('too old')
    show($('conn-hint'), retryable)
    show($('reconnect-btn'), retryable)
  }

  flash(text) {
    setText('status-msg', text)
    clearTimeout(this.statusTimer)
    if (text) {
      this.statusTimer = setTimeout(() => setText('status-msg', ''), 2500)
    }
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const client = new WebMuxClient(null)
const host = new BlockHost($('stage'), $('blocks'), client)

// Test/automation handle.
window.__bmux = { client, host, BlockHost, TerminalBlock, BlockMeta, BlockKind, compareVersions }

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

client.start()
