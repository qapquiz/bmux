// bmux web PWA shell — WebSocket client, connection state machine, and the
// minimal Block seam. Zero-npm ES module served by `bmux web`.
//
// P1.2 scope: Connecting/Attached/Disconnected state machine with the
// Ping -> Pong.version handshake, Attach { native_layout: true },
// SetColorScheme, latest-frame coalescing on requestAnimationFrame, and the
// Block/BlockMeta/BlockKind.Terminal(TerminalBlock) seam. The pixel layout
// walker and WireRow canvas renderer inside TerminalBlock land in P1.3.

import { applyTheme, systemPrefersDark } from './theme.js'

const MIN_DAEMON_VERSION = '0.1.15'
const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000]
const RECONNECT_MAX_MS = 5000
const PONG_TIMEOUT_MS = 5000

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
  constructor({ id, workspaceId, title = '', subtitle = '', alive = false, zoomed = false, status = null }) {
    this.id = id
    this.workspaceId = workspaceId
    this.title = title
    this.subtitle = subtitle
    this.alive = alive
    this.zoomed = zoomed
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
    this.canvas = document.createElement('canvas')
    this.root.append(this.header, this.canvas)
    this.contentRect = null
  }

  // The shell assigns each visible block its pixel content rect (below the
  // block header); TerminalBlock renders and measures inside it.
  layout(contentRect) {
    this.contentRect = contentRect
    const s = this.root.style
    s.position = 'absolute'
    s.left = `${contentRect.x}px`
    s.top = `${contentRect.y}px`
    s.width = `${contentRect.width}px`
    s.height = `${contentRect.height}px`
  }

  render() {
    const m = this.meta
    const title = m.title || `pane ${m.id}`
    const zoomTag = m.zoomed ? ' [Z]' : ''
    const statusTag = m.status && m.status.needs_attention ? ` ◆ ${m.status.state.toLowerCase()}` : ''
    setTextish(this.header, `${m.alive ? '●' : '○'} ${title}${zoomTag}${m.subtitle ? ' — ' + m.subtitle : ''}${statusTag}`)

    // P1.3 replaces this with the dirty-row WireBgSpan/WireRun blitter.
    const w = Math.max(1, Math.floor(this.contentRect ? this.contentRect.width : 300))
    const h = Math.max(1, Math.floor(this.contentRect ? this.contentRect.height : 80) - 22)
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
    const ctx = this.canvas.getContext('2d')
    const cs = getComputedStyle(document.documentElement)
    ctx.fillStyle = cs.getPropertyValue('--term-bg').trim() || '#0f1520'
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = cs.getPropertyValue('--dim').trim() || '#8ea1bc'
    ctx.font = '12px ui-monospace, Menlo, Consolas, monospace'
    ctx.fillText(`TerminalBlock ${m.id} — WireRow canvas renderer lands in P1.3`, 8, 20)
  }
}

function setTextish(el, text) {
  if (el.textContent !== text) el.textContent = text
}

export class BlockHost {
  constructor(stageEl) {
    this.stage = stageEl
    this.blocks = new Map() // pane id -> TerminalBlock
  }

  // Syncs BlockMeta set + placeholder rendering from one RenderFrame payload.
  // P1.3: walk frame.layout_tree (or zoomed_pane) into pixel rects, assign
  // contentRects, size canvases from DPR-snapped cell metrics, and report
  // SetPaneSizes when any pane's (cols, rows) changes.
  renderFrame(f0) {
    const sess = f0.session
    const active = sess.workspaces.find((w) => w.id === sess.active_ws) || null
    const activeIds = new Set(active ? active.pane_ids : [])

    for (const [id, block] of this.blocks) {
      if (!activeIds.has(id)) {
        block.root.remove()
        this.blocks.delete(id)
      }
    }
    for (const p of sess.panes) {
      if (!activeIds.has(p.id)) continue
      let block = this.blocks.get(p.id)
      if (!block) {
        block = new TerminalBlock(new BlockMeta({ id: p.id, workspaceId: p.workspace_id }))
        this.blocks.set(p.id, block)
      }
      const m = block.meta
      m.title = p.name || p.title || p.command || `pane ${p.id}`
      m.subtitle = p.status && p.status.app ? p.status.app : ''
      m.alive = p.alive
      m.zoomed = active != null && active.zoomed_pane === p.id
      m.status = p.status
    }

    let wsLine = ''
    for (const w of sess.workspaces) {
      wsLine += `${w.id === sess.active_ws ? '▸' : ' '} ${w.name}${w.zoomed_pane != null ? '  [Z]' : ''}\n`
    }
    setText('stage-workspaces', wsLine)
    const attention = sess.attention_pane != null ? ` · ◆ attention pane ${sess.attention_pane}` : ''
    setText('stage-panes',
      `${sess.workspaces.length} workspace(s) · ${sess.panes.length} pane(s) · ` +
      `${this.blocks.size} terminal block(s) — pixel layout + WireRow canvas renderer land in P1.3${attention}`)
    setText('status-right', `seq ${f0.seq} · ${f0.panes.length} pane${f0.panes.length === 1 ? '' : 's'} · v${this.versionText()}`)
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
    host.client = this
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
    ws.onclose = (e) => this.onClose(e)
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
    // Session / Event / PaneText / StatusList replies are unused in P1.2.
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

const host = new BlockHost($('stage'))
const client = new WebMuxClient(host)

// Test/automation handle.
window.__bmux = { client, host, BlockHost, TerminalBlock, BlockMeta, BlockKind, compareVersions }

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

client.start()
