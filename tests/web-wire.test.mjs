// Pure-logic tests for web_assets/wire.js — run with `node --test` (no npm).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeBinaryFrameDelta } from '../web_assets/wire.js'

function pushUvar(out, v) {
  let rem = v
  while (true) {
    const b = rem % 128
    rem = Math.floor(rem / 128)
    if (rem === 0) {
      out.push(b)
      return
    }
    out.push(b | 0x80)
  }
}

function pushColor(out, c) {
  if (c === 'Default') {
    out.push(0x00)
  } else if (c.Indexed) {
    out.push(0x01, c.Indexed[0])
  } else {
    out.push(0x02, c.Rgb.r, c.Rgb.g, c.Rgb.b)
  }
}

function pushStr(out, s) {
  const bytes = new TextEncoder().encode(s)
  pushUvar(out, bytes.length)
  for (const b of bytes) out.push(b)
}

function encodeTestDelta(fd) {
  const out = [0x42, 0x01]
  pushUvar(out, fd.seq)
  pushUvar(out, fd.panes.length)
  for (const pd of fd.panes) {
    pushUvar(out, pd.pane_id)
    const flags =
      (pd.cursor_visible ? 1 : 0) |
      (pd.alt_screen ? 2 : 0) |
      (pd.kitty_event_types ? 4 : 0)
    out.push(flags, pd.cursor_shape, pd.mouse_tracking)
    pushUvar(out, pd.cursor_row)
    pushUvar(out, pd.cursor_col)
    pushUvar(out, pd.scrollback_len)
    pushUvar(out, pd.scroll_offset)
    pushUvar(out, pd.row_idx.length)
    for (let i = 0; i < pd.row_idx.length; i++) {
      const r = pd.rows[i]
      pushUvar(out, pd.row_idx[i])
      const rf =
        (r.bg_spans.length ? 1 : 0) |
        (r.runs.length ? 2 : 0) |
        (r.links && r.links.length ? 4 : 0)
      out.push(rf)
      if (r.bg_spans.length) {
        pushUvar(out, r.bg_spans.length)
        for (const s of r.bg_spans) {
          pushUvar(out, s.start_col)
          pushUvar(out, s.end_col)
          pushColor(out, s.color)
        }
      }
      if (r.runs.length) {
        pushUvar(out, r.runs.length)
        for (const run of r.runs) {
          pushUvar(out, run.start_col)
          pushUvar(out, run.attrs)
          pushColor(out, run.fg)
          pushColor(out, run.bg)
          pushStr(out, run.text)
        }
      }
      if (r.links && r.links.length) {
        pushUvar(out, r.links.length)
        for (const l of r.links) {
          pushUvar(out, l.start_col)
          pushUvar(out, l.end_col)
          pushStr(out, l.uri)
        }
      }
    }
  }
  return new Uint8Array(out)
}

const GOLDEN = new Uint8Array([
  0x42, 0x01, 0x07, 0x01,
  0x02, 0x05, 0x04, 0x02,
  0x03, 0x09, 0x78, 0x00, 0x02,
  0x00, 0x00,
  0x03, 0x07,
  0x01, 0x00, 0x04, 0x02, 10, 20, 30,
  0x01, 0x01, 0x05, 0x01, 196, 0x00, 0x05, 0x68, 0x69, 0xe2, 0x9c, 0x93,
  0x01, 0x01, 0x04, 0x0b, 0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x61, 0x2e, 0x62,
])

test('exact golden vector matching Blood encode_frame_delta_bin byte-for-byte', () => {
  assert.deepEqual(decodeBinaryFrameDelta(GOLDEN.buffer), {
    seq: 7,
    panes: [
      {
        pane_id: 2,
        cursor_visible: true,
        cursor_row: 3,
        cursor_col: 9,
        cursor_shape: 4,
        scrollback_len: 120,
        scroll_offset: 0,
        mouse_tracking: 2,
        alt_screen: false,
        kitty_event_types: true,
        row_idx: [0, 3],
        rows: [
          { bg_spans: [], runs: [] },
          {
            bg_spans: [{ start_col: 0, end_col: 4, color: { Rgb: { r: 10, g: 20, b: 30 } } }],
            runs: [
              {
                start_col: 1,
                text: 'hi✓',
                fg: { Indexed: { 0: 196 } },
                bg: 'Default',
                attrs: 5,
              },
            ],
            links: [{ start_col: 1, end_col: 4, uri: 'https://a.b' }],
          },
        ],
      },
    ],
  })
})

test('decodes multi-pane, empty rows, all colors, OSC 8 links, CJK/emoji UTF-8, and >2^32 varints', () => {
  const delta = {
    seq: 5_000_000_000, // > 2^32 (33 bits, 5-byte LEB128)
    panes: [
      {
        pane_id: 1,
        cursor_visible: false,
        cursor_row: 0,
        cursor_col: 0,
        cursor_shape: 2,
        scrollback_len: 0,
        scroll_offset: 0,
        mouse_tracking: 0,
        alt_screen: true,
        kitty_event_types: false,
        row_idx: [],
        rows: [],
      },
      {
        pane_id: 900_000_000_001,
        cursor_visible: true,
        cursor_row: 12,
        cursor_col: 44,
        cursor_shape: 6,
        scrollback_len: 4_500_000_123,
        scroll_offset: 199,
        mouse_tracking: 4,
        alt_screen: false,
        kitty_event_types: true,
        row_idx: [0, 4],
        rows: [
          { bg_spans: [], runs: [] },
          {
            bg_spans: [
              { start_col: 0, end_col: 10, color: 'Default' },
              { start_col: 10, end_col: 20, color: { Indexed: { 0: 42 } } },
            ],
            runs: [
              {
                start_col: 0,
                text: '你好🚀世界',
                fg: { Rgb: { r: 255, g: 128, b: 0 } },
                bg: { Indexed: { 0: 17 } },
                attrs: 0x03ff,
              },
            ],
            links: [{ start_col: 2, end_col: 8, uri: 'https://bmux.dev/日本語' }],
          },
        ],
      },
    ],
  }
  const encoded = encodeTestDelta(delta)
  // Verify exact JSON-shape match (pane 1 has no links, so links key is omitted).
  assert.deepEqual(decodeBinaryFrameDelta(encoded), delta)
  assert.deepEqual(decodeBinaryFrameDelta(encoded.buffer), delta)

  // Cursor-only delta (1 pane, 0 rows = 13 bytes total, 9-byte PaneDelta).
  const cursorOnly = {
    seq: 2,
    panes: [
      {
        pane_id: 1, cursor_visible: true, cursor_row: 1, cursor_col: 5, cursor_shape: 2,
        scrollback_len: 0, scroll_offset: 0, mouse_tracking: 0, alt_screen: false, kitty_event_types: false,
        row_idx: [], rows: [],
      },
    ],
  }
  const cursorOnlyBin = encodeTestDelta(cursorOnly)
  assert.equal(cursorOnlyBin.length, 13)
  assert.deepEqual(decodeBinaryFrameDelta(cursorOnlyBin), cursorOnly)
})

test('rejects truncated, trailing, bad magic/version, reserved bits, bad color, bad UTF-8, and oversized varints', () => {
  const flip = (a, i, v) => { const c = a.slice(); c[i] = v; return c }

  // Every strict prefix is rejected.
  for (let cut = 0; cut < GOLDEN.length; cut++) {
    assert.equal(decodeBinaryFrameDelta(GOLDEN.subarray(0, cut)), null, `cut=${cut}`)
  }

  const cases = [
    new Uint8Array([...GOLDEN, 0x00]),        // trailing byte
    flip(GOLDEN, 0, 0x41),                    // bad magic
    flip(GOLDEN, 1, 0x02),                    // bad version
    flip(GOLDEN, 5, GOLDEN[5] | 0x08),        // reserved pane flags
    flip(GOLDEN, 14, 0x08),                   // reserved row flags
    flip(GOLDEN, 20, 0x03),                   // invalid color tag
    flip(GOLDEN, 33, 0xff),                   // invalid UTF-8
    new Uint8Array([0x42, 0x01, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0x00]), // >8-byte varint
    new Uint8Array([0x42, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x10, 0x00]),       // >MAX_SAFE_INTEGER
    null,
    'hello',
  ]
  for (const input of cases) {
    assert.equal(decodeBinaryFrameDelta(input), null)
  }
})
