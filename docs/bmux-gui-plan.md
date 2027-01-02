# `bmux web` — Localhost PWA Desktop Client Plan & Wire Protocol Spec

> **Self-contained handoff spec.** Everything needed to build `bmux web` (an embedded localhost HTTP/WebSocket bridge in `bmux` plus an installable desktop PWA frontend for Windows, macOS, and Linux) against the `bmux` (`v0.1.23+`) daemon. Every JSON shape, constant, bitmask, layout equation, and palette hex value below is verified directly against `bmux` (`Blood v0.0.30`) and live `./bmux bridge` captures.

---

## 1. Architecture & Transport

### Client–Server Split (Zero-ConPTY Localhost PWA Model)
- **`bmux` daemon (headless core on Linux / WSL2):** Owns all PTYs (`PosixPty`), terminal emulators (`pkg/vt`), binary split-tree layouts (`LayoutTree`), workspaces, pane zoom, OSC 7501 agent status/attention queue, scrollback/search/selection, and the CLI control plane.
- **`bmux attach` (TUI client):** Terminal-in-terminal frontend over the daemon Unix domain socket.
- **`bmux bridge` (raw stdio relay):** Headless stdio ↔ Unix socket bridge kept for external native/scripted clients.
- **`bmux web` (embedded localhost HTTP + WebSocket server + installable PWA):** Runs directly inside the Linux/WSL2 `bmux` binary (zero Windows compiler/MSVC toolchain needed!), serves a zero-npm installable desktop PWA (`manifest.webmanifest` + `window-controls-overlay` + service worker), and bridges WebSocket text frames 1:1 to the daemon Unix socket. On Windows + WSL2, WSL2 automatically forwards `http://localhost:<port>` to Windows Edge/Chrome — sharing live sessions seamlessly with TUI and SSH clients while **completely bypassing ConPTY**.

### Block-Based Workspace Architecture (`Terminal` as First `BlockKind`)
The PWA frontend treats every tile/pane inside a workspace as a **`Block`**, rather than hardcoding the workspace stage to terminal grids. **Only `TerminalBlock` is implemented for now**, but establishing this seam from Phase 1 allows future **dynamic UI blocks** (e.g., agent-driven live UI trees, diff/markdown/artifact viewers, approval cards, structured forms/inspectors) to plug directly into the same workspace splits, headers, sidebar, zoom, focus, and theme system without rewriting the shell:

```text
BlockId = u64

enum BlockKind {
    Terminal(TerminalBlock),   // Only implemented block kind for now (backed by bmux WirePaneFrame)
    // Future: dynamic UI block kinds (declarative UI tree, approval cards, diffs, viewers, etc.)
}

struct BlockMeta {
    id: BlockId,
    workspace_id: u64,
    title: str,                // Display name (e.g. pane name / app / OSC title / dynamic block title)
    subtitle: str,             // Optional secondary text (e.g. OSC 7501 msg)
    alive: bool,
    zoomed: bool,
    status: PaneStatusSummary, // Unified state/kind/progress/needs_attention for chrome & notifications
}
```

**Clean Host ↔ Block Seam (Keep Minimal — No Speculative Dynamic UI Yet):**
1. **Block Host / Shell owns workspace chrome & pixel layout:** Window Controls Overlay titlebar, sidebar, status bar, walking `RenderFrame.layout_tree` (or full stage when `zoomed_pane` is set) into exact CSS/physical pixel rects + `1–2 px` draggable split dividers, block headers (any pixel height or `0 px` headerless; active dot, title, `ZOOM +N`, status/progress badge), focus & zoom state, global keybindings (`Ctrl+b` prefix, direct `Alt` chords), clipboard, notifications, and `ThemePalette`. The shell operates strictly in **pixels** and `BlockMeta` — never assuming every block is a monospace cell grid.
2. **Each `Block` owns its content rect:** Given a pixel `content_rect` (below the block header) and `ThemePalette`, the block handles:
   - **Render:** Paint inside `content_rect` (`TerminalBlock` renders `WireBgSpan` + `WireRun` + DECSCUSR cursor + selection/copy cursor on a DPR-snapped `<canvas>`).
   - **Resize / Metrics:** `TerminalBlock` computes `cols = max(1, floor(content_w / cell_w))`, `rows = max(1, floor(content_h / cell_h))` and reports exact per-pane sizes to the daemon via `SetPaneSizes` whenever any pane's cell dimensions change; future dynamic UI blocks lay out directly in CSS/DOM or canvas pixels with zero terminal-cell coupling.
   - **Input:** Receives block-local key/IME/paste/focus/pointer/wheel events (with pixel coords relative to `content_rect`) whenever global shell shortcuts do not consume them. `TerminalBlock` translates block-local pixels → 0-based terminal `(col, row)` for selection and `PaneInputEvent.{Key, Paste, Focus, Mouse}`.
3. **Current scope rule:** Implement **only `BlockKind.Terminal(TerminalBlock)`** in Phases 1–2; do not build speculative dynamic-UI schemas or widgets yet — just keep the `Block` / `BlockMeta` / `content_rect` boundary clean so adding a new `BlockKind` later is purely additive.

### `bmux web` CLI & Transport Architecture

```sh
bmux web [-s|--session NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]
```

| Environment | How to Run & Connect | Notes |
|---|---|---|
| **Windows + WSL2 (primary)** | Run `bmux web` inside WSL2; open `http://localhost:7680` in Edge or Chrome on Windows and click **Install app**. | WSL2 forwards `localhost:7680` automatically; Edge/Chrome treats `http://localhost:<port>` as a secure context (no TLS certs needed). |
| **Local Linux / macOS** | Run `bmux web`; open `http://localhost:7680` in Chromium/Chrome/Edge and install as PWA. | Zero ConPTY, zero X11/Wayland native build setup. |
| **Remote Linux over SSH** | `ssh -L 7680:127.0.0.1:7680 <host> 'PATH="$HOME/.local/bin:$PATH" exec bmux web -s <session>'` | Traffic stays encrypted inside SSH; browser still sees `http://localhost:7680` as a secure PWA origin. |

#### HTTP & WebSocket Endpoints Served by `bmux web`
All PWA assets are embedded directly into the `bmux` binary (zero external runtime or npm build needed; `--dev-dir DIR` optionally serves assets live from disk while developing):

| Route | Content-Type | Purpose |
|---|---|---|
| `GET /` | `text/html; charset=utf-8` | App shell with `manifest.webmanifest`, `theme-color`, and ES module entry. |
| `GET /app.js`, `/renderer.js`, `/keymap.js`, `/theme.js`, `/chrome.js`, `/wire.js`, `/app.css` | `text/javascript` / `text/css` | Zero-npm frontend modules (`Block` host, `TerminalBlock`, `KeyRouter`, themes, binary `FrameDelta` decoder). |
| `GET /manifest.webmanifest` | `application/manifest+json` | PWA manifest (`display: "standalone"`, `display_override: ["window-controls-overlay"]`, icons). |
| `GET /sw.js` | `text/javascript` | Service worker precaching shell assets for offline launch & clean "Reconnect / Start `bmux web`" state. |
| `GET /icon-192.png`, `/icon-512.png`, `/icon.svg` | `image/png` / `image/svg+xml` | Crisp app icons for Windows taskbar, Start Menu, and desktop shortcuts. |
| `GET /api/sessions` | `application/json` | Lists live sessions by scanning `*.sock` under `$XDG_RUNTIME_DIR/bmux/` (fallback `/tmp/bmux-<uid>/`). |
| `GET /ws` (optional `?session=<name>&format=bin`) | RFC 6455 WebSocket Upgrade | Bidirectional IPC bridge to the target session's daemon Unix socket (`?format=bin` emits binary `opcode = 0x2` `FrameDelta` frames; default JSON text). |

#### Security & Origin Hardening (Mandatory for Localhost WebSockets)
Because a browser page on an unrelated website could attempt to open `ws://localhost:7680/ws` (Cross-Site WebSocket Hijacking), `bmux web` must enforce fail-closed loopback security:
1. **Loopback bind by default:** Bind strictly to `127.0.0.1` (refuse non-loopback `--host` unless an explicit `--allow-remote` + bearer token mode is added later).
2. **Strict `Origin` check on `/ws` (and `/api/*`):** Reject any WebSocket upgrade whose `Origin` header does not exactly match `http://localhost:<port>` or `http://127.0.0.1:<port>` (`403 Forbidden`). Never send `Access-Control-Allow-Origin: *`.
3. **Fixed default port (`7680`):** Because browser PWA identity, IndexedDB/`localStorage`, and service worker scope are bound to `http://localhost:<port>`, keep a stable default port (`--port 7680`, configurable via `BMUX_WEB_PORT` or `config.toml`).
4. **No secrets in URLs** unless explicitly opted into remote token auth.

### Connection Lifecycle, Framing & Backpressure Rules
1. **Auto-start:** Upgrading `/ws?session=<name>` automatically calls `ensure_daemon_running` (spawning detached `bmux __daemon`) if the target session daemon is not yet running.
2. **1:1 WebSocket ↔ IPC framing:**
   - **Browser → `bmux web`:** Each WebSocket `TEXT` frame contains one UTF-8 JSON `IpcRequest` (no trailing `\n` required); `bmux web` validates size (`<= MAX_IPC_FRAME_BYTES`) and writes `<payload>\n` to the paired daemon Unix socket.
   - **`bmux web` → Browser:** Each newline-delimited JSON `IpcResponse` read from the daemon Unix socket is framed as one unmasked RFC 6455 `TEXT` frame (`fin = true`, `opcode = 0x1`) to the browser.
   - **Control frames:** `bmux web` handles RFC 6455 `PING` (`0x9` → `PONG` `0xA`), `CLOSE` (`0x8`), and rejects masked-absent client frames per RFC 6455 §5.1.
3. **Max frame size:** `MAX_IPC_FRAME_BYTES = 4_194_304` (4 MiB). Close with `1009` (Message Too Big) if exceeded.
4. **Backpressure & `FrameCoalescer`:**
   - `bmux web` uses a single non-blocking `epoll` loop multiplexing the TCP listener, active HTTP/WebSocket client FDs, and their paired daemon Unix socket FDs with `256 KiB` (`262_144` bytes) per-direction write buffers (matching `run_bridge`).
   - `daemon.blood` runs a per-client `FrameCoalescer`:
     - Enforces **at most 1 in-flight `RenderFrame`** (`out_buf.len() == 0` required before emitting the next frame), so slow clients never accumulate stale frame backlogs.
     - Interactive / structural changes (`Attach`, `ResizeClient`, `SetPaneSizes`, `SetSplitRatio`, focus, split, close, zoom, scroll, status updates) are marked **urgent** and emitted with **0 ms delay**.
     - Continuous PTY bursts (`seq 1 50000`, build logs) are coalesced to **~60 Hz** (`FRAME_COALESCE_NS = 16_000_000` ns).
5. **Client connection state machine & version handshake:**
   - `Connecting` → `Attached` → `Disconnected { reason }` with exponential-backoff reconnect (`250ms` → `500ms` → `1s` → `2s`, capped at `5s`) plus an explicit **Reconnect** button and offline banner if `bmux web` is stopped (never a blank white screen).
   - Send `"Ping"` immediately on WebSocket `open` before `Attach`. Verify `Pong.version` is present and `>= 0.1.15` (required for `Pong.version`, `native_layout`, `layout_tree` with `node_id`, `SetPaneSizes`, `SetSplitRatio`, `cursor_shape`, and `WireRow.links`).
6. **Clean shutdown:** On `beforeunload` or explicit detach (`Ctrl+b d`), send `"Detach"` over WebSocket (daemon replies `"Ok"` and closes cleanly). Dropping the WebSocket FD also triggers clean daemon disconnect and multi-client size re-negotiation; sessions and PTYs always survive client detach.

### Critical Streaming Semantics (Attached vs. Detached)
Once a client sends `Attach`, the daemon switches that connection into **streaming attached mode**:
- **Do NOT wait for `"Ok"` after sending mutations while attached.**
  - `Attach`, `ResizeClient`, `SetPaneSizes`, `CreateWorkspace`, `RenameWorkspace`, `FocusWorkspace`, `FocusWorkspaceIndex`, `CycleWorkspace`, `CloseWorkspace`, `SplitPane`, `FocusPane`, `FocusDirection`, `FocusNextAttention`, `ResizePane`, `SetSplitRatio`, `ToggleZoomPane`, `ClosePane`, `ScrollPane`, `SearchPane`, `UpdatePaneMeta`, `RespawnPane`, `AckStatus`, and `SetStatus` do **not** emit `"Ok"` / `Focused` / `Zoomed` / `PaneCreated` / `WorkspaceCreated` when attached — instead they push an urgent `{"Frame":{"0":{...}}}` (or `{"Error":{"message":"..."}}` on failure).
  - `PaneInput`, `SendInput`, and `SetColorScheme` emit **no direct ack** on success when attached; PTY output/echo naturally produces subsequent `Frame` pushes.
  - `YankPane`, `YankSelection`, and **asynchronous child OSC 52 / Kitty OSC 5522 clipboard writes** emit `{"Yanked":{"pane_id":N,"text":"..."}}` directly on the attached stream.
  - `Detach` emits `"Ok"` and closes the daemon side after flushing.
  - `Ping`, `ListSession`, `ReadPane`, `GetStatus`, and `WaitStatus` always return their typed response even while attached.

---

## 2. Complete Wire Protocol Reference

### Blood `@derive(std.Json)` Encoding Rules (CRITICAL)
Blood's derived JSON codec uses **four exact patterns** — getting tuple variants wrong yields `{"Error":{"message":"malformed JSON request"}}`:

| Blood Type Kind | JSON Encoding | Example |
|---|---|---|
| **Unit enum variant** | Bare string `"Variant"` | `"Ping"`, `"Detach"`, `"Ok"`, `"Default"`, `"Blocked"`, `"Horizontal"` |
| **Struct enum variant** | `{"Variant":{"field":...}}` | `{"Attach":{"cols":80,"rows":24,"sidebar_visible":false,"sidebar_width":0,"native_layout":true}}` |
| **1-tuple enum variant** | **`{"Variant":{"0":payload}}`** | **`{"PaneInput":{"0":{"Key":{...}}}}`**, **`{"Frame":{"0":{...}}}`**, **`{"Session":{"0":{...}}}`**, **`{"Indexed":{"0":6}}`** |
| **`Option<T>`** | `null` (`.None`) or bare `T` (`.Some`) | `"pane_id":null` or `"pane_id":1`, `"progress":68` |

> **Watch out for `"0"`:** The tuple variants in the protocol are `IpcRequest.PaneInput(PaneInputEvent)`, `IpcResponse.Frame(RenderFrame)`, `IpcResponse.Session(SessionSnapshot)`, `IpcResponse.Event(DaemonEvent)`, and `WireColor.Indexed(u8)`. Always wrap/unwrap them through `{"0": ...}`.

### `IpcRequest` Variants (Client → Daemon)

| Variant | Exact JSON Wire Shape | Attached Reply | Notes |
|---|---|---|---|
| `Ping` | `"Ping"` | `Pong` | Health / liveness check & version handshake. |
| `Attach` | `{"Attach":{"cols":u16,"rows":u16,"sidebar_visible":bool,"sidebar_width":u16,"native_layout":bool,"row_diff":bool}}` | `Frame` (or `Error`) | Enters streaming mode; auto-creates workspace `"main"` + default shell if empty. Set **`native_layout: true`** for `bmux web` (default `false` for TUI) and **`row_diff: true`** to opt into `FrameDelta` pushes (both default `false`). When `native_layout: true`, initial auto-created pane uses exact `(cols, rows)` without TUI sidebar/header subtraction. |
| `ResizeClient` | `{"ResizeClient":{"cols":u16,"rows":u16,"sidebar_visible":bool,"sidebar_width":u16,"native_layout":bool,"row_diff":bool}}` | `Frame` | Updates client viewport (TUI sizing, or optional fallback stage dims for `FocusDirection` on native clients). `native_layout` and `row_diff` default to `false` (each is sticky once `true`). |
| `SetPaneSizes` | `{"SetPaneSizes":{"sizes":[{"pane_id":u64,"cols":u16,"rows":u16},...]}}` | `Frame` | **PWA primary resize API.** Sets exact 1:1 `(cols, rows)` (clamped `>= 1`, unknown `pane_id`s ignored) per pane for this client, triggers per-pane multi-client negotiation + PTY/VT resize, and pushes an urgent `Frame`. |
| `Detach` | `"Detach"` | `"Ok"` | Leaves streaming mode, re-negotiates remaining clients, closes connection after flush. |
| `SetColorScheme` | `{"SetColorScheme":{"light":bool}}` | *(none)* | Updates `vt.Terminal.set_color_scheme` and emits DEC 2031 (`CSI ? 997 ; 1/2 n`) to subscribed child panes. |
| `PaneInput` (`Key`) | `{"PaneInput":{"0":{"Key":{"pane_id":u64\|null,"code":u32,"mods":u8,"kind":u8,"key":u32,"us_key":u32}}}}` | *(none; PTY echo triggers `Frame`)* | `pane_id: null` targets active pane. `us_key: 0` means `.None`. Auto-scrolls pane to bottom on press/repeat if scrolled back. |
| `PaneInput` (`Paste`) | `{"PaneInput":{"0":{"Paste":{"pane_id":u64\|null,"text":str}}}}` | *(none)* | Encoded via `vt.Terminal.encode_paste` (handles `?2004h` bracketed paste). |
| `PaneInput` (`Focus`) | `{"PaneInput":{"0":{"Focus":{"pane_id":u64\|null,"gained":bool}}}}` | *(none)* | Encoded via `vt.Terminal.encode_focus` (handles `?1004h` focus reporting). |
| `PaneInput` (`Mouse`) | `{"PaneInput":{"0":{"Mouse":{"pane_id":u64,"focus":bool,"kind":u8,"button":u8,"col":u32,"row":u32,"mods":u8}}}}` | *(none, or `Frame` if focus/scroll changed)* | `col`/`row` are **0-based pane-inner-local** cell coords. If `focus: true`, focuses `pane_id` first. Falls back to primary scrollback (`±3` rows) on wheel if child doesn't consume it. |
| `SendInput` | `{"SendInput":{"pane_id":u64\|null,"data":str,"enter":bool}}` | *(none)* | Raw UTF-8 bytes + optional `\r` directly to PTY (e.g. double-prefix literal `0x02`, or `0x17` escape hatch for `Ctrl+W`). |
| `SplitPane` | `{"SplitPane":{"target_pane":u64\|null,"axis":"h"\|"v","command":str,"cwd":str,"cols":u16,"rows":u16}}` | `Frame` (or `Error`) | `"h"`/`"horizontal"`/`"right"` = side-by-side; `"v"`/`"vertical"`/`"down"` = stacked. Empty `command` uses default shell; empty `cwd` inherits target pane's tracked OSC 7 CWD. `cols`/`rows` `0` auto-sized. Auto-unzooms workspace. |
| `ClosePane` | `{"ClosePane":{"pane_id":u64}}` | `Frame` (or `Error`) | Kills pane PTY, promotes sibling in layout tree, auto-unzooms if needed. |
| `RespawnPane` | `{"RespawnPane":{"pane_id":u64\|null,"command":str,"cwd":str}}` | `Frame` (or `Error`) | Restarts an exited pane in-place (optional new `command`/`cwd`). |
| `UpdatePaneMeta` | `{"UpdatePaneMeta":{"pane_id":u64\|null,"name":str\|null,"set_tags":[],"remove_tags":[]}}` | `Frame` (or `Error`) | Renames a pane or updates its key-value tags. |
| `AckStatus` | `{"AckStatus":{"pane_id":u64\|null}}` | `Frame` (or `Error`) | Acknowledges `Done`/`Error` attention on a pane. |
| `FocusPane` | `{"FocusPane":{"pane_id":u64}}` | `Frame` (or `Error`) | Focuses pane (switches workspace if needed), acknowledges `Done`/`Error`, auto-unzooms if switching to a different pane in a zoomed workspace. |
| `FocusDirection` | `{"FocusDirection":{"dir":"left"\|"right"\|"up"\|"down"}}` | `Frame` | Geometric focus navigation (`"h"`/`"j"`/`"k"`/`"l"` aliases accepted). Auto-unzooms. |
| `FocusNextAttention` | `"FocusNextAttention"` | `Frame` | Jumps to highest-priority attention pane (`Blocked` > unacked `Error` > unacked `Done`), rotating across ties. |
| `ResizePane` | `{"ResizePane":{"pane_id":u64,"axis":"h"\|"v","delta_permille":i32}}` | `Frame` (or `Error`) | Adjusts nearest enclosing split ratio along `axis` (clamped `100..=900` permille; positive grows `pane_id`). Auto-unzooms. Use for keyboard steps (`Ctrl+b H/J/K/L`). |
| `SetSplitRatio` | `{"SetSplitRatio":{"node_id":u64,"ratio_permille":u16}}` | `Frame` (or `Error`) | **PWA divider drag API.** Sets an absolute ratio (clamped `100..=900` permille) directly on split `node_id` from `RenderFrame.layout_tree` in the active workspace (reaches outer splits in nested same-axis layouts like `[1 \| 3] \|\| [2 \| 4]` with zero rounding drift). Auto-unzooms if zoomed; returns `Error` on leaf/invalid `node_id`. |
| `ToggleZoomPane` | `{"ToggleZoomPane":{"pane_id":u64\|null}}` | `Frame` (or `Error`) | Toggles per-workspace zoom on `pane_id` (or active pane). No-op if workspace has only 1 pane. |
| `CreateWorkspace` | `{"CreateWorkspace":{"name":str,"command":str,"cwd":str,"cols":u16,"rows":u16}}` | `Frame` (or `Error`) | Empty `name` auto-names `"ws-<id>"`; empty `cwd` inherits active pane CWD. |
| `RenameWorkspace` | `{"RenameWorkspace":{"ws_id":u64,"name":str}}` | `Frame` (or `Error`) | Non-empty `name` required. |
| `FocusWorkspace` | `{"FocusWorkspace":{"ws_id":u64}}` | `Frame` (or `Error`) | Switches active workspace, preserves per-workspace zoom. |
| `FocusWorkspaceIndex` | `{"FocusWorkspaceIndex":{"index":u64}}` | `Frame` | 0-based workspace index (`Alt+1` → `0`). |
| `CycleWorkspace` | `{"CycleWorkspace":{"delta":i32}}` | `Frame` | `delta >= 0` next workspace (wrapping); `delta < 0` previous workspace. |
| `CloseWorkspace` | `{"CloseWorkspace":{"ws_id":u64}}` | `Frame` (or `Error`) | Kills all panes in workspace. |
| `ScrollPane` | `{"ScrollPane":{"pane_id":u64\|null,"mode":"delta"\|"top"\|"bottom"\|"page_up"\|"page_down","delta":i64}}` | `Frame` | Positive `delta` scrolls up into history; negative scrolls down toward live bottom. |
| `SearchPane` | `{"SearchPane":{"pane_id":u64\|null,"query":str}}` | `Frame` | Case-insensitive scrollback search; jumps viewport to nearest match above viewport top (wrapping to latest). |
| `YankPane` | `{"YankPane":{"pane_id":u64\|null}}` | `Yanked` | Extracts visible viewport text (trailing blank lines trimmed). |
| `YankSelection` | `{"YankSelection":{"pane_id":u64,"anchor_col":u32,"anchor_row":u32,"focus_col":u32,"focus_row":u32,"kind":u8,"anchor_scroll_offset":u64\|null}}` | `Yanked` (omitted if empty while attached) | Extracts text via `vt.selection_extract_text` (primary, scrollback, or alternate screen). `kind`: `0`=Char, `1`=Word, `2`=Line. Coordinates are 0-based pane-inner-local. |
| `ListSession` | `"ListSession"` | `Session` | Full `SessionSnapshot` without pane cell grids. |
| `GetStatus` | `{"GetStatus":{"pane_id":u64\|null}}` | `StatusList` | Detailed hierarchical OSC 7501 records for one or all panes. |
| `SetStatus` | `{"SetStatus":{"pane_id":u64\|null,"id":str,"state":str,"kind":str,"progress":u8\|null,"app":str,"title":str,"msg":str}}` | `Frame` (or `Error`) | `state`: `"idle"`, `"working"`, `"blocked"`, `"done"`, `"error"`, `"clear"`. |
| `ReadPane` | `{"ReadPane":{"pane_id":u64\|null,"lines":u64,"scrollback":bool}}` | `PaneText` | Plaintext lines from pane (`lines: 0` returns all). |
| `WaitStatus` | `{"WaitStatus":{"pane_id":u64\|null,"states":[str,...],"timeout_ms":u64}}` | `WaitResult` | Blocks until pane enters one of `states` (default `["blocked","done","error"]`) or `timeout_ms` elapses (`0` = no timeout). |
| `KillServer` | `"KillServer"` | `"Ok"` | Terminates daemon and all panes. |

### `IpcResponse` Variants (Daemon → Client)

| Variant | Exact JSON Wire Shape | When Emitted |
|---|---|---|
| `Ok` | `"Ok"` | `Detach`, `KillServer`, and detached mutation acks. |
| `Error` | `{"Error":{"message":str}}` | Malformed JSON or failed request. |
| `Pong` | `{"Pong":{"pid":u32,"session":str,"version":str}}` | Reply to `"Ping"` (`bmux web` requires `version >= 0.1.15`; empty on `< 0.1.13` daemons). |
| `Frame` | `{"Frame":{"0":RenderFrame}}` | Streaming frame push to attached clients. |
| `FrameDelta` | `{"FrameDelta":{"0":FrameDelta}}` | Row-dirty delta push when `row_diff: true` and no structural field changed. |
| `Yanked` | `{"Yanked":{"pane_id":u64,"text":str}}` | Reply to `YankPane`/`YankSelection`, **or unsolicited broadcast** when any child pane writes to clipboard via OSC 52 or Kitty OSC 5522! |
| `Session` | `{"Session":{"0":SessionSnapshot}}` | Reply to `"ListSession"`. |
| `Event` | `{"Event":{"0":DaemonEvent}}` | Streaming event push for `SubscribeEvents`. |
| `WorkspaceCreated` | `{"WorkspaceCreated":{"ws_id":u64,"pane_id":u64}}` | Detached `CreateWorkspace`. |
| `PaneCreated` | `{"PaneCreated":{"pane_id":u64,"ws_id":u64}}` | Detached `SplitPane`. |
| `Focused` | `{"Focused":{"ws_id":u64\|null,"pane_id":u64\|null}}` | Detached focus requests. |
| `Zoomed` | `{"Zoomed":{"ws_id":u64,"pane_id":u64,"zoomed":bool}}` | Detached `ToggleZoomPane`. |
| `PaneText` | `{"PaneText":{"pane_id":u64,"rows":u64,"cols":u64,"scrollback_len":u64,"cursor_row":u64,"cursor_col":u64,"lines":[str,...]}}` | Reply to `ReadPane`. |
| `StatusList` | `{"StatusList":{"panes":[PaneStatusDetail,...],"outer_osc7501":str}}` | Reply to `GetStatus`. |
| `WaitResult` | `{"WaitResult":{"pane_id":u64,"matched":bool,"timed_out":bool,"summary":PaneStatusSummary}}` | Reply to `WaitStatus`. |

### Core Data Structures

```text
RenderFrame {
    seq: u64,                     // Monotonically increasing frame counter
    cols: u16,                    // Echo of client's requested total cols
    rows: u16,                    // Echo of client's requested total rows
    sidebar_visible: bool,        // Effective sidebar visibility (TUI)
    sidebar_width: u16,           // Effective sidebar width in cells (TUI; 0 when hidden)
    session: SessionSnapshot,     // Full metadata for all workspaces & panes
    layout_tree: Option<WireLayoutNode>, // Real active workspace split topology (preserved even when zoomed!)
    dividers: Vec<Divider>,       // TUI cell-space split dividers (empty when zoomed)
    panes: Vec<WirePaneFrame>,    // Visible panes in active workspace (only zoomed pane when zoomed)
}

WireLayoutNode =
    | {"Leaf":{"pane_id":u64}}
    | {"Split":{"node_id":u64,"axis":SplitAxis,"ratio_permille":u16,"first":WireLayoutNode,"second":WireLayoutNode}}

PaneSizeSpec {
    pane_id: u64,
    cols: u16,                    // Exact inner terminal columns (>= 1)
    rows: u16,                    // Exact inner terminal rows (>= 1)
}

SessionSnapshot {
    session_name: str,
    pid: u32,
    active_ws: Option<u64>,
    active_pane: Option<u64>,
    attention_pane: Option<u64>,  // Highest-priority pane needing attention, or null
    outer_osc7501: str,           // Aggregated "\x1b]7501;...\x1b\\" string
    workspaces: Vec<WorkspaceView>,
    panes: Vec<PaneView>,         // All panes across all workspaces
}

WorkspaceView {
    id: u64,
    name: str,
    active_pane: Option<u64>,
    zoomed_pane: Option<u64>,     // Non-null when workspace is zoomed on this pane_id
    pane_ids: Vec<u64>,           // Left-to-right / top-to-bottom leaf order
}

PaneView {
    id: u64,
    workspace_id: u64,
    title: str,                   // OSC 0/2 title or initial command
    cwd: str,                     // Decoded OSC 7 / OSC 9;9 / OSC 1337 CurrentDir
    command: str,
    alive: bool,
    exit_code: Option<u32>,
    rows: u64,                    // Live vt.Terminal rows
    cols: u64,                    // Live vt.Terminal cols
    status: PaneStatusSummary,
    name: str,                    // Explicit pane name (--pane-name / rename; "" if unset)
    parent_pane_id: Option<u64>,  // Lineage parent pane ID (for child indentation in sidebar)
    tags?: Vec<KeyValue>,         // Optional pane tags (omitted when empty)
    created_at_ms: u64,
    last_output_ms: u64,
    idle_ms: u64,
    status_age_ms: u64,
}

PaneStatusSummary {
    pane_id: u64,
    state: AgentState,            // "Idle" | "Working" | "Blocked" | "Done" | "Error"
    kind: str,                    // When Blocked: "permission" | "question" | "auth" | "" | custom
    progress: Option<u8>,         // 0..=100 (only on Working / Blocked)
    app: str,                     // e.g. "claude", "codex", "cargo"
    title: str,                   // Already base64-decoded UTF-8
    msg: str,                     // Already base64-decoded UTF-8
    needs_attention: bool,        // true for Blocked, unacked Error, unacked Done
    record_count: u64,            // Number of hierarchical OSC 7501 records on this pane
    seq: u64,                     // Monotonic status sequence number
}

StatusRecord {                    // Returned in GetStatus -> StatusList
    id: str,                      // "" or hierarchical "build/test"
    state: AgentState,
    kind: str,
    progress: Option<u8>,
    app: str,
    title: str,
    msg: str,
    seq: u64,
    acknowledged: bool,
}

Rect        { x: u16, y: u16, w: u16, h: u16 }   // Whole-cell coords
SplitAxis   = "Horizontal" | "Vertical"          // Horizontal = left|right (vertical line!); Vertical = top/bottom (horizontal line!)
Divider     { axis: SplitAxis, x: u16, y: u16, len: u16 }

WirePaneFrame {
    pane_id: u64,
    rect: Rect,                   // TUI fallback box only — IGNORE when `native_layout: true` (use `layout_tree` + `rows.len()` / `PaneView.{cols,rows}`)
    cursor_visible: bool,
    cursor_row: u64,              // 0-based inside inner terminal viewport
    cursor_col: u64,              // 0-based inside inner terminal viewport
    cursor_shape: u8,             // DECSCUSR 0=Default, 1=BlockBlink, 2=Block, 3=UnderlineBlink, 4=Underline, 5=BarBlink, 6=Bar
    scrollback_len: u64,
    scroll_offset: u64,           // 0 = live bottom; >0 = lines scrolled into history
    mouse_tracking: u8,           // 0=None, 1=X10, 2=Normal, 3=Button, 4=Any
    alt_screen: bool,             // true when child is on DECSET 1049/47 alternate screen
    kitty_event_types: bool,      // true when child requested Kitty release/repeat events
    rows: Vec<WireRow>,           // Length == inner terminal height
}

FrameDelta {
    seq: u64,
    panes: Vec<WirePaneDelta>,    // Only panes with changed rows or changed cursor/scroll/mode metadata
}

WirePaneDelta {
    pane_id: u64,
    cursor_visible: bool,
    cursor_row: u64,
    cursor_col: u64,
    cursor_shape: u8,
    scrollback_len: u64,
    scroll_offset: u64,
    mouse_tracking: u8,
    alt_screen: bool,
    kitty_event_types: bool,
    row_idx: Vec<u64>,            // Ascending indices into cached `WirePaneFrame.rows`
    rows: Vec<WireRow>,           // Replacement rows aligned 1:1 with `row_idx`
}

WireRow      { bg_spans: Vec<WireBgSpan>, runs: Vec<WireRun>, links?: Vec<WireLinkSpan> }
             // `links` is omitted from JSON when empty (`@std.Json(omit_empty)`), present when OSC 8 links exist!
WireBgSpan   { start_col: u64, end_col: u64, color: WireColor }  // Half-open [start_col, end_col)
WireRun      { start_col: u64, text: str, fg: WireColor, bg: WireColor, attrs: u16 }
WireLinkSpan { start_col: u64, end_col: u64, uri: str }          // Half-open [start_col, end_col) OSC 8 hyperlink
WireColor    = "Default" | {"Indexed":{"0":u8}} | {"Rgb":{"r":u8,"g":u8,"b":u8}}
```

> **Rendering order per `WireRow`:**
> 1. Clear the row to the pane default background (`term_bg`).
> 2. Draw every `WireBgSpan` quad across columns `[start_col, end_col)` with `color` (note: this includes styled blank cells!).
> 3. Draw every `WireRun` starting at `start_col`: if `run.bg != Default`, fill its cell span background, then draw shaped `run.text` in `run.fg` with `run.attrs` (swapping `fg`/`bg` when `ATTR_REVERSE` is set, dimming alpha when `ATTR_DIM`, skipping glyph draw when `ATTR_HIDDEN`, drawing underline/undercurl/strikethrough/overline decorations as flagged).
> 4. Wide/CJK glyphs advance 2 cell columns; clip all drawing strictly to the pane's inner viewport rect.

### Exact Numeric Constants & Bitmasks (Verified from `ui.tokens` & `pkg/terminal`)

#### SGR Text Attributes (`WireRun.attrs: u16`)
| Constant | Bit | Hex | Meaning |
|---|---|---|---|
| `ATTR_BOLD` | `1` | `0x0001` | Bold weight |
| `ATTR_DIM` | `2` | `0x0002` | Faint / dimmed |
| `ATTR_ITALIC` | `4` | `0x0004` | Italic |
| `ATTR_UNDERLINE` | `8` | `0x0008` | Straight/double/dotted/dashed underline |
| `ATTR_BLINK` | `16` | `0x0010` | Blink |
| `ATTR_REVERSE` | `32` | `0x0020` | Swap foreground & background |
| `ATTR_HIDDEN` | `64` | `0x0040` | Concealed / invisible text |
| `ATTR_STRIKE` | `128` | `0x0080` | Strikethrough |
| `ATTR_UNDERCURL` | `256` | `0x0100` | Curly underline (diagnostics) |
| `ATTR_OVERLINE` | `512` | `0x0200` | Overline |

#### Modifier Bitmask (`mods: u8` in `Key` & `Mouse`)
| Constant | Value | Constant | Value |
|---|---|---|---|
| `MOD_SHIFT` | `1` | `MOD_HYPER` | `16` |
| `MOD_ALT` | `2` | `MOD_META` | `32` |
| `MOD_CTRL` | `4` | `MOD_CAPS_LOCK` | `64` |
| `MOD_SUPER` | `8` | `MOD_NUM_LOCK` | `128` |

#### Key Event Action (`PaneInputEvent.Key.kind: u8`)
| Constant | Value | Notes |
|---|---|---|
| `KEY_PRESS` | `1` | Initial key down (`!e.repeat`). |
| `KEY_REPEAT` | `2` | Auto-repeat while held (`e.repeat`). |
| `KEY_RELEASE` | `3` | Only send to daemon when active pane's `kitty_event_types == true`. |

#### Functional Key Codes (`PaneInputEvent.Key.code: u32`)
Printable keys use their Unicode scalar value (`0x20..=0x10FFFF`, excluding `0xE000..=0xF8FF`). Functional keys use Kitty/UI private-use codes:

| Constant | Code | Constant | Code |
|---|---|---|---|
| `KEY_TAB` | `9` | `KEY_DOWN` | `57353` |
| `KEY_ENTER` | `13` | `KEY_PAGE_UP` | `57354` |
| `KEY_ESCAPE` | `27` | `KEY_PAGE_DOWN` | `57355` |
| `KEY_BACKSPACE` | `127` | `KEY_HOME` | `57356` |
| `KEY_INSERT` | `57348` | `KEY_END` | `57357` |
| `KEY_DELETE` | `57349` | `KEY_MENU` | `57363` |
| `KEY_LEFT` | `57350` | `KEY_F1`..`KEY_F35` | `57364` + `(n - 1)` |
| `KEY_RIGHT` | `57351` | `KEY_KP_BEGIN` | `57427` |
| `KEY_UP` | `57352` | *(ignore standalone mod/lock)* | `57441..=57454`, `57358..=57360` |

> **Browser `KeyboardEvent` → `PaneInputEvent.Key` Mapping:**
> - `code`: Unicode code point of `e.key` for printable single-scalar keys (e.g. `'T'` = `84`, `'%'` = `37`), or mapped functional `KEY_*` (`Enter` → `13`, `Backspace` → `127`, `ArrowLeft` → `57350`, etc.).
> - `key`: unshifted physical key scalar in the current layout (or `us_key` fallback when unavailable; `0` for functional keys). When `MOD_SHIFT` is set and `code != key`, the daemon sets `shifted_key = Some(code)` for Kitty protocol encoding.
> - `us_key`: unshifted US-QWERTY base-layout scalar derived from `e.code` (`KeyA`..`KeyZ` → `97..122`, `Digit0`..`Digit9` → `48..57`, `Minus` → `45`, `Equal` → `61`, `BracketLeft` → `91`, etc., or `0` when unused).
> - **Standalone modifier keys** (`Shift`, `Control`, `Alt`, `Meta`, `CapsLock`, `NumLock`, `ScrollLock`, `AltGraph`): ignore before `KeyRouter` so they never cancel `Ctrl+b` prefix mode.
> - **AltGr on international keyboards:** When `e.getModifierState('AltGraph')` is true and `e.key` is a single printable character (e.g. `@`, `{`, `}`, `|`, `\`), strip `MOD_CTRL | MOD_ALT` so it reaches the shell as a normal printable `Key`.
> - **IME composition:** Mount a hidden `<textarea>` positioned at the active pane's cursor coordinates. While `e.isComposing` (between `compositionstart` and `compositionend`), suppress `keydown` forwarding and render preedit text locally; on `compositionend`, forward the committed UTF-8 string via `PaneInputEvent.Paste` (or per-scalar `Key` presses for single characters when bracketed paste is unnecessary).

#### KeyRouter Shortcut Reference & Browser/PWA Input Rules

The PWA runs `KeyRouter` locally (default prefix `Ctrl+b`, configurable `Ctrl+<a..z>`) before forwarding unconsumed keys via `PaneInputEvent.Key`:

| Mode | Shortcut | Action / IPC Request |
|---|---|---|
| **PWA / Browser** | `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy active selection (`YankSelection`) / Paste from clipboard (`PaneInputEvent.Paste`) — leaves `Ctrl+C` free for terminal `SIGINT`. |
| **PWA / Browser** | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Font size zoom in / out / reset (recompute `cell_w, cell_h` → `SetPaneSizes`; prevent browser page zoom). |
| **PWA / Browser** | `F11` / `Ctrl+Shift+F` | Toggle fullscreen + Chromium **Keyboard Lock** (`navigator.keyboard.lock(['KeyW','KeyN','KeyT','Tab'])`) so `Ctrl+W`/`Ctrl+N`/`Ctrl+T`/`Ctrl+Tab` pass straight into Vim/bash. |
| **Direct `Alt`** | `Alt+1..9` | `FocusWorkspaceIndex { index: 0..8 }` |
| **Direct `Alt`** | `Alt+h` / `j` / `k` / `l` | `FocusDirection { dir: "left" \| "down" \| "up" \| "right" }` |
| **Direct `Alt`** | `Alt+n` / `Alt+b` | `FocusNextAttention` / Toggle sidebar visibility |
| **Prefix (`Ctrl+b`)** | `Ctrl+b` (double) | `SendInput { data: "\x02", enter: false }` (literal prefix byte) |
| **Prefix (`Ctrl+b`)** | `%` or `\|` / `"` or `-` | `SplitPane { axis: "h" }` / `SplitPane { axis: "v" }` |
| **Prefix (`Ctrl+b`)** | `x` / `z` / `d` / `b` / `a` / `A` | `ClosePane` / `ToggleZoomPane` / `Detach` / Toggle sidebar / `FocusNextAttention` / Attention Triage Overlay |
| **Prefix (`Ctrl+b`)** | `c` / `n` / `p` / `1..9` / `,` | `CreateWorkspace` / `CycleWorkspace(+1)` / `CycleWorkspace(-1)` / `FocusWorkspaceIndex` / Inline rename (`RenameWorkspace`) |
| **Prefix (`Ctrl+b`)** | Arrows / `H` `J` `K` `L` | `FocusDirection` / `ResizePane { delta_permille: ±50 }` |
| **Prefix (`Ctrl+b`)** | `[` / `T` / `r` | Enter copy mode / Cycle theme preset / Reload config & theme |
| **Copy Mode** | `h`/`j`/`k`/`l`, Arrows, `w`/`e`/`b`/`W`/`E`/`B`, `0`/`^`/`$`, `H`/`M`/`L` | Move local `CopyCursor` (auto-scroll on top/bottom edge via `ScrollPane`). *(MVP can defer copy-mode Vim motions to Phase 2 and keep mouse selection + wheel scroll in Phase 1.)* |
| **Copy Mode** | `v`/`Space`, `V`, `y`/`Enter`, `/`, `PgUp`/`PgDn`/`g`/`G`, `q`/`Esc` | Char/line visual select, `YankSelection`/`YankPane`, `SearchPane`, `ScrollPane`, exit copy mode. |

> **Browser-Reserved Shortcut Reality (Important in Windowed PWA Mode):**
> - Call `e.preventDefault()` on terminal keys (`Tab`, `Backspace`, `Space`, `F1..F12`, `Alt+*`, `Ctrl+b/r/s/f/p/l/a/e/k/u/d/c/z/...`) so browser chrome never steals them.
> - **Windowed PWA limitation:** In Edge and Chrome, **`Ctrl+W`** (close window), **`Ctrl+N`**, **`Ctrl+T`**, and **`Ctrl+Tab`** are intercepted by the browser in normal windowed mode before JS sees them.
> - **Built-in mitigations:**
>   1. **Fullscreen + Keyboard Lock (`F11` / `Ctrl+Shift+F`):** In fullscreen mode, Chromium/Edge allows `navigator.keyboard.lock(['KeyW', 'KeyN', 'KeyT', 'Tab'])`, passing all four straight to the terminal.
>   2. **Windowed escape hatch:** Support optional `Ctrl+Shift+W` (or `Ctrl+b w`) → `SendInput { data: "\x17", enter: false }` so Vim window commands and bash backward-kill-word stay reachable even outside fullscreen.

#### Mouse Constants (`PaneInputEvent.Mouse` & `WirePaneFrame.mouse_tracking`)
- **`kind: u8`:** `0` = `MOUSE_PRESS`, `1` = `MOUSE_RELEASE`, `2` = `MOUSE_DRAG`, `3` = `MOUSE_MOVE`, `4` = `MOUSE_SCROLL_UP`, `5` = `MOUSE_SCROLL_DOWN`, `6` = `MOUSE_SCROLL_LEFT`, `7` = `MOUSE_SCROLL_RIGHT`.
- **`button: u8`:** `0` = Left, `1` = Middle, `2` = Right, `3` = None (motion without button), `4+` = Extra buttons (`button - 4`).
- **`mouse_tracking: u8`:** `0` = Off, `1` = X10 (press only), `2` = Normal (press + release), `3` = Button (press + release + drag), `4` = Any (all motion).
- **Precedence rule (matches `mouse.blood`):**
  1. Titlebar, sidebar clicks, divider drags, and pane header clicks are always handled by the PWA shell.
  2. Holding `Shift` or `Alt` (or being in copy mode) bypasses child mouse tracking so wheel scrolls `bmux` scrollback and left-drag selects text even inside Claude Code / `vim` / `htop`.
  3. Otherwise, if `pane.mouse_tracking > 0` (or `pane.alt_screen` for wheel), forward `PaneInputEvent.Mouse` with **0-based pane-inner-local** `(col, row)`.

### Layout & Coordinate Rules (Split-Tree Ownership in Daemon, Pixel Layout in PWA)

`bmux` cleanly separates **topology ownership** (daemon) from **pixel geometry ownership** (PWA):

1. **Daemon owns the split tree (`layout_tree`):**
   - Every `RenderFrame` carries `layout_tree: Option<WireLayoutNode>` with the active workspace's real binary split tree (`Leaf { pane_id }` and `Split { node_id, axis, ratio_permille, first, second }`, where `node_id` is the split's stable `LayoutTree` node index and `ratio_permille` is clamped `100..=900`).
   - When the active workspace has `zoomed_pane != null`, `layout_tree` **still carries the full underlying split tree** (so the PWA never loses topology), while `zoomed_pane` tells the PWA to render only that pane across the full stage rect (and `RenderFrame.panes` contains only the zoomed pane).
2. **PWA owns pixel layout (`native_layout: true` + `SetPaneSizes` + `SetSplitRatio`):**
   - Connect with `{"Attach":{"cols":stage_cols,"rows":stage_rows,"sidebar_visible":false,"sidebar_width":0,"native_layout":true}}`.
   - **Ignore `pane.rect` in native mode:** When `native_layout: true`, `WirePaneFrame.rect` is strictly a TUI cell-space fallback and must be ignored by the PWA. Derive every pane's pixel bounds from `RenderFrame.layout_tree` (or the full pixel stage rect when `zoomed_pane != null`), and read live terminal cell dimensions from `pane.rows.len()` and `PaneView.{cols, rows}`.
   - Compute the pixel stage rect (`viewport` minus titlebar overlay, sidebar, and status bar).
   - Walk `layout_tree` recursively in pixels (or assign the full pixel stage rect to `zoomed_pane`):
     - For `Split { node_id, axis: "Horizontal", ratio_permille, first, second }`: divide available width minus a crisp `1–2 px` vertical divider gap using `ratio_permille / 1000.0` (zero wasted cell columns!), associating that divider handle with `node_id`.
     - For `Split { node_id, axis: "Vertical", ratio_permille, first, second }`: divide available height minus a crisp `1–2 px` horizontal divider gap using `ratio_permille / 1000.0` (zero wasted cell rows!), associating that divider handle with `node_id`.
   - Inside each pane's pixel box, reserve **any desired pixel header height** (e.g., `24–28 px`, or **`0 px` for headerless panes**) — the remaining `content_rect` is the terminal viewport.
   - For each visible `TerminalBlock`, compute exact cell dims from DPR-snapped monospace metrics:
     ```text
     cols = max(1, floor(content_rect.w / cell_w))
     rows = max(1, floor(content_rect.h / cell_h))
     ```
   - Send `SetPaneSizes` **only when any visible pane's `(cols, rows)` changed** (`ResizeObserver`, `devicePixelRatio` change, font zoom, sidebar toggle, split/close/zoom, or divider drag crossing a cell boundary).
   - **Smooth pixel divider dragging (`SetSplitRatio`):** Record the dragged divider's `node_id` and its enclosing split span in pixels. On `pointermove` (using `setPointerCapture`), compute the **absolute** ratio `ratio_permille = clamp(round(pointer_offset_px * 1000 / split_span_px), 100, 900)` and send `SetSplitRatio { node_id, ratio_permille }` (eliminating rounding drift and reaching outer dividers in nested same-axis splits like `[1 | 3] || [2 | 4]`). Cancel any active drag if `active_ws` or pane membership changes so a stale `node_id` is never reused. Only emit `SetPaneSizes` when a pane's integer `(cols, rows)` actually changes. Keep `ResizePane` for keyboard shortcuts (`Ctrl+b H/J/K/L`).
3. **Multi-Client Per-Pane Negotiation (Verified in `layout.blood` & `daemon.blood`):**
   - **PWA-only (`native_layout: true`):** Every pane's PTY and `vt.Terminal` are resized to the **exact 1:1 `(cols, rows)`** sent in `SetPaneSizes` — zero daemon-subtracted header rows, zero 1-cell divider gaps. Newly spawned panes (before the PWA's first `SetPaneSizes`) keep their initial spawned size and are never shrunk to `0`.
   - **TUI + PWA simultaneously:** For each pane, the daemon computes `min(tui_inner, gui_pane_size)` per dimension (`negotiate_pane_dims`) so neither client clips. Detaching or disconnecting either client immediately restores the other client's exact dimensions. Always render using `pane.rows.len()` and `PaneView.{cols, rows}` from each incoming `RenderFrame`.
   - **TUI-only (`native_layout: false`):** 100% unchanged legacy whole-cell layout (`compute_workspace_area_with` + `pane_inner_rect`).

### Real Captured Wire Examples (Live `./bmux bridge` Output)

#### 1. Handshake (`Ping` → `Pong`)
```json
// Client -> bmux web (/ws)
"Ping"
// bmux web (/ws) -> Client
{"Pong":{"pid":195775,"session":"split-test","version":"0.1.23"}}
```

#### 2. Native Attach (`native_layout: true`) & Exact `SetPaneSizes`
```json
// Client -> bmux web (/ws) (initial exact 80x29 pane, zero lost header row)
{"Attach":{"cols":80,"rows":29,"sidebar_visible":false,"sidebar_width":0,"native_layout":true}}

// bmux web (/ws) -> Client (RenderFrame includes layout_tree; rows array has exact 29 rows)
{"Frame":{"0":{"seq":1,"cols":80,"rows":29,"sidebar_visible":false,"sidebar_width":0,"session":{"session_name":"gui","pid":82301,"active_ws":1,"active_pane":1,"attention_pane":null,"outer_osc7501":"\u001b]7501;state=clear\u001b\\","workspaces":[{"id":1,"name":"main","active_pane":1,"zoomed_pane":null,"pane_ids":[1]}],"panes":[{"id":1,"workspace_id":1,"title":"","cwd":"","command":"","alive":true,"exit_code":null,"rows":29,"cols":80,"status":{"pane_id":1,"state":"Idle","kind":"","progress":null,"app":"","title":"","msg":"","needs_attention":false,"record_count":0}}]},"layout_tree":{"Leaf":{"pane_id":1}},"dividers":[],"panes":[{"pane_id":1,"rect":{"x":0,"y":0,"w":80,"h":28},"cursor_visible":true,"cursor_row":0,"cursor_col":0,"cursor_shape":2,"scrollback_len":0,"scroll_offset":0,"mouse_tracking":0,"alt_screen":false,"kitty_event_types":false,"rows":[{"bg_spans":[],"runs":[]}]}]}}}

// Client -> bmux web (/ws) (exact per-pane resize after pixel layout)
{"SetPaneSizes":{"sizes":[{"pane_id":1,"cols":92,"rows":31}]}}
```

#### 3. Split, Direct `SetSplitRatio` Resize & Independent `SetPaneSizes` (`layout_tree` Updates)
```json
// SplitPane (horizontal) -> daemon pushes Frame with Split layout_tree carrying node_id:
{"SplitPane":{"target_pane":null,"axis":"h","command":"","cwd":"","cols":0,"rows":0}}
// layout_tree in returned Frame:
{"Split":{"node_id":0,"axis":"Horizontal","ratio_permille":500,"first":{"Leaf":{"pane_id":1}},"second":{"Leaf":{"pane_id":2}}}}

// Client lays out both panes in pixels and sends independent exact cell sizes:
{"SetPaneSizes":{"sizes":[{"pane_id":1,"cols":50,"rows":29},{"pane_id":2,"cols":62,"rows":29}]}}

// Nested same-axis splits [1 | 3] || [2 | 4]: outer divider has node_id=0, inner splits have node_id=1 and node_id=2.
// Direct divider drag via SetSplitRatio moves ONLY the outer split to 700 without touching inner splits:
{"SetSplitRatio":{"node_id":0,"ratio_permille":700}}
// layout_tree in returned Frame:
{"Split":{"node_id":0,"axis":"Horizontal","ratio_permille":700,"first":{"Split":{"node_id":1,"axis":"Horizontal","ratio_permille":500,"first":{"Leaf":{"pane_id":1}},"second":{"Leaf":{"pane_id":3}}}},"second":{"Split":{"node_id":2,"axis":"Horizontal","ratio_permille":500,"first":{"Leaf":{"pane_id":2}},"second":{"Leaf":{"pane_id":4}}}}}}

// Invalid or leaf node_id returns Error:
{"SetSplitRatio":{"node_id":999,"ratio_permille":500}}
// Response:
{"Error":{"message":"split node 999 not found"}}

// ToggleZoomPane -> zoomed_pane=1, panes=[pane 1], while layout_tree preserves full Split topology!
{"ToggleZoomPane":{"pane_id":null}}
{"SetPaneSizes":{"sizes":[{"pane_id":1,"cols":112,"rows":29}]}}
```

#### 4. Styled `WireRow` with Truecolor `Rgb` `WireBgSpan` + `WireRun` (`ATTR_BOLD = 1`), `Indexed` Color, and OSC 8 `links`
```json
// Truecolor bg_span + bold RGB fg/bg run (note: "links" omitted when empty):
{"bg_spans":[{"start_col":0,"end_col":2,"color":{"Rgb":{"r":30,"g":40,"b":60}}}],"runs":[{"start_col":0,"text":"HI","fg":{"Rgb":{"r":250,"g":180,"b":40}},"bg":{"Rgb":{"r":30,"g":40,"b":60}},"attrs":1}]}
// Indexed ANSI color run:
{"bg_spans":[],"runs":[{"start_col":0,"text":"bmux","fg":{"Indexed":{"0":6}},"bg":"Default","attrs":1}]}
// Row with OSC 8 hyperlink ("links" included only when non-empty):
{"bg_spans":[],"runs":[{"start_col":0,"text":"docs","fg":"Default","bg":"Default","attrs":0}],"links":[{"start_col":0,"end_col":4,"uri":"https://example.com"}]}
```

#### 5. Input Forwarding (`Key`, `Paste`, `Focus`, `Mouse`) — Note `{"0": ...}` Tuple Wrapper
```json
{"PaneInput":{"0":{"Key":{"pane_id":null,"code":97,"mods":0,"kind":1,"key":97,"us_key":0}}}}
{"PaneInput":{"0":{"Paste":{"pane_id":1,"text":"hello"}}}}
{"PaneInput":{"0":{"Focus":{"pane_id":1,"gained":true}}}}
{"PaneInput":{"0":{"Mouse":{"pane_id":1,"focus":true,"kind":0,"button":0,"col":2,"row":1,"mods":0}}}}
```

#### 6. Clean Detach, OSC 7501 Blocked Status & Clipboard `Yanked` / `Error`
```json
// Detach -> daemon replies "Ok" and closes stream cleanly (re-negotiating remaining clients)
"Detach"
// Response:
"Ok"

// Status snapshot entry with OSC 7501 blocked:permission + progress 68%:
{"pane_id":1,"state":"Blocked","kind":"permission","progress":68,"app":"claude","title":"Approve tool","msg":"Run tests?","needs_attention":true,"record_count":1}
// Aggregated outer_osc7501 string:
"\u001b]7501;state=blocked:kind=permission:progress=68:app=claude:msg=UnVuIHRlc3RzPw==\u001b\\"

// Clipboard write (from YankSelection / YankPane / child OSC 52 / Kitty OSC 5522):
{"Yanked":{"pane_id":1,"text":"copied text"}}

// Error response:
{"Error":{"message":"malformed JSON request"}}
```

---

## 3. Theme & Palette Reference

`bmux` ships **10 built-in presets** (`dark`, `light`, `ansi`, `tokyo-night`, `catppuccin-mocha`, `catppuccin-latte`, `gruvbox-dark`, `nord`, `dracula`, `crimson` / alias `blood`), plus `theme = "auto"` and custom TOML overrides in `~/.config/bmux/config.toml` / `~/.config/bmux/themes/<name>.toml`.

### Core Semantic Palette Tokens (Exact Hex from `theme.blood`)

| Token | `dark` (default) | `light` | `crimson` (`#C7313A`) |
|---|---|---|---|
| `is_light` | `false` | `true` | `false` |
| `sidebar_bg` | `#18202e` | `#edf1f7` | `#191417` |
| `sidebar_header_bg` | `#1d2636` | `#e4eaf3` | `#211a1e` |
| `sidebar_active_ws_bg` | `#223048` | `#dae5f7` | `#341f26` |
| `sidebar_active_pane_bg` | `#212c40` | `#dfe7f4` | `#2a1d22` |
| `sidebar_sep_bg` | `#141b26` | `#f6f8fb` | `#131013` |
| `border_fg` / `divider_fg` | `#2a364c` | `#c5d1e2` | `#453139` |
| `fg` | `#e7effa` | `#1a2434` | `#f5ecef` |
| `fg_dim` | `#8ea1bc` | `#4c5e78` | `#ae9aa2` |
| `accent` | `#7aa2f7` | `#2e64d6` | `#c7313a` |
| `pane_hdr_bg` | `#192232` | `#e8eef6` | `#1c1619` |
| `pane_hdr_active_bg` | `#223048` | `#dae5f7` | `#341f26` |
| `pane_hdr_fg` | `#e7effa` | `#1a2434` | `#f5ecef` |
| `pane_hdr_dim_fg` | `#8ea1bc` | `#4c5e78` | `#ae9aa2` |
| `pane_hdr_blocked_bg` | `#3d2e17` | `#faeccf` | `#3e2e16` |
| `pane_hdr_error_bg` | `#3e1b23` | `#fadde1` | `#4a1c24` |
| `pane_hdr_copy_bg` | `#124858` | `#0f7e83` | `#16525a` |
| `pane_hdr_copy_fg` | `#e6f9ff` | `#ffffff` | `#ecfafb` |
| `pane_hdr_copy_badge_fg` | `#facc15` | `#fef08a` | `#f2b441` |
| `state_blocked` | `#f0a830` | `#b86f00` | `#f2b441` |
| `state_error` | `#e85d6b` | `#c73244` | `#ff6b7a` |
| `state_working` | `#4bc2c5` | `#0f7e83` | `#58c7ce` |
| `state_done` | `#56c288` | `#1f8750` | `#63c991` |
| `state_idle` | `#5c6f8c` | `#7788a1` | `#7a666e` |
| `selection_fg` / `selection_bg` | `#f5f9ff` / `#3460a8` | `#ffffff` / `#2e64d6` | `#faf5f5` / `#78242d` |
| `copy_cursor_fg` / `copy_cursor_bg` | `#0e141f` / `#f0a830` | `#ffffff` / `#b86f00` | `#140f12` / `#f2b441` |
| `copy_badge_bg` / `copy_sel_badge_bg` | `#4bc2c5` / `#f0a830` | `#0f7e83` / `#b86f00` | `#167b80` / `#b86b14` |
| `status_bg` / `status_fg` / `status_hi_fg` | `#0d121b` / `#8ea1bc` / `#e7effa` | `#dde5f0` / `#4c5e78` / `#1a2434` | `#100d10` / `#ae9aa2` / `#f5ecef` |
| `status_session_bg` / `badge_ink_fg` | `#223048` / `#0e141f` | `#dae5f7` / `#ffffff` | `#26181d` / `#faf5f5` |
| `rename_badge_bg` / `flash_fg` | `#f0a830` / `#56c288` | `#b86f00` / `#1f8750` | `#a34a28` / `#63c991` |

### Terminal Default & ANSI-16 / xterm-256 Palette (For `TerminalBlock`)
Unlike `bmux attach` (which inherits terminal colors from an outer emulator), the PWA renders `"Default"` and `{"Indexed":{"0":0..255}}` directly:

| Terminal Token | `dark` (default) | `light` | `crimson` (`#C7313A`) |
|---|---|---|---|
| `term_bg` (`WireColor.Default` bg) | `#0f1520` | `#f8fafc` | `#120e10` |
| `term_fg` (`WireColor.Default` fg) | `#e7effa` | `#1a2434` | `#f5ecef` |
| `cursor_bg` / `cursor_fg` | `#7aa2f7` / `#0f1520` | `#2e64d6` / `#ffffff` | `#c7313a` / `#faf5f5` |
| `ansi[0]` Black / `ansi[8]` Bright Black | `#1a2232` / `#5c6f8c` | `#1a2434` / `#64748b` | `#1d161a` / `#7a666e` |
| `ansi[1]` Red / `ansi[9]` Bright Red | `#e85d6b` / `#ff7a87` | `#c73244` / `#dc2626` | `#d94854` / `#ff6b7a` |
| `ansi[2]` Green / `ansi[10]` Bright Green | `#56c288` / `#76dda5` | `#1f8750` / `#16a34a` | `#63c991` / `#82e0ab` |
| `ansi[3]` Yellow / `ansi[11]` Bright Yellow | `#f0a830` / `#facc15` | `#b86f00` / `#ca8a04` | `#f2b441` / `#ffd166` |
| `ansi[4]` Blue / `ansi[12]` Bright Blue | `#7aa2f7` / `#99bbff` | `#2e64d6` / `#2563eb` | `#7aa2f7` / `#9cbcff` |
| `ansi[5]` Magenta / `ansi[13]` Bright Magenta | `#bb9af7` / `#d2b8ff` | `#7c3aed` / `#9333ea` | `#d6709a` / `#f092b8` |
| `ansi[6]` Cyan / `ansi[14]` Bright Cyan | `#4bc2c5` / `#73dfe2` | `#0f7e83` / `#0891b2` | `#58c7ce` / `#7ee0e6` |
| `ansi[7]` White / `ansi[15]` Bright White | `#c8d6eb` / `#f5f9ff` | `#4c5e78` / `#0f172a` | `#d9cbd0` / `#faf5f5` |

- **xterm-256 formula (`Indexed(n)` for `16..=255`):**
  - `16..=231` (6×6×6 color cube): `idx = n - 16`, `r = cube[idx / 36]`, `g = cube[(idx / 6) % 6]`, `b = cube[idx % 6]` where `cube = [0, 95, 135, 175, 215, 255]`.
  - `232..=255` (24-step grayscale ramp): `v = 8 + (n - 232) * 10`, `rgb(v, v, v)`.

### OS Light/Dark Sync (`SetColorScheme` + DEC 2031)
- Send `{"SetColorScheme":{"light":palette.is_light}}` immediately after `Attach` and whenever the active theme switches light ↔ dark.
- Listen for `window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', ...)`. When `theme == "auto"`, swap the CSS custom properties + canvas palette, update `<meta name="theme-color">` so the PWA titlebar matches immediately, and send `SetColorScheme`.
- The daemon stores `color_scheme`, updates every live `vt.Terminal.set_color_scheme`, and pushes DEC 2031 (`\x1b[?997;1n` dark / `\x1b[?997;2n` light) to every child pane that enabled `?2031h` (`color_scheme_reports`).

---

## 4. `bmux web` Server & Native-Feel PWA Stack

### Server-Side Architecture in Blood (`web.blood` + `cli.blood`)
`bmux web` lives directly inside the existing Linux/WSL2 `bmux` binary (`Blood v0.0.30+`) — zero Windows build toolchain, zero external runtime:

| Component | Role in `bmux web` |
|---|---|
| `web.blood` + `web_tests.blood` | Non-blocking `epoll` HTTP/1.1 + RFC 6455 WebSocket server (`127.0.0.1:<port>`), strict `Origin` validation, `/api/sessions` socket scanner, static asset responder (embedded bytes + optional `--dev-dir`), and per-client WS ↔ daemon Unix socket relay with `256 KiB` write buffers and `PING`/`PONG`/`CLOSE` handling. |
| `web_assets/` (embedded into `web_assets.blood`) | Self-contained, zero-npm PWA files (`index.html`, `manifest.webmanifest`, `sw.js`, `app.css`, `app.js`, `renderer.js`, `keymap.js`, `theme.js`, icons). |
| `cli.blood` | Adds `bmux web [-s|--session NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]`. |
| RFC 6455 WebSocket framing | Either `pkg/http` WebSocket helpers (`http.websocket_accept_key`, `http.ws_encode_frame_into`, `http.ws_decode_frame`) or a tiny pure-Blood RFC 6455 module using `std.crypto.sha1` + `std.enc.base64_encode_into`. |

### Native-Feel Desktop PWA Shell (Windows Edge / Chrome)
- **Window Controls Overlay (minimal chrome, no browser toolbar):**
  - `manifest.webmanifest` sets `"display": "standalone"`, `"display_override": ["window-controls-overlay"]`, and matching `"background_color"` / `"theme_color"` (`#0d121b` default dark) so there is zero white flash on startup.
  - A thin custom top titlebar uses `-webkit-app-region: drag` / `app-region: drag` sized to `env(titlebar-area-x/y/width/height)` (with `app-region: no-drag` on interactive controls) so the app looks and drags like a native desktop window (VS Code / Discord style).
- **App-like CSS defaults:** `overscroll-behavior: none`, `user-select: none` on shell chrome, suppressed default browser right-click menu on terminal panes (or custom copy/paste/split menu).
- **Offline service worker (`sw.js`):** Precaches the PWA shell assets with a network-first-or-stale-while-revalidate strategy so clicking the installed Windows Start Menu / taskbar icon always opens cleanly — even if `bmux web` hasn't been started yet — showing a sleek **Disconnected** card with the one-line `bmux web` command and automatic reconnect polling.
- **No TLS friction on Windows + WSL2:** Edge and Chrome treat `http://localhost:<port>` and `http://127.0.0.1:<port>` as secure contexts, enabling PWA install, Service Workers, Web Notifications, App Badging, Clipboard API, and Keyboard Lock with zero self-signed certificates.

### Browser Rendering & Input Quality Bar
- **Fractional DPI scaling (`125%`, `150%`, `175%` on Windows):** Measure monospace font metrics via `CanvasRenderingContext2D.measureText('M')`, snap `(cell_w, cell_h)` to **integer physical pixels** (`Math.ceil(cssPx * dpr)`), and size each pane `<canvas>` backing store to exact integer device pixels (`Math.round(rect.w * dpr)`) so there are zero subpixel seams between cells or blurry text baselines.
- **Dirty-row Canvas 2D rendering (Phase 1) → optional WebGL2/WebGPU glyph atlas (Phase 4):**
  - Hash or compare each `WireRow` against the last painted row per pane and repaint only changed rows (`requestAnimationFrame` coalesced, keeping only the latest `RenderFrame` if multiple arrived before the next vsync).
  - Draw Unicode Box Drawing (`U+2500..U+257F`), Block Elements (`U+2580..U+259F`), and Braille (`U+2800..U+28FF`) with crisp pixel-aligned geometry so TUI borders and spinners stay sharp at every zoom level.
  - Default monospace font stack: `'Cascadia Mono', 'JetBrainsMono Nerd Font', 'JetBrains Mono', 'Fira Code', Consolas, ui-monospace, monospace` (configurable via settings).
- **Cursor blink & unfocused appearance:** Odd DECSCUSR `cursor_shape` values (`1` = `BlockBlink`, `3` = `UnderlineBlink`, `5` = `BarBlink`) blink on a ~530 ms timer (reset to visible solid on every keystroke, paused when unfocused). When `document.hasFocus()` is false, draw a 1 px hollow outline block cursor instead of a solid filled block.
- **Precision touchpad / smooth wheel scrolling:** Normalize `WheelEvent.deltaMode` (`PIXEL`, `LINE`, `PAGE`), accumulate fractional deltas per pane in a remainder variable, and emit one scroll step per threshold so trackpad scrolling is smooth and never drops small gestures.
- **Resize-race clipping:** Between sending `SetPaneSizes` and receiving the resized `RenderFrame`, incoming frames may briefly carry the old `(cols, rows)`; always clip rendering to `min(pane.rows.len(), content_rows)` without crashing or stretching.
- **OSC 8 clickable hyperlinks:** When `WireRow.links` is present (and optional regex URL fallback), underline hovered links while `Ctrl` is held and open `link.uri` via `window.open(uri, '_blank', 'noopener,noreferrer')` on `Ctrl+Click` after validating `http:` / `https:` schemes only.
- **Clipboard & OSC 52:** Write incoming `IpcResponse.Yanked` to `navigator.clipboard.writeText(text)` with a brief status-bar flash (and a one-click "Copy" toast fallback if an unfocused browser tab denies async clipboard write). Paste via `Ctrl+Shift+V`, middle-click, or browser `paste` event → `PaneInputEvent.Paste`.

---

## 5. Phased Implementation Plan

### Phase 0 — Bridge, Streaming Backpressure & Native-Layout Protocol `[DONE]`
- [x] `bmux bridge [-s|--session NAME] [--socket PATH]` non-blocking `epoll` stdio ↔ Unix socket relay with auto-daemon startup, `256 KiB` high-water backpressure, half-close on `stdin` EOF, and strictly protocol-clean `stdout`.
- [x] `FrameCoalescer` in `daemon.blood` (1-in-flight backpressure, 0 ms urgent pushes, ~60 Hz PTY burst coalescing).
- [x] Native-layout protocol (`Attach { native_layout: true }`, `RenderFrame.layout_tree: Option<WireLayoutNode>` with split `node_id`, `SetPaneSizes`, `SetSplitRatio`, and per-pane `negotiate_pane_dims` supporting 1:1 GUI sizing + simultaneous TUI/GUI co-attach), DECSCUSR `cursor_shape` forwarding, `Pong.version` handshake (`v0.1.15+`), and zero-overhead OSC 8 `WireRow.links`.
- [x] Unit tests (`83/83` as of `v0.1.23`) + headless raw-pipe E2E verified.

### Phase 1 — `bmux web` Server & Minimal PWA Attach Window (MVP, `TerminalBlock` Only) `[IN PROGRESS]`
- [x] **P1.1 `bmux web` HTTP + WebSocket server (`web.blood`, `web_tests.blood`, `cli.blood`) `[DONE v0.1.24]`:**
  - `bmux web [-s|--session NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]` — self-contained RFC 6455 + HTTP/1.1 implementation on `std.os.tcp_listen_with` + `epoll` (zero new package deps; `std.crypto.sha1` + `std.enc.base64_str` for the handshake accept key).
  - Single-process non-blocking `epoll` loop serving embedded static assets (`web_assets/` embedded in `web_assets.blood`, sync-tested against disk), `/api/sessions` (sorted `*.sock` scan of `$XDG_RUNTIME_DIR/bmux/` fallback `/tmp/bmux-<uid>/`), and `/ws` RFC 6455 upgrades with mandatory exact `http://localhost:<port>` / `http://127.0.0.1:<port>` `Origin` check (403 fail-closed; `Origin`-present check on `/api/*`), loopback-only `--host` refusal for non-127/8, auto-daemon startup via `ensure_daemon_running`, `?session=<name>` override, `256 KiB` per-direction write backpressure with EPOLLIN pause/resume, interleaved `PING`/`PONG`/`CLOSE` handling, fragmentation assembly, 4 MiB message cap (close `1009`), protocol-error closes (`1002`), and graceful close draining (FIN + bounded absorb so `1009`/`Detach` closes never RST mid-send).
  - 1:1 WS TEXT frame ↔ newline-delimited `IpcRequest`/`IpcResponse` relay (each daemon line = one unmasked TEXT frame); `X-Bmux-Version` header on every response; `--dev-dir` live asset override with `..` traversal rejection; unique per-client IDs in epoll tags with order-preserving `try_remove` reaping (mirrors `daemon.blood`).
  - Verified: 23 new unit tests (`web_tests.blood`, incl. RFC 6455 known handshake vector), 25-check live WS E2E (handshake, `Ping`→`Pong.version`, native `Attach`+`layout_tree`, exact `SetPaneSizes`, key echo, `SplitPane` node_id, nested `SetSplitRatio` 700 + inner-preserved + invalid→`Error`, zoom preserving `layout_tree`, `SetColorScheme` no-ack, `/api/sessions` auto-listing, `Detach`→`Ok`+close, forged-Origin 403, OSC-52 `Yanked` relay, oversized 1009, `PING`→`PONG` echo), 50k-line burst in 4 coalesced frames, two-client co-attach, and `--dev-dir` + arg-validation smoke tests.
- [x] **P1.2 Installable PWA shell, `Block` seam & WebSocket client `[DONE v0.1.25]`:**
  - `index.html` app shell (Window Controls Overlay draggable titlebar with brand + session chip + connection-state pill, stage, bottom status bar, Disconnected card with `bmux web` hint + Reconnect button), `manifest.webmanifest` (`standalone` + `window-controls-overlay`, SVG + PNG 192/512 icons with the 512 also `maskable`), `sw.js` (versioned shell precache, network-first navigations with cached offline fallback), `app.css` (dark-default tokens, no flash before theme application).
  - `app.js`: `Connecting`/`Attached`/`Disconnected` state machine with 250ms → 500ms → 1s → 2s (capped 5s) exponential-backoff reconnect, `Ping` → `Pong.version >= 0.1.15` handshake, `Attach { native_layout: true }` + `SetColorScheme` on attach (mutations never wait for acks while attached), latest-frame coalescing on `requestAnimationFrame`, `Detach` on `pagehide`, and the minimal `Block` / `BlockKind.Terminal(TerminalBlock)` / `BlockMeta` / `BlockHost` seam (contentRect-driven, meta synced from `RenderFrame` session snapshots; pixel layout walker + WireRow canvas renderer land in P1.3). `theme.js` mirrors the `dark`/`light` presets as CSS custom properties + `<meta name="theme-color">` (live preset cycling lands in P2.4). `web.blood` serves `/app.css`, `/app.js`, `/theme.js`.
  - Verified in Chromium: attach + session badge + `theme-color` + service-worker control, Disconnected card + capped backoff on server kill, automatic re-attach on restart, and offline navigation from the precached shell while `bmux web` is down.
- [x] **P1.3 Pixel layout walker, DPR-snapped metrics & `TerminalBlock` renderer `[DONE v0.1.26]`:**
  - `renderer.js`: dirty-row Canvas 2D blitter in device pixels — spec paint order (`WireBgSpan` quads → `WireRun` cells → cursor), row-signature diffing with cursor invalidation, full SGR `attrs`, `Default`/ANSI-16/xterm-256-cube/24-bit RGB colors, DECSCUSR shapes 0-6 with 530 ms blink + unfocused hollow outline, and crisp geometric box-drawing (single/heavy/double/rounded/half/diagonal), block elements (eighths/halves/quadrants/shades), and braille glyphs; unknown glyphs fall back to the font.
  - `app.js`: `layout_tree` pixel walker (zoomed pane = full stage; stale block roots hidden when not in `frame.panes`), 2 px crisp dividers, DPR-snapped `(cell_w, cell_h)` via `measureText` + ceil-to-device-pixels (re-measured on resize / DPI change / `fonts.ready`), and `SetPaneSizes` emitted only when integer `(cols, rows)` change. Block headers: active dot, `[Z]`/scrollback badges, exit / OSC 7501 state badges, attention tint. `theme.js` gained ANSI-16 palettes; `bmux web` serves `/renderer.js`.
  - Verified in Chromium with pixel-sample assertions (truecolor span, box band/corner, bold indexed fg, braille ink, block cursor fill, underline), walker tiling (exact 2 px gaps, no overlap, zoom full-stage, hidden stale roots), captured `SetPaneSizes` (consolidated + dedup), a 50k-line burst at live bottom, colored prompts + DECSCUSR bar cursors, and unzoom restoring all blocks.
- [x] **P1.4 Shell input, `KeyRouter` port & IME `[DONE v0.1.27]`:**
  - `keymap.js` (pure, DOM-free, zero-npm `node --test` suite in `tests/web-keymap.test.mjs`): `encodeKey` (`e.key` scalar or Kitty functional code, full modifier bitmask incl. caps/num lock, unshifted `key` with US-base `e.code` fallback, `us_key` table, AltGr `Ctrl+Alt` stripping) and the `KeyRouter` (`Ctrl+b` prefix with double-tap `0x02` literal + silent unknown chords, exact `keymap.blood` chord table incl. H/J/K/L permille directions, direct `Alt` chords, `Ctrl+Shift+V` paste, F11/`Ctrl+Shift+F` fullscreen, `Ctrl+=/-/0` font zoom, `Ctrl+Shift+W`/`Ctrl+b w` `0x17` escape hatch, standalone-modifier filtering, Kitty release forwarding).
  - `app.js`: window keydown/keyup with `preventDefault` on everything consumed or forwarded; shell actions over IPC (splits, close, zoom, detach, workspaces, FocusDirection, ResizePane with active pane id, FocusNextAttention); deferred chords (triage/rename/copy-mode/theme/reload) flash their phase instead of leaking keys; hidden cursor-anchored `<textarea>` IME (single-scalar commit → Key, multi-char → bracketed Paste; native paste + `Ctrl+Shift+V` → `PaneInput.Paste`); window focus/blur → `PaneInputEvent.Focus` (`?1004h`); fullscreen Keyboard Lock (`KeyW`/`KeyN`/`KeyT`/`Tab`); live font zoom recomputing DPR metrics + `SetPaneSizes`.
  - Verified in Chromium against a live daemon: typed `echo P14OK` + Enter executed via synthetic KeyboardEvents (12 events, all preventDefaulted, exact wire shapes), `Ctrl+b %` split 1→2 panes, unknown prefix chord leaked nothing, native paste + `你好世界` composition + single-char `é` commit all landed, Focus IPC on blur/focus, workspace create + `Alt+2`, zoom toggle with stale-root hiding, font zoom (16→17 device px) with `SetPaneSizes`; 15/15 node tests for the pure module.
- **Exit gate:** Run `bmux web` in WSL2 → open `http://localhost:7680` in Windows Edge/Chrome → install as a desktop PWA → interactive shell, `vim`/Neovim (DECSCUSR bar/block cursor), Claude Code, splits (`Ctrl+b %`/`"`), zoom (`Ctrl+b z`), IME, and live co-attach with Linux `bmux attach` TUI all work cleanly with zero ConPTY.

### Phase 2 — Native-Feel PWA Chrome, Mouse, Clipboard & Theme Sync `[DONE v0.1.28]`
- [x] **P2.1 Native-feel shell chrome `[DONE]`:**
  - [x] Window Controls Overlay draggable titlebar (`env(titlebar-area-*)`) with session badge, connection-state pill, and a fullscreen/keyboard-lock toggle button (`⛶`).
  - [x] Left sidebar (`chrome.js` `Sidebar`): `bmux` + `session · Np` header, workspace rows with `▾`/`▸` collapse (local), `◆` background attention indicator, `Z` zoom tag, pane counts; pane cards with `▎` state-colored accent bars, active/blocked/error tints, `└ ` child indentation, 10-frame braille spinner + Unicode OSC 7501 badges + elapsed durations, `━─── 68%` progress bars, truncated messages; click-to-focus workspace/pane; spin-tick re-render. (Sidebar critters deferred — decorative, opt-in, TUI-config-gated.)
  - [x] Real `2 px` crisp pixel dividers with `::after` hit-slop and pointer capture: drag computes absolute `SetSplitRatio { node_id, ratio_permille }` (clamped 100..=900, deduped per ratio, auto-cancelled on workspace switch); `SetPaneSizes` still only on integer cell-dim changes.
  - [x] Block headers: `●`/`○` active dot, name/ID + title + dimmed `— app` subtitle, `[Z]` zoom + `[+N]` scrollback pills, exited `exit N` / OSC 7501 state badges, attention tint.
  - [x] Bottom status bar: mode pill (`NORMAL`/`^B` prefix live), `bmux:<session>` chip, icon-prefixed attention counts (`◆ N blocked` / `✕ N error` / `⠋ N working` / `✓ all clear`), flash message, hints + Attention Triage Overlay (`Ctrl+b A`: tier-ordered items, `j/k/arrows`, `Enter` → FocusPane + AckStatus, `a` ack, `Esc/q`).
- [x] **P2.2 Mouse, selection & OSC 8 hyperlinks `[DONE]`:** per-canvas pointer routing with the spec's precedence (shell chrome → `Shift`/`Alt` bypass or untracked child → child forwarding): drag = char selection, double-click = word, triple-click = line, via `YankSelection { kind, anchor_scroll_offset: null }`; normalized precision wheel (pixel/line/page → accumulated 3-row `ScrollPane` steps for bmux, buttons 64/65 `PaneInput.Mouse` for tracked children); tracked/alt-screen children receive press/drag/release with focus-on-click; `Ctrl+Click` opens `http(s)` OSC 8 links (`linkAt` hover underline + pointer cursor). Keyboard copy mode (`Ctrl+b [`) stays deferred (flashes its landing phase).
- [x] **P2.3 Clipboard & OSC 52 bridge `[DONE]`:** incoming `IpcResponse.Yanked` (drag selection, `YankPane`, child OSC 52 / Kitty OSC 5522) writes to `navigator.clipboard.writeText()` with a `copied N chars` flash and the click-to-copy toast fallback when an unfocused tab denies the write; paste via `Ctrl+Shift+V`, native paste events, and IME commits through `PaneInput.Paste`.
- [x] **P2.4 Live theme & OS appearance sync `[DONE]`:** all 10 built-in presets ported (chrome tokens extracted mechanically from `theme.blood`; canonical per-theme terminal palettes); `Ctrl+b T` cycles (pinned), `Ctrl+b r` resets to system; `matchMedia('(prefers-color-scheme: dark)')` keeps unpinned themes tracking the OS — each switch updates CSS custom properties + `<meta name="theme-color">` + repaints canvases and sends `SetColorScheme` (DEC 2031 to subscribed children).
  - Port all 10 built-in presets from `theme.blood`, support `Ctrl+b T` theme cycling and `Ctrl+b r` reload, and wire `matchMedia('(prefers-color-scheme: dark)')` → `theme = "auto"` + CSS custom properties + `<meta name="theme-color">` + `SetColorScheme`.
- **Exit gate `[PASSED v0.1.28]`:** full TUI feature parity in-browser (sidebar/OS 7501 badges/progress/elapsed, triage overlay, pixel dividers, mouse selection + wheel + child forwarding + OSC 8 links, clipboard sync incl. child OSC 52, live theme switching), Window Controls Overlay native feel, and pixel-crisp chrome/dividers.

### Phase 3 — Agent-First Desktop PWA Features
- [ ] **P3.1 Desktop notifications & taskbar badge:**
  - Edge-trigger Web Notifications (`new Notification(...)`) when the PWA window is unfocused (or a background pane updates) and transitions into OSC 7501 `Blocked` (with `kind` + `title`/`msg`), `Error`, or `Done`; clicking the notification calls `window.focus()` and sends `FocusPane`.
  - Update the OS taskbar/dock badge count via `navigator.setAppBadge(attentionCount)` (`clearAppBadge()` when clear) and reflect blocked/error state in the window title and dynamic favicon dot.
- [ ] **P3.2 Font, DPI & interactive zoom:**
  - Persist `font_family`, `font_size`, `line_height`, `theme`, and `sidebar_visible` in `localStorage` (seeded from daemon/config defaults), plus `Ctrl+=`/`Ctrl+-`/`Ctrl+0` live font scaling that recomputes `(cell_w, cell_h)` and sends `SetPaneSizes`.
- [ ] **P3.3 Multi-session switcher & connection UX:**
  - Session picker dropdown powered by `GET /api/sessions` (switch sessions without restarting `bmux web`), inline session creation, and reconnect overlay when `bmux web` restarts or an SSH tunnel reconnects (daemon & PTYs survive seamlessly).
- **Exit gate:** Background agent permission prompt in WSL2 triggers a Windows toast notification + taskbar badge; clicking the notification focuses the installed PWA window and jumps straight to the blocked pane.

### Phase 4 — Throughput & Latency Optimization
- [x] **P4.1 Row-dirty `RenderFrame` diffs `[DONE v0.1.28]`:** `Attach`/`ResizeClient` gain `row_diff: bool = false` (old clients decode unchanged); opted-in clients get `FrameDelta { seq, panes: [WirePaneDelta] }` pushes — per-pane changed rows (`row_idx` + `rows`) plus cursor/scroll state — instead of full `RenderFrame`s. The daemon keeps a per-client cache of the last sent frame and forces a full frame on any structural change (session snapshot compared via `normalize_session_identity`, which zeroes the wall-clock timers that otherwise made every push look structural), layout tree/divider change, pane-set change, or row-count change; literally-nothing-changed pushes are skipped. The PWA opts in on Attach, splices deltas into a per-pane screen cache, and re-renders through the existing dirty-row painter. Measured live over an identical 3-burst workload: 36,900 B (full) vs 31,523 B (delta) = **14.6% wire reduction on a worst-case scrolling burst where every row changes each frame**; savings scale with pane count and partial-update workloads.
- [x] **P4.2 Optional compact binary WebSocket framing `[DONE]`:**
  - Wire format (`BMUX Binary FrameDelta v1`, WebSocket `opcode = 0x2`), opted into via `/ws?format=bin` (PWA connects with `?format=bin` unless page URL specifies `?format=json`; default `/ws` stays JSON TEXT `0x1`, and `Pong`/`Frame`/`Ok`/etc. remain TEXT `0x1` on both).
  - Format: `u8 magic = 0x42 ('B')`, `u8 version = 0x01`, `uvar seq`, `uvar pane_count`, `PaneDelta[pane_count]` (`uvar pane_id`, `u8 flags` [bit0=`cursor_visible`, bit1=`alt_screen`, bit2=`kitty_event_types`, bits 3..7=0], `u8 cursor_shape`, `u8 mouse_tracking`, `uvar cursor_row`, `uvar cursor_col`, `uvar scrollback_len`, `uvar scroll_offset`, `uvar row_count`, `RowDelta[row_count]` with `uvar row_idx`, `u8 row_flags` [bit0=`has_bg_spans`, bit1=`has_runs`, bit2=`has_links`, bits 3..7=0], `BgSpan`, `Run`, `LinkSpan`, `Color` tags `0x00=Default|0x01 u8=Indexed|0x02 u8 r u8 g u8 b=Rgb`, unsigned LEB128 `uvar`).
  - Implemented `encode_frame_delta_bin` (`protocol.blood`), `ws_push_binary` + `?format=bin` `WebServer.drain_daemon_lines` (`web.blood`), pure `decodeBinaryFrameDelta` (`web_assets/wire.js` with overflow-safe LEB128, strict EOF/flags/UTF-8), `app.js` + `sw.js` + `web_assets.blood`, Blood reference decoder + seeded `verify.property` codec round-trip/corruption test (`verify_tests.blood`), `web_tests.blood` golden byte & framing tests, and `tests/web-wire.test.mjs`.
  - Measured side-by-side against `./bmux web` (`120x36` pane, `Node v26.15.1` decode microbenchmark):
    - **Workload A (`seq 1 50000`):** 3 `FrameDelta` frames — `7,804 B` JSON (`2,601.3 B/frame`) vs `1,004 B` binary (`334.7 B/frame`) = **87.1% wire reduction**; Node decode `26.21 µs/frame` (`JSON.parse`) vs `16.26 µs/frame` (`decodeBinaryFrameDelta`) = **1.61x faster**.
    - **Workload B (500 lines multi-run 24-bit RGB truecolor fg/bg spans):** 3 `FrameDelta` frames — live capture `43,923 B` JSON (`185.25 µs/frame`) vs `8,210 B` binary (`50.85 µs/frame`, **81.3% live reduction**); apples-to-apples on the 3 captured binary frames (`57,709 B` JSON vs `8,210 B` binary) = **85.8% wire reduction**, `243.02 µs/frame` vs `50.85 µs/frame` = **4.78x faster**.
- [x] **P4.3 WebGL2 instanced glyph-atlas renderer & benchmarks `[DONE]`:**
  - Implemented `web_assets/gl-renderer.js` (`GlPaneRenderer`, `AtlasPacker`, `parseCssRgb`, `isColorEmoji`, `createPaneRenderer`) sharing `isWide`, `cellCharAt`, `drawGlyph`, `colorRgb`, `paletteRgb`, and `parseCssRgb` directly from `web_assets/renderer.js` (with `paintPaneFrame` kept intact as fallback and `?renderer=2d` baseline), wired into `app.js` (`?renderer=auto|gl|2d`, default `auto`, `window.__bmux.rendererBackend()`), `sw.js`, `web.blood` (`/gl-renderer.js`), `web_assets.blood`, `web_tests.blood`, and `tests/web-gl.test.mjs`.
  - Architecture: 2 GLSL ES 3.00 instanced programs (`quadProg` 32B/instance, `glyphProg` 48B/instance with `NEAREST`-filtered `1024×1024` `RGBA8` shelf-packed atlas with 1 px padding), zero-readback `gl.texSubImage2D` directly from a reused offscreen 2D scratch canvas, growable `Float32Array` staging buffers with `gl.bufferSubData`, ref-keyed per-row instance slice caching, full-color emoji (`code >= 0x1f300 || ch.includes('\ufe0f')`) vs tinted BMP/box/braille shader branching, and `webglcontextlost` Canvas 2D fallback.
  - **Measured benchmarks (Linux arm64, Chromium 156 headless with ANGLE Vulkan SwiftShader CPU software WebGL2 — hardware GPU expected faster still; Node v26.15.1):**
    - **Chromium dense `120×36` paint (`paint()` + `gl.finish()`):** full-screen scroll (all 36 rows dirty) **`4.08 ms`** (2D) vs **`1.62 ms`** (WebGL2, **2.52× faster**); partial 1-row + cursor update **`0.22 ms`** (2D) vs **`0.12 ms`** (WebGL2, **1.77× faster**).
    - **Chromium live `./bmux web` input-to-photon round-trip (30 samples):** **`p50 = 27.20 ms` / `p95 = 112.70 ms`** (2D) vs **`p50 = 20.40 ms` / `p95 = 32.40 ms`** (WebGL2).
    - **Chromium live sustained scroll bursts:** `seq 1 200000` **`511.2 ms`** (11 frames, 2D) vs **`345.8 ms`** (8 frames, WebGL2); `yes | head -n 500000` **`502.9 ms`** (10 frames, 2D) vs **`488.5 ms`** (12 frames, WebGL2).
    - **Node CPU pipeline (`decodeBinaryFrameDelta` + `GlPaneRenderer` instance packing vs full-frame `JSON.parse`):** `120×36` syntax-highlighted `16,582 B` JSON (`157.51 µs` parse) vs `4,245 B` full binary (`1,057.16 µs` decode + full pack) / `129 B` 1-row delta (`53.22 µs`, **2.96× faster** than JSON parse alone); `160×60` (4K) `35,442 B` JSON (`324.07 µs` parse) vs `10,369 B` full binary (`2,365.30 µs` full) / `184 B` 1-row delta (`65.84 µs`, **4.92× faster** than JSON parse alone). (Windows Terminal + WSL2 ConPTY head-to-head comparison remains manual on a Windows host.)
- **Exit gate:** Zero dropped interactive keystrokes under heavy PTY load, smooth 60–120 Hz rendering even on 4K multi-pane layouts, and measurably better burst responsiveness & resize smoothness than Windows Terminal + ConPTY.

---

## 6. Verification Checklist (for `bmux web` Implementation)
1. **HTTP & WebSocket security + protocol smoke test:** Start `bmux web --port 17680 -s web-test`:
   - Verify `GET /`, `GET /manifest.webmanifest`, `GET /sw.js`, and `GET /api/sessions` return `200 OK` with exact content types.
   - Verify `/ws` rejects a forged `Origin: https://evil.example` with `403 Forbidden`, and accepts `Origin: http://localhost:17680`.
   - Over `/ws`, verify `Ping` → `Pong` (`version >= 0.1.23`), `Attach` (`native_layout: true`) → `Frame` with `layout_tree`, `SetPaneSizes` → exact 1:1 `pane.rows.len()`, `PaneInput.Key` → echo in `Frame`, `SplitPane` → `Split` `layout_tree` with `node_id`, `SetSplitRatio` (including nested `[1 | 3] || [2 | 4]` outer split) → updated `ratio_permille`, `ToggleZoomPane` → `zoomed_pane` while preserving `layout_tree`, `SetColorScheme`, `Detach` → `Ok`.
2. **Windows localhost PWA install & offline shell check:** From WSL2 `bmux web`, open `http://localhost:7680` in Windows Edge/Chrome → verify PWA install prompt, Window Controls Overlay draggable titlebar, zero white flash on launch, and graceful offline reconnect banner when `bmux web` is stopped and restarted.
3. **Co-attach test:** Attach both the installed PWA and Linux `bmux attach` TUI to the same session; verify both stay in sync on splits, zoom, input, and negotiated resize restore on detach.
4. **Burst backpressure test:** Run `seq 1 50000` in a pane; verify UI remains responsive, browser memory stays bounded, and final line `50000` renders promptly with no stale backlog.
5. **Clipboard, OSC 8 links & OSC 7501 test:** Trigger `vim` OSC 52 copy and drag-selection yank → verify Windows clipboard receives exact UTF-8 text; print an OSC 8 link (`\033]8;;https://example.com\033\\docs\033]8;;\033\\`) → verify `WireRow.links` hover underline + `Ctrl+Click` opens browser tab (and `javascript:` links are blocked); emit OSC 7501 `blocked:permission` + `progress=68` → verify sidebar badge, progress bar, taskbar badge count, and desktop notification.
6. **Input matrix test:** Verify `Ctrl+Enter`, `Shift+Enter`, `Ctrl+b T`, `Alt+h/j/k/l`, `Alt+n`, `Alt+1..9`, bracketed paste, CJK IME commit, and fullscreen Keyboard Lock (`Ctrl+W`, `Ctrl+N`, `Ctrl+T`) inside `bash`, `vim`, and Claude Code.

---

## 7. Open Decisions
- **WebSocket server dependency in `bmux` — RESOLVED (P1.1):** the self-contained RFC 6455 module in `web.blood` (`std.crypto.sha1` + `std.enc.base64_str`), zero new package deps. Formally verified since (see the `WsDecoder` explore/conform, chunk-invariance, and mutation-gate suites in `verify_tests.blood`).
- **Frontend stack — RESOLVED: zero-npm vanilla ES modules + Canvas 2D, embedded directly in `bmux`.** Compiling the frontend in Blood via `pkg/ui/web` (`wasm32-unknown-unknown`) was rejected, as was a later evaluation of [`anomalyco/blood-web`](https://github.com/anomalyco/blood-web) (evaluated `v4` / Blood `0.0.30`). bmux web is a 60 Hz terminal emulator with a custom canvas renderer, not a DOM/CRUD app, and blood-web's model assumes the opposite:
  - **Canvas adapter is a one-way command buffer with no readback.** `measureText` / `getImageData` / `readPixels` appear zero times in `blood-canvas2d.js` and `blood-gpu.js`; our DPR-snapped cell metrics (the foundation of the `SetPaneSizes` contract) need `measureText`, and hardcoding widths per font breaks on any font fallback.
  - **Lossy key model.** `web.KeyEvent` is `{key, shift, ctrl, alt, meta, composing, repeat}` — no `code`, no `us_key`, no `getModifierState`. `PaneInputEvent.Key` requires `code`/`key`/`us_key`, and our `encodeKey` needs `e.code` for the US-base fallback and `AltGraph` detection on international layouts.
  - **Reconciler cost with no reconciler work.** Terminal content is pixels, not DOM: we would carry the boot bundle + lazy host chunk + a WASM island for a reconciler that never runs. The current shell ships ~50 KB of hand-written JS with zero runtime.
  - **Socket abstraction vs. an exact relay.** Our WebSocket path is a byte-exact 1:1 JSON frame bridge with backpressure semantics verified under 50k-line bursts; a framework socket layer adds a layer we cannot control.
  - **Maturity.** The project self-describes as *"experimental and very early — do not rely on it. It may change entirely or be removed without notice."* A daily-driver tool should not stake its whole frontend on that.
  - **WebGL2 backend choice (`blood-web` `pkg/web/gpu.blood` `BWGL` v1 vs direct JS WebGL2) — RESOLVED (P4.3): direct JS WebGL2 (`web_assets/gl-renderer.js`).** `pkg/web/gpu.blood` (`BWGL` v1, 2.7 KB `blood-gpu.min.js`) provides instanced draws, `bufferSubData`, 2D/3D textures, and context-lost handling, which works well for Blood-authored WebGL scenes. However, terminal glyph-atlas rendering relies on rasterizing fallback font glyphs via `CanvasRenderingContext2D.fillText` + `drawGlyph` and uploading each tile directly from the `<canvas>` with `gl.texSubImage2D(..., scratchCanvas)` — avoiding `getImageData` CPU readbacks and `gl.getParameter` pipeline stalls — plus ref-keyed row caching directly over decoded JS `WireRow` objects with zero WASM island marshaling overhead. Keeping the renderer in a ~15 KB zero-npm ES module sharing helpers from `renderer.js` preserves the zero-WASM frontend architecture.
- **Windowed `Ctrl+W` ergonomics:** Validate whether fullscreen Keyboard Lock + `Ctrl+Shift+W` (or `Ctrl+b w`) is sufficient for daily Vim/bash usage, or whether an optional ultra-thin Windows WebView2 wrapper pointing at `http://localhost:7680` is ever worth adding later solely for windowed `Ctrl+W`/`Ctrl+N`/`Ctrl+T` passthrough.
- **Future dynamic UI blocks (post-MVP):** Decide later whether dynamic UI blocks live purely in the PWA (client-side layout overlay around `RenderFrame.layout_tree`) or are daemon-owned (extending `WireLayoutNode` with a non-terminal block leaf so agents/CLI can spawn dynamic UI blocks inside the same shared split tree alongside terminal panes, while TUI clients render a text fallback/summary).

- **2027-01-02 (Phase 4 / P4.1 — row-dirty `RenderFrame` diffs complete):**
  - `protocol.blood`: `row_diff` capability flag on `Attach`/`ResizeClient` (default false — old clients decode unchanged, verified by decode test), `WirePaneDelta` / `FrameDelta` wire types, `IpcResponse.FrameDelta`, and the pure `diff_wire_rows` (count change = Full; else unequal rows in ascending index order). Tests: identical-rows empty delta, exact changed indices, count-change Full transitions, JSON round-trip through newline framing, backward-compatible Attach decode.
  - `daemon.blood`: per-client `row_diff` + `last_full` cache (`SentFrame`); `emit_frame_or_delta` (full on first frame / structural change / pane-set change / row-count change; delta otherwise; skip on literally-nothing-changed) and `store_sent_frame`. **Key bug caught by the live E2E:** session snapshots always compared unequal because `idle_ms`/`last_output_ms`/`status_age_ms` are recomputed from the clock on every build — every push degraded to a full frame until `normalize_session_identity` zeroed the volatile timers for comparison. Second environmental trap: stale daemons from earlier test sessions kept answering `ensure_daemon_running` pings, so `bmux web` relayed to binaries without the delta code — detected via relay-level instrumentation, fixed by killing stale daemons and re-running on fresh sockets.
  - PWA (`app.js`): Attach with `row_diff: true`, per-pane screen cache, `onFrameDelta` unwraps the `{"0": ...}` tuple wrapper (caught by relay instrumentation: the first E2E harness itself crashed on the wrapper), splices rows, merges cursor/scroll into the last full envelope, re-renders via the dirty-row painter; full frames reset the cache.
  - Verified: `blood check`, `blood test` (119 passed, 0 failed), `blood lint` (0 new findings), `blood build`; live E2E — delta client received `FrameDelta` pushes (13 received in-browser, seq advanced 4→20 while rendering), content correctness (`seq` output fully rendered from deltas), and identical-workload wire measurement (36,900 B vs 31,523 B = 14.6% saved on worst-case full-viewport scroll; larger savings expected on multi-pane sessions where the SessionSnapshot envelope dominates).
