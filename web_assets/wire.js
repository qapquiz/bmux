// bmux web — compact binary FrameDelta v1 decoder (`opcode = 0x2`).
// Pure, DOM-free ES module so `node --test` and browser clients share it.

const BIN_FRAME_MAGIC = 0x42
const BIN_FRAME_DELTA_V1 = 0x01
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const BAD = {}

/**
 * Decodes one `BMUX Binary FrameDelta v1` message from an ArrayBuffer or Uint8Array.
 * Returns `{ seq, panes: [...] }` matching the JSON `FrameDelta` shape, or `null`
 * on any malformed, truncated, or trailing-byte input.
 */
export function decodeBinaryFrameDelta(input) {
  const bytes =
    input instanceof ArrayBuffer ? new Uint8Array(input) :
    input instanceof Uint8Array ? input : null
  if (!bytes) return null

  let pos = 0

  function readU8() {
    if (pos >= bytes.length) throw BAD
    return bytes[pos++]
  }

  // Overflow-safe unsigned LEB128 without 32-bit bitwise shifts (up to 8 bytes / MAX_SAFE_INTEGER).
  function readUvar() {
    let v = 0
    let mul = 1
    for (let i = 0; i < 8; i++) {
      const b = readU8()
      v += (b & 0x7f) * mul
      if (v > Number.MAX_SAFE_INTEGER) throw BAD
      if ((b & 0x80) === 0) return v
      mul *= 128
    }
    throw BAD
  }

  function readColor() {
    const tag = readU8()
    if (tag === 0) return 'Default'
    if (tag === 1) return { Indexed: { 0: readU8() } }
    if (tag === 2) return { Rgb: { r: readU8(), g: readU8(), b: readU8() } }
    throw BAD
  }

  function readUtf8() {
    const len = readUvar()
    if (len > bytes.length - pos) throw BAD
    const slice = bytes.subarray(pos, pos + len)
    pos += len
    try {
      return UTF8.decode(slice)
    } catch {
      throw BAD
    }
  }

  try {
    if (readU8() !== BIN_FRAME_MAGIC || readU8() !== BIN_FRAME_DELTA_V1) throw BAD

    const seq = readUvar()
    const paneCount = readUvar()
    const panes = []

    for (let pi = 0; pi < paneCount; pi++) {
      const paneId = readUvar()
      const flags = readU8()
      if ((flags & ~0x07) !== 0) throw BAD
      const cursorShape = readU8()
      const mouseTracking = readU8()
      const cursorRow = readUvar()
      const cursorCol = readUvar()
      const scrollbackLen = readUvar()
      const scrollOffset = readUvar()
      const rowCount = readUvar()

      const rowIdx = []
      const rows = []
      for (let ri = 0; ri < rowCount; ri++) {
        rowIdx.push(readUvar())
        const rflags = readU8()
        if ((rflags & ~0x07) !== 0) throw BAD

        const bgSpans = []
        if ((rflags & 0x01) !== 0) {
          const n = readUvar()
          for (let i = 0; i < n; i++) {
            bgSpans.push({ start_col: readUvar(), end_col: readUvar(), color: readColor() })
          }
        }

        const runs = []
        if ((rflags & 0x02) !== 0) {
          const n = readUvar()
          for (let i = 0; i < n; i++) {
            const startCol = readUvar()
            const attrs = readUvar()
            if (attrs > 0xffff) throw BAD
            const fg = readColor()
            const bg = readColor()
            const text = readUtf8()
            runs.push({ start_col: startCol, text, fg, bg, attrs })
          }
        }

        const row = { bg_spans: bgSpans, runs }
        if ((rflags & 0x04) !== 0) {
          const n = readUvar()
          const links = []
          for (let i = 0; i < n; i++) {
            links.push({ start_col: readUvar(), end_col: readUvar(), uri: readUtf8() })
          }
          row.links = links
        }
        rows.push(row)
      }

      panes.push({
        pane_id: paneId,
        cursor_visible: (flags & 0x01) !== 0,
        cursor_row: cursorRow,
        cursor_col: cursorCol,
        cursor_shape: cursorShape,
        scrollback_len: scrollbackLen,
        scroll_offset: scrollOffset,
        mouse_tracking: mouseTracking,
        alt_screen: (flags & 0x02) !== 0,
        kitty_event_types: (flags & 0x04) !== 0,
        row_idx: rowIdx,
        rows,
      })
    }

    if (pos !== bytes.length) throw BAD
    return { seq, panes }
  } catch (e) {
    if (e === BAD) return null
    throw e
  }
}
