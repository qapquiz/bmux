// bmux web — browser keyboard mapping + KeyRouter (P1.4). Port of the TUI
// keymap.blood router semantics to the browser: standalone-modifier filtering,
// Ctrl+b prefix chords (double-tap literal, unknown chord consumed silently),
// direct Alt chords, and browser-only shortcuts (paste, fullscreen Keyboard
// Lock, font zoom). Pure module: no DOM access, so `node --test` can drive it.

export const MOD = Object.freeze({
  SHIFT: 1, ALT: 2, CTRL: 4, SUPER: 8, HYPER: 16, META: 32, CAPS_LOCK: 64, NUM_LOCK: 128,
})

// Functional key codes (Kitty/UI private-use), per the wire spec.
export const KEY = Object.freeze({
  TAB: 9, ENTER: 13, ESCAPE: 27, BACKSPACE: 127,
  INSERT: 57348, DELETE: 57349, LEFT: 57350, RIGHT: 57351, UP: 57352, DOWN: 57353,
  PAGE_UP: 57354, PAGE_DOWN: 57355, HOME: 57356, END: 57357, MENU: 57363, F1: 57364,
})

export const KIND = Object.freeze({ PRESS: 1, REPEAT: 2, RELEASE: 3 })

const FUNCTIONAL_BY_KEY = {
  Enter: KEY.ENTER, Tab: KEY.TAB, Backspace: KEY.BACKSPACE, Escape: KEY.ESCAPE,
  Insert: KEY.INSERT, Delete: KEY.DELETE,
  ArrowLeft: KEY.LEFT, ArrowRight: KEY.RIGHT, ArrowUp: KEY.UP, ArrowDown: KEY.DOWN,
  PageUp: KEY.PAGE_UP, PageDown: KEY.PAGE_DOWN, Home: KEY.HOME, End: KEY.END, Menu: KEY.MENU,
}

// Standalone modifier / lock keys never route and never cancel prefix mode.
export const STANDALONE_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock',
  'ScrollLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock',
])

// Unshifted US-QWERTY base scalars by `e.code` (0 = unused).
const US_KEY_BY_CODE = {
  KeyA: 97, KeyB: 98, KeyC: 99, KeyD: 100, KeyE: 101, KeyF: 102, KeyG: 103,
  KeyH: 104, KeyI: 105, KeyJ: 106, KeyK: 107, KeyL: 108, KeyM: 109, KeyN: 110,
  KeyO: 111, KeyP: 112, KeyQ: 113, KeyR: 114, KeyS: 115, KeyT: 116, KeyU: 117,
  KeyV: 118, KeyW: 119, KeyX: 120, KeyY: 121, KeyZ: 122,
  Digit0: 48, Digit1: 49, Digit2: 50, Digit3: 51, Digit4: 52,
  Digit5: 53, Digit6: 54, Digit7: 55, Digit8: 56, Digit9: 57,
  Minus: 45, Equal: 61, BracketLeft: 91, BracketRight: 93, Backslash: 92,
  Semicolon: 59, Quote: 39, Backquote: 96, Comma: 44, Period: 46, Slash: 47,
  Space: 32, IntlBackslash: 92, IntlRo: 47,
}

export function usKeyForCode(code) {
  return US_KEY_BY_CODE[code] ?? 0
}

function functionalKeyCode(keyText) {
  const direct = FUNCTIONAL_BY_KEY[keyText]
  if (direct != null) return direct
  const f = /^F(\d{1,2})$/.exec(keyText)
  if (f) {
    const n = Number(f[1])
    if (n >= 1 && n <= 35) return KEY.F1 + n - 1
  }
  return 0
}

// Printable Unicode scalar for `e.key` (excludes surrogates + PUA), else 0.
export function printableScalar(keyText) {
  const chars = [...keyText]
  if (chars.length !== 1) return 0
  const c = chars[0].codePointAt(0)
  if (c < 0x20 || c === 0x7f) return 0
  if (c >= 0xe000 && c <= 0xf8ff) return 0
  return c
}

function eventMods(e) {
  let mods = 0
  if (e.shiftKey) mods |= MOD.SHIFT
  if (e.altKey) mods |= MOD.ALT
  if (e.ctrlKey) mods |= MOD.CTRL
  if (e.metaKey) mods |= MOD.META
  if (e.getModifierState) {
    if (e.getModifierState('Hyper')) mods |= MOD.HYPER
    if (e.getModifierState('Super')) mods |= MOD.SUPER
    if (e.getModifierState('CapsLock')) mods |= MOD.CAPS_LOCK
    if (e.getModifierState('NumLock')) mods |= MOD.NUM_LOCK
  }
  return mods
}

// Encodes a browser keydown/keyup into the wire-spec Key event fields.
export function encodeKey(e, kind) {
  let mods0 = eventMods(e)
  const printable = printableScalar(e.key)
  const functional = functionalKeyCode(e.key)
  const usKey = usKeyForCode(e.code)
  let code = printable || functional
  let key = 0
  if (printable) {
    // `key` is the unshifted scalar: exact when Shift is up; with Shift, fall
    // back to the US base layout (letters unshift via code, symbols too).
    key = !(mods0 & MOD.SHIFT) ? printable : (usKey || printable)
    // AltGr produces printable characters with ctrl+alt set — strip both so it
    // reaches the shell as a normal character (international keyboards).
    if (e.getModifierState && e.getModifierState('AltGraph') && printable >= 0x20) {
      mods0 &= ~(MOD.CTRL | MOD.ALT)
    }
  }
  if (code === 0) return null
  return { code, mods: mods0, kind, key, us_key: usKey }
}

// ---------------------------------------------------------------------------
// KeyRouter
// ---------------------------------------------------------------------------

function isPrefixKey(prefixChar, e, mods) {
  if (mods & MOD.ALT) return false
  if (!(mods & MOD.CTRL)) return false
  const c = printableScalar(e.key)
  const lower = prefixChar.toLowerCase().codePointAt(0)
  const upper = prefixChar.toUpperCase().codePointAt(0)
  const ctrlCode = lower - 96
  return c === lower || c === upper || e.code === `Key${prefixChar.toUpperCase()}` || c === ctrlCode
}

// `handlers`:
//   sendKey(ev)      — forward an encoded Key event to the active pane
//   sendRaw(text)    — SendInput bytes (prefix literal, escape hatch)
//   action(name, arg) — named shell command (splitH, detach, focusDir, ...)
// `opts`: { prefixKey = 'b' }
export class KeyRouter {
  constructor(handlers, opts = {}) {
    this.handlers = handlers
    this.prefixKey = opts.prefixKey || 'b'
    this.prefixActive = false
  }

  // Returns 'consumed' | 'forwarded' | 'ignored'. The caller preventDefaults
  // everything except 'ignored'.
  keydown(e) {
    const mods = eventMods(e)
    if (STANDALONE_KEYS.has(e.key)) return 'ignored'

    // Browser-only shortcuts.
    if (mods & MOD.CTRL && mods & MOD.SHIFT && !(mods & MOD.ALT)) {
      const k = e.key.toUpperCase()
      if (k === 'V' || e.code === 'KeyV') return this.act('pasteFromClipboard')
      if (k === 'C' || e.code === 'KeyC') return this.act('copySelection')
      if (k === 'F' || e.code === 'KeyF') return this.act('toggleFullscreen')
      if (k === 'W' || e.code === 'KeyW') {
        // Windowed browsers may still swallow this; Ctrl+b w always works.
        this.handlers.sendRaw('\x17')
        return 'consumed'
      }
    }
    if ((mods & MOD.CTRL) && !(mods & (MOD.ALT | MOD.SHIFT))) {
      const c = printableScalar(e.key)
      if (c === '+'.codePointAt(0) || c === '='.codePointAt(0)) {
        this.handlers.action('fontZoom', 1)
        return 'consumed'
      }
      if (c === '-'.codePointAt(0)) {
        this.handlers.action('fontZoom', -1)
        return 'consumed'
      }
      if (c === '0'.codePointAt(0)) {
        this.handlers.action('fontZoom', 0)
        return 'consumed'
      }
    }
    if (e.key === 'F11' && !(mods & (MOD.CTRL | MOD.ALT | MOD.META))) {
      this.handlers.action('toggleFullscreen')
      return 'consumed'
    }

    // Ctrl+b prefix mode.
    if (isPrefixKey(this.prefixKey, e, mods)) {
      if (this.prefixActive) {
        this.prefixActive = false
        this.handlers.sendRaw(String.fromCharCode(this.prefixKey.toLowerCase().charCodeAt(0) - 96))
        return 'consumed'
      }
      this.prefixActive = true
      return 'consumed'
    }

    // Prefix chords (unknown chords are consumed silently, matching the TUI).
    if (this.prefixActive) {
      this.prefixActive = false
      const shift = (mods & MOD.SHIFT) !== 0
      const plain = shift && printableScalar(e.key) !== 0
        ? String.fromCodePoint(printableScalar(e.key))
        : e.key
      switch (plain) {
        case '%': case '|': return this.act('splitH')
        case '"': case '-': return this.act('splitV')
        case 'd': case 'D': return this.act('detach')
        case 'x': return this.act('closePane')
        case 'z': return this.act('toggleZoom')
        case 'b': return this.act('toggleSidebar')
        case 'a': return this.act('nextAttention')
        case 'A': return this.act('triage')
        case 'c': return this.act('createWorkspace')
        case 'n': return this.act('nextWorkspace')
        case 'p': return this.act('prevWorkspace')
        case ',': return this.act('deferred', 'workspace rename (P2.1)')
        case 'r': return this.act('resetTheme')
        case 'T': return this.act('cycleTheme')
        case '[': return this.act('deferred', 'copy mode (P2.2)')
        case 'w': this.handlers.sendRaw('\x17'); return 'consumed'
        case '1': case '2': case '3': case '4': case '5':
        case '6': case '7': case '8': case '9':
          return this.act('focusWsIndex', Number(plain) - 1)
        case 'ArrowLeft': return this.act('focusDir', 'left')
        case 'ArrowRight': return this.act('focusDir', 'right')
        case 'ArrowUp': return this.act('focusDir', 'up')
        case 'ArrowDown': return this.act('focusDir', 'down')
        case 'H': return this.act('resize', ['h', -50])
        case 'L': return this.act('resize', ['h', 50])
        case 'K': return this.act('resize', ['v', -50])
        case 'J': return this.act('resize', ['v', 50])
        default: return 'consumed'
      }
    }

    // Direct Alt chords (no Ctrl), matching keymap.blood.
    if ((mods & MOD.ALT) && !(mods & MOD.CTRL) && !(mods & MOD.META)) {
      const c = printableScalar(e.key)
      const lower = String.fromCodePoint(c).toLowerCase()
      if (lower === 'n') return this.act('nextAttention')
      if (lower === 'b') return this.act('toggleSidebar')
      if (lower === 'h') return this.act('focusDir', 'left')
      if (lower === 'j') return this.act('focusDir', 'down')
      if (lower === 'k') return this.act('focusDir', 'up')
      if (lower === 'l') return this.act('focusDir', 'right')
      if (c >= '1'.codePointAt(0) && c <= '9'.codePointAt(0)) {
        return this.act('focusWsIndex', c - '1'.codePointAt(0))
      }
    }

    // Everything else forwards to the active pane.
    const kind = e.repeat ? KIND.REPEAT : KIND.PRESS
    const encoded = encodeKey(e, kind)
    if (encoded) {
      this.handlers.sendKey(encoded)
      return 'forwarded'
    }
    return 'ignored'
  }

  // Release events: forwarded directly (never through prefix state), same as
  // the TUI router; callers gate on the active pane's kitty_event_types.
  keyup(e) {
    if (STANDALONE_KEYS.has(e.key)) return 'ignored'
    if (this.prefixActive) return 'ignored'
    const encoded = encodeKey(e, KIND.RELEASE)
    if (encoded) {
      this.handlers.sendKey(encoded)
      return 'forwarded'
    }
    return 'ignored'
  }

  act(name, arg) {
    this.handlers.action(name, arg)
    return 'consumed'
  }
}

// Normalizes browser WheelEvent deltas into signed terminal scroll steps
// (deltaY < 0 -> positive = UP, matching OS scroll settings and vt.ScrollTarget.Delta).
export function accumulateWheel(acc = 0, deltaY, deltaMode, cellHCss, rows, linesPerStep = 1) {
  if (!deltaY) return { steps: 0, acc }
  const lines = deltaMode === 1 ? -deltaY : deltaMode === 2 ? -deltaY * rows : -deltaY / cellHCss
  let delta = lines / linesPerStep
  if (deltaMode === 1 && Math.abs(delta) < 1) delta = Math.sign(delta)
  const next = (acc && Math.sign(acc) !== Math.sign(delta)) ? delta : acc + delta
  const steps = Math.trunc(next)
  return { steps, acc: next - steps }
}
