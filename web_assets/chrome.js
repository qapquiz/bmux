// bmux web — shell chrome: sidebar, status bar, attention triage overlay, and
// the clipboard toast. DOM module consumed by app.js; mirrors the bmux TUI
// sidebar/badge/status-bar semantics from render.blood.

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export function brailleSpinner(tick) {
  return SPINNER[((tick % SPINNER.length) + SPINNER.length) % SPINNER.length]
}

// "45s" / "2m" / "1h"; "" under 1s (parity with render.blood).
export function formatDurationCompact(ms) {
  if (ms < 1000) return ''
  const secs = Math.floor(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  return `${Math.floor(mins / 60)}h`
}

export function paneDisplayName(p) {
  return p.name || p.status?.title || p.status?.app || p.title || 'shell'
}

// ◆ perm / ✕ err / ⠋ 68% / ✓ done / · idle (+ " +N" subrecords, + elapsed).
function compactBadge(status, tick) {
  const s = status
  switch (s.state) {
    case 'Blocked': {
      const tag = s.kind === 'permission' ? 'perm' : s.kind === 'question' ? 'ask' : s.kind === 'auth' ? 'auth' : s.kind || 'blk'
      return `◆ ${tag}`
    }
    case 'Error': return '✕ err'
    case 'Working': {
      const sp = brailleSpinner(tick)
      return s.progress != null ? `${sp} ${Math.min(s.progress, 100)}%` : `${sp} run`
    }
    case 'Done': return '✓ done'
    default: return '· idle'
  }
}

export function paneBadge(p, tick) {
  if (!p.alive && p.status.state === 'Idle') {
    return p.exit_code != null ? `exit ${p.exit_code}` : 'exited'
  }
  let out = compactBadge(p.status, tick)
  if (p.status.record_count > 1) out += ` +${p.status.record_count - 1}`
  if ((p.status.state === 'Working' || p.status.state === 'Blocked') && p.status_age_ms >= 1000) {
    out += ` ${formatDurationCompact(p.status_age_ms)}`
  }
  return out
}

export function attentionCounts(session) {
  let blocked = 0
  let error = 0
  let working = 0
  for (const p of session.panes) {
    if (p.status.state === 'Blocked') blocked++
    else if (p.status.state === 'Error' && p.status.needs_attention) error++
    else if (p.status.state === 'Working') working++
  }
  return { blocked, error, working }
}

// Pane ids needing attention, by tier: Blocked > unacked Error > unacked Done
// (parity with render.blood collect_attention_items).
export function collectAttentionItems(session) {
  const tiers = [3, 2, 1]
  const out = []
  const seen = new Set()
  for (const tier of tiers) {
    for (const p of session.panes) {
      if (seen.has(p.id)) continue
      const t = p.status.state === 'Blocked' ? 3
        : p.status.state === 'Error' && p.status.needs_attention ? 2
        : p.status.state === 'Done' && p.status.needs_attention ? 1 : 0
      if (t === tier) { out.push(p.id); seen.add(p.id) }
    }
  }
  return out
}

function wsAttention(session, wsId) {
  let blocked = false
  let error = false
  for (const p of session.panes) {
    if (p.workspace_id !== wsId) continue
    if (p.status.state === 'Blocked') blocked = true
    else if (p.status.state === 'Error' && p.status.needs_attention) error = true
  }
  return { blocked, error }
}

function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}

function trunc(s, max) {
  const t = s || ''
  return [...t].length > max ? [...t].slice(0, max - 1).join('') + '…' : t
}

// Row that acts as a button: keyboard-reachable, Enter/Space activate.
export function actAsButton(row, onClick) {
  row.tabIndex = 0
  row.setAttribute('role', 'button')
  row.addEventListener('click', onClick)
  row.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    // Stop here: the window keydown handler would otherwise also forward
    // this key to the active pane's PTY (Enter would run a shell command).
    e.preventDefault()
    e.stopPropagation()
    onClick()
  })
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

export class Sidebar {
  constructor(el, { onWorkspace, onPane } = {}) {
    this.el = el
    this.onWorkspace = onWorkspace
    this.onPane = onPane
    this.collapsed = new Set() // ws ids collapsed locally
    this.workingBadges = []    // [{ el, pane }] for smooth in-place spinner ticks
    this.sig = ''
  }

  toggle() {
    this.el.hidden = !this.el.hidden
    return !this.el.hidden
  }

  get visible() {
    return !this.el.hidden
  }

  render(session, tick) {
    const sig = JSON.stringify([session, [...this.collapsed]])
    if (sig === this.sig) {
      this.tickSpinner(tick)
      return
    }
    this.sig = sig
    this.workingBadges = []
    this.el.textContent = ''

    session.workspaces.forEach((w, wi) => {
      const isWsActive = session.active_ws === w.id
      const isCollapsed = this.collapsed.has(w.id)
      const att = wsAttention(session, w.id)
      const row = el('div', 'sb-ws' + (isWsActive ? ' active' : ''))
      row.dataset.ws = w.id
      const chevron = el('span', 'sb-chevron', isCollapsed ? '▸' : '▾')
      row.append(chevron)
      row.append(el('span', 'sb-ws-index', `${wi + 1}`))
      row.append(el('span', 'sb-ws-name', w.name))
      if (!isWsActive && (att.blocked || att.error)) {
        row.append(el('span', 'sb-dot ' + (att.blocked ? 'blocked' : 'error'), '◆'))
      }
      if (w.zoomed_pane != null) row.append(el('span', 'sb-zoom', 'Z'))
      row.append(el('span', 'sb-count', `${w.pane_ids.length}p`))
      // Clicking the active workspace toggles collapse; an inactive one is
      // focused first (the chevron is a visual indicator only).
      actAsButton(row, () => {
        if (isWsActive) {
          if (isCollapsed) this.collapsed.delete(w.id)
          else this.collapsed.add(w.id)
          this.sig = ''
          this.render(session, tick)
        } else if (this.onWorkspace) this.onWorkspace(w.id)
      })
      this.el.append(row)

      if (isCollapsed) return
      for (const p of session.panes) {
        if (p.workspace_id !== w.id) continue
        this.el.append(this.paneCard(p, session, tick))
      }
    })
  }

  paneCard(p, session, tick) {
    const isActive = session.active_pane === p.id
    const state = !p.alive ? 'exit' : (p.status.state || 'Idle').toLowerCase()
    const card = el('div', `sb-pane ${state}` + (isActive ? ' active' : ''))
    card.dataset.pane = p.id

    const title = el('div', 'sb-pane-title')
    const hasParent = p.parent_pane_id != null &&
      session.panes.some((q) => q.id === p.parent_pane_id && q.workspace_id === p.workspace_id)
    title.append(el('span', 'sb-pane-bar', '▎'))
    title.append(el('span', 'sb-pane-id', (hasParent ? '└ ' : '') + `p${p.id}`))
    if (session.workspaces.some((w) => w.zoomed_pane === p.id)) title.append(el('span', 'sb-zoom', 'Z'))
    title.append(el('span', 'sb-pane-name', trunc(paneDisplayName(p), 18)))
    const badge = el('span', 'sb-badge st-' + state, paneBadge(p, tick))
    badge.title = p.status.msg || ''
    if (p.alive && p.status.state === 'Working') {
      this.workingBadges.push({ el: badge, pane: p })
    }
    title.append(badge)
    card.append(title)

    const st = p.status
    const msgRow = el('div', 'sb-pane-msg')
    if ((st.state === 'Working' || st.state === 'Blocked') && st.progress != null) {
      const bar = el('span', 'sb-progress')
      const width = 14
      const filled = Math.max(st.progress > 0 ? 1 : 0, Math.round((width * st.progress) / 100))
      bar.textContent = '━'.repeat(filled) + '─'.repeat(width - filled)
      msgRow.append(bar)
      msgRow.append(el('span', 'sb-pct', ` ${st.progress}%`))
    } else if (st.msg) {
      msgRow.append(el('span', 'sb-msg-text', trunc(st.msg, 24)))
    }
    if (msgRow.childNodes.length) card.append(msgRow)

    actAsButton(card, () => this.onPane && this.onPane(p.id))
    return card
  }

  tickSpinner(tick) {
    for (const { el: badge, pane } of this.workingBadges) {
      badge.textContent = paneBadge(pane, tick)
    }
  }
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

export class StatusBar {
  constructor(root) {
    this.root = root
    this.modePill = root.querySelector('#mode-pill')
    this.sessionChip = root.querySelector('#status-session')
    this.counts = root.querySelector('#status-counts')
    this.flashEl = root.querySelector('#status-flash')
    this.sig = ''
  }

  // Flash text is owned by the client's flash callback; `update` covers the
  // session-derived segments only.
  update(session, mode, tick = 0) {
    const counts = session ? attentionCounts(session) : { blocked: 0, error: 0, working: 0 }
    let countText = '✓ all clear'
    if (counts.blocked) countText = `◆ ${counts.blocked} blocked`
    else if (counts.error) countText = `✕ ${counts.error} error`
    else if (counts.working) countText = `${brailleSpinner(tick)} ${counts.working} working`
    const sig = `${mode}|${session ? session.session_name : ''}|${countText}`
    if (sig === this.sig) return
    this.sig = sig
    this.modePill.textContent = mode
    this.modePill.dataset.mode = mode
    if (session) this.sessionChip.textContent = `bmux:${session.session_name}`
    this.counts.textContent = countText
    this.counts.className = 'sb-counts' + (counts.blocked ? ' blocked' : counts.error ? ' error' : counts.working ? ' working' : '')
  }
}

// ---------------------------------------------------------------------------
// Attention triage overlay (Ctrl+b A)
// ---------------------------------------------------------------------------

export class TriageOverlay {
  constructor(root, { onFocus, onAck } = {}) {
    this.root = root
    this.onFocus = onFocus
    this.onAck = onAck
    this.open = false
    this.idx = 0
    this.items = []
    this.session = null
    this.tick = 0
    root.addEventListener('click', (e) => {
      if (e.target === root) this.close()
    })
  }

  show(session, tick) {
    this.session = session
    this.tick = tick
    this.items = collectAttentionItems(session)
    this.idx = 0
    this.open = true
    this.render()
    this.root.hidden = false
  }

  close() {
    this.open = false
    this.root.hidden = true
  }

  move(delta) {
    if (!this.items.length) return
    this.idx = (this.idx + delta + this.items.length) % this.items.length
    this.render()
  }

  selected() {
    return this.items[this.idx] ?? null
  }

  select() {
    const id = this.selected()
    if (id == null) return
    this.close()
    this.onFocus && this.onFocus(id)
    this.onAck && this.onAck(id)
  }

  handleKey(e) {
    if (!this.open) return false
    switch (e.key) {
      case 'j': case 'ArrowDown': case 'Tab':
        this.move(1); return true
      case 'k': case 'ArrowUp':
        this.move(-1); return true
      case 'Enter':
        this.select(); return true
      case 'a':
        if (this.selected() != null) this.onAck && this.onAck(this.selected())
        this.render(); return true
      case 'Escape': case 'q':
        this.close(); return true
      default:
        return true // overlay consumes everything while open
    }
  }

  render() {
    this.root.textContent = ''
    const card = el('div', 'triage-card')
    const head = el('div', 'triage-head')
    head.append(el('span', 'triage-title', '◆ Attention'))
    head.append(el('span', 'triage-hint', 'j/k move · Enter focus+ack · a ack · q close'))
    card.append(head)

    if (!this.items.length) {
      card.append(el('div', 'triage-empty', 'All clear — no panes need attention.'))
    }
    this.items.forEach((paneId, i) => {
      const p = this.session.panes.find((x) => x.id === paneId)
      if (!p) return
      const row = el('div', 'triage-row' + (i === this.idx ? ' selected' : ''))
      row.append(el('span', 'sb-badge st-' + (!p.alive ? 'exit' : p.status.state.toLowerCase()), paneBadge(p, this.tick)))
      row.append(el('span', 'triage-name', `p${p.id} ${trunc(paneDisplayName(p), 26)}`))
      if (p.status.msg) row.append(el('span', 'triage-msg', trunc(p.status.msg, 30)))
      row.addEventListener('click', () => { this.idx = i; this.select() })
      card.append(row)
    })
    this.root.append(card)
  }
}

// ---------------------------------------------------------------------------
// Clipboard toast (fallback when an unfocused tab denies clipboard write)
// ---------------------------------------------------------------------------

export class Toast {
  constructor(root) {
    this.root = root
    this.timer = 0
    this.pending = null
    root.addEventListener('click', async () => {
      const text = this.pending
      try {
        await navigator.clipboard.writeText(text)
        this.show('copied ✓')
      } catch {
        this.show('copy failed — select and Ctrl+Shift+C')
      }
    })
  }

  // Writes to the clipboard; returns true on success, else arms the toast.
  async deliver(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      this.pending = text
      this.show(`copy blocked — click here to copy ${text.length} chars`)
      return false
    }
  }

  show(text) {
    this.root.textContent = text
    this.root.hidden = false
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.root.hidden = true }, 2500)
  }
}
