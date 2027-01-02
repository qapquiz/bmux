// Pure-logic tests for web_assets/keymap.js — run with `node --test` (no npm).
// The module is DOM-free by design so these run in plain Node with duck-typed
// "KeyboardEvent" objects.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeKey, printableScalar, usKeyForCode, KeyRouter, accumulateWheel, MOD, KEY, KIND } from '../web_assets/keymap.js'

function ev(props) {
  return {
    key: '', code: '', repeat: false,
    shiftKey: false, altKey: false, ctrlKey: false, metaKey: false,
    ...props,
  }
}

function router() {
  const calls = []
  const r = new KeyRouter({
    sendKey: (k) => calls.push(['key', k]),
    sendRaw: (t) => calls.push(['raw', t]),
    action: (name, arg) => calls.push(['action', name, arg]),
  })
  return { calls, r }
}

test('printableScalar validates printable non-PUA scalars', () => {
  assert.equal(printableScalar('a'), 97)
  assert.equal(printableScalar('%'), 37)
  assert.equal(printableScalar('é'), 233)
  assert.equal(printableScalar('😀'), 0x1f600)
  assert.equal(printableScalar('Enter'), 0)
  assert.equal(printableScalar('Shift'), 0)
  assert.equal(printableScalar('\uE000'), 0) // PUA blocked
  assert.equal(printableScalar('ab'), 0) // multi-char
})

test('usKeyForCode maps the US base layout', () => {
  assert.equal(usKeyForCode('KeyA'), 97)
  assert.equal(usKeyForCode('KeyZ'), 122)
  assert.equal(usKeyForCode('Digit1'), 49)
  assert.equal(usKeyForCode('Minus'), 45)
  assert.equal(usKeyForCode('BracketLeft'), 91)
  assert.equal(usKeyForCode('F5'), 0)
  assert.equal(usKeyForCode('Whatever'), 0)
})

test('encodeKey maps printable keys with exact wire fields', () => {
  const k = encodeKey(ev({ key: 'a', code: 'KeyA' }), KIND.PRESS)
  assert.deepEqual(k, { code: 97, mods: 0, kind: 1, key: 97, us_key: 97 })
  const k2 = encodeKey(ev({ key: 'A', code: 'KeyA', shiftKey: true }), KIND.PRESS)
  assert.deepEqual(k2, { code: 65, mods: MOD.SHIFT, kind: 1, key: 97, us_key: 97 })
  const k3 = encodeKey(ev({ key: '%', code: 'Digit5', shiftKey: true }), KIND.REPEAT)
  assert.equal(k3.code, 37)
  assert.equal(k3.kind, KIND.REPEAT)
  assert.equal(k3.key, 53) // shifted: falls back to US base digit
})

test('encodeKey maps functional keys with zero key/us_key', () => {
  const cases = {
    ArrowLeft: KEY.LEFT, ArrowUp: KEY.UP, PageUp: KEY.PAGE_UP,
    End: KEY.END, Insert: KEY.INSERT, Delete: KEY.DELETE, Escape: KEY.ESCAPE,
    Backspace: KEY.BACKSPACE, Enter: KEY.ENTER, Tab: KEY.TAB,
  }
  for (const [name, code] of Object.entries(cases)) {
    const k = encodeKey(ev({ key: name, code: 'Unidentified' }), KIND.PRESS)
    assert.equal(k.code, code, name)
    assert.equal(k.key, 0, name)
    assert.equal(k.us_key, 0, name)
  }
  assert.equal(encodeKey(ev({ key: 'F1', code: 'F1' }), KIND.PRESS).code, 57364)
  assert.equal(encodeKey(ev({ key: 'F5', code: 'F5' }), KIND.PRESS).code, 57368)
  assert.equal(encodeKey(ev({ key: 'F35', code: 'F35' }), KIND.PRESS).code, 57398)
})

test('encodeKey composes the modifier bitmask', () => {
  const k = encodeKey(ev({ key: 'x', code: 'KeyX', ctrlKey: true, altKey: true }), KIND.PRESS)
  assert.equal(k.mods, MOD.CTRL | MOD.ALT)
  const k2 = encodeKey(ev({ key: 'x', code: 'KeyX', metaKey: true }), KIND.PRESS)
  assert.equal(k2.mods, MOD.META)
  const k3 = encodeKey({
    key: 'x', code: 'KeyX',
    getModifierState: (s) => s === 'CapsLock' || s === 'NumLock',
  }, KIND.PRESS)
  assert.equal(k3.mods, MOD.CAPS_LOCK | MOD.NUM_LOCK)
})

test('encodeKey strips ctrl+alt for AltGr printable characters', () => {
  const k = encodeKey({
    key: '@', code: 'KeyQ', ctrlKey: true, altKey: true,
    getModifierState: (s) => s === 'AltGraph',
  }, KIND.PRESS)
  assert.equal(k.code, '@'.codePointAt(0))
  assert.equal(k.mods, 0)
})

test('encodeKey keeps ctrl+alt for non-AltGr combos', () => {
  const k = encodeKey({ key: 'x', code: 'KeyX', ctrlKey: true, altKey: true }, KIND.PRESS)
  assert.equal(k.mods, MOD.CTRL | MOD.ALT)
})

test('encodeKey returns null for unroutable keys', () => {
  assert.equal(encodeKey(ev({ key: 'Shift', code: 'ShiftLeft' }), KIND.PRESS), null)
  assert.equal(encodeKey(ev({ key: 'Dead', code: 'Quote' }), KIND.PRESS), null)
  assert.equal(encodeKey(ev({ key: 'Unidentified', code: '' }), KIND.PRESS), null)
})

test('prefix mode: enter, unknown chord consumed, double-tap literal', () => {
  const { calls, r } = router()
  const ctrlB = ev({ key: 'b', code: 'KeyB', ctrlKey: true })
  assert.equal(r.keydown(ctrlB), 'consumed')
  assert.deepEqual(calls, [])
  // Unknown chord: consumed, nothing forwarded (matches the TUI).
  assert.equal(r.keydown(ev({ key: 'q', code: 'KeyQ' })), 'consumed')
  assert.deepEqual(calls, [])
  assert.equal(r.prefixActive, false)
  // Double Ctrl+b forwards the literal 0x02 (first press re-enters prefix,
  // second press within prefix mode sends the byte).
  assert.equal(r.keydown(ctrlB), 'consumed')
  assert.deepEqual(calls, [])
  assert.equal(r.keydown(ctrlB), 'consumed')
  assert.deepEqual(calls, [['raw', '\x02']])
})

test('prefix chords dispatch shell actions', () => {
  const { calls, r } = router()
  const withPrefix = (e) => {
    r.keydown(ev({ key: 'b', code: 'KeyB', ctrlKey: true }))
    return r.keydown(e)
  }
  assert.equal(withPrefix(ev({ key: '%', code: 'Digit5', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'splitH', undefined])
  assert.equal(withPrefix(ev({ key: '|', code: 'Backslash', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'splitH', undefined])
  assert.equal(withPrefix(ev({ key: '-', code: 'Minus' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'splitV', undefined])
  assert.equal(withPrefix(ev({ key: 'd', code: 'KeyD' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'detach', undefined])
  assert.equal(withPrefix(ev({ key: 'D', code: 'KeyD', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'detach', undefined])
  assert.equal(withPrefix(ev({ key: '5', code: 'Digit5' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'focusWsIndex', 4])
  assert.equal(withPrefix(ev({ key: 'ArrowDown', code: 'ArrowDown' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'focusDir', 'down'])
  assert.equal(withPrefix(ev({ key: 'J', code: 'KeyJ', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'resize', ['v', 50]])
  assert.equal(withPrefix(ev({ key: 'K', code: 'KeyK', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'resize', ['v', -50]])
  assert.equal(withPrefix(ev({ key: 'H', code: 'KeyH', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'resize', ['h', -50]])
  assert.equal(withPrefix(ev({ key: 'L', code: 'KeyL', shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'resize', ['h', 50]])
  assert.equal(withPrefix(ev({ key: 'w', code: 'KeyW' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['raw', '\x17'])
  assert.equal(withPrefix(ev({ key: '[', code: 'BracketLeft' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'deferred', 'copy mode (P2.2)'])
})

test('direct Alt chords require no Ctrl', () => {
  const { calls, r } = router()
  assert.equal(r.keydown(ev({ key: 'j', code: 'KeyJ', altKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'focusDir', 'down'])
  assert.equal(r.keydown(ev({ key: 'J', code: 'KeyJ', altKey: true, shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'focusDir', 'down'])
  assert.equal(r.keydown(ev({ key: '7', code: 'Digit7', altKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'focusWsIndex', 6])
  calls.length = 0
  // Alt+Ctrl combos are not shell chords — forwarded to the pane.
  assert.equal(r.keydown(ev({ key: 'j', code: 'KeyJ', altKey: true, ctrlKey: true })), 'forwarded')
  assert.equal(calls[0][0], 'key')
  assert.equal(calls[0][1].mods, MOD.CTRL | MOD.ALT)
})

test('browser shortcuts: paste, fullscreen, font zoom, escape hatch', () => {
  const { calls, r } = router()
  assert.equal(r.keydown(ev({ key: 'v', code: 'KeyV', ctrlKey: true, shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'pasteFromClipboard', undefined])
  assert.equal(r.keydown(ev({ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'copySelection', undefined])
  assert.equal(r.keydown(ev({ key: 'f', code: 'KeyF', ctrlKey: true, shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'toggleFullscreen', undefined])
  assert.equal(r.keydown(ev({ key: 'w', code: 'KeyW', ctrlKey: true, shiftKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['raw', '\x17'])
  assert.equal(r.keydown(ev({ key: 'F11', code: 'F11' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'toggleFullscreen', undefined])
  // Modified F-keys are not the fullscreen shortcut — forward them.
  assert.equal(r.keydown(ev({ key: 'F11', code: 'F11', ctrlKey: true })), 'forwarded')
  assert.equal(r.keydown(ev({ key: '=', code: 'Equal', ctrlKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'fontZoom', 1])
  assert.equal(r.keydown(ev({ key: '-', code: 'Minus', ctrlKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'fontZoom', -1])
  assert.equal(r.keydown(ev({ key: '0', code: 'Digit0', ctrlKey: true })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'fontZoom', 0])
})

test('plain keys forward with modifiers and repeats', () => {
  const { calls, r } = router()
  assert.equal(r.keydown(ev({ key: 'x', code: 'KeyX', ctrlKey: true })), 'forwarded')
  assert.equal(calls.at(-1)[0], 'key')
  assert.equal(calls.at(-1)[1].mods, MOD.CTRL)
  assert.equal(r.keydown(ev({ key: 'Enter', code: 'Enter', repeat: true })), 'forwarded')
  assert.equal(calls.at(-1)[1].kind, KIND.REPEAT)
  assert.equal(r.keydown(ev({ key: ' ', code: 'Space' })), 'forwarded')
  assert.equal(calls.at(-1)[1].code, 32)
})

test('standalone modifiers are ignored and never cancel prefix mode', () => {
  const { calls, r } = router()
  r.keydown(ev({ key: 'b', code: 'KeyB', ctrlKey: true }))
  assert.equal(r.keydown(ev({ key: 'Shift', code: 'ShiftLeft' })), 'ignored')
  assert.equal(r.prefixActive, true)
  assert.equal(r.keydown(ev({ key: 'z', code: 'KeyZ' })), 'consumed')
  assert.deepEqual(calls.at(-1), ['action', 'toggleZoom', undefined])
})

test('keyup releases are forwarded and blocked during prefix mode', () => {
  const { calls, r } = router()
  assert.equal(r.keyup(ev({ key: 'a', code: 'KeyA' })), 'forwarded')
  assert.equal(calls.at(-1)[1].kind, KIND.RELEASE)
  r.keydown(ev({ key: 'b', code: 'KeyB', ctrlKey: true }))
  assert.equal(r.keyup(ev({ key: 'a', code: 'KeyA' })), 'ignored')
})

test('accumulateWheel matches OS scroll direction and touchpad pixel accumulation', () => {
  const run = (deltas, perStep) => deltas.reduce((s, dy) => {
    const r = accumulateWheel(s.acc, dy, 0, 17, 24, perStep)
    return { acc: r.acc, steps: s.steps + r.steps }
  }, { acc: 0, steps: 0 }).steps

  assert.equal(accumulateWheel(0, -17, 0, 17, 24, 1).steps, 1)
  assert.equal(accumulateWheel(0, 17, 0, 17, 24, 1).steps, -1)
  assert.equal(run([-5, -5, -5, -5], 1), 1)
  assert.equal(run([-10, -15, -15, -15], 3), 1)
  // Direction flip resets leftover fractional remainder immediately.
  const up = accumulateWheel(0, -12, 0, 17, 24, 1)
  assert.equal(accumulateWheel(up.acc, 17, 0, 17, 24, 1).steps, -1)
  // Horizontal-only swipe (deltaY === 0) never scrolls; discrete line-mode wheel fires >= 1 tick.
  assert.deepEqual(accumulateWheel(0.5, 0, 0, 17, 24, 1), { steps: 0, acc: 0.5 })
  assert.equal(accumulateWheel(0, -1, 1, 17, 24, 3).steps, 1)
  assert.equal(accumulateWheel(0, 3, 1, 17, 24, 3).steps, -1)
})
