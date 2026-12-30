# `bmux-gui` — Native GPU Desktop Client Plan & Wire Protocol Spec

> **Self-contained handoff spec.** Everything needed to build `bmux-gui` on Windows (or Linux) from scratch against an existing `bmux` (`v0.1.15+`) daemon without inspecting the `bmux` source tree. Every JSON shape, constant, bitmask, layout equation, and palette hex value below is verified directly against `bmux` (`Blood v0.0.28`) and live `./bmux bridge` captures.

---

## 1. Architecture & Transport

### Client–Server Split (Herdr / Rex Model)
- **`bmux` daemon (headless core on Linux / WSL2):** Owns all PTYs (`PosixPty`), terminal emulators (`pkg/vt`), binary split-tree layouts (`LayoutTree`), workspaces, pane zoom, OSC 7501 agent status/attention queue, scrollback/search/selection, and the CLI control plane.
- **`bmux attach` (TUI client):** Terminal-in-terminal frontend over the daemon Unix domain socket.
- **`bmux-gui` (native GPU desktop frontend):** Native D3D12 + DirectWrite Win32 application (with optional Linux backend) that attaches to the **exact same live daemon** over `bmux bridge`, sharing sessions seamlessly with TUI and SSH clients while **completely bypassing ConPTY**.

### Block-Based Workspace Architecture (`Terminal` as First `BlockKind`)
`bmux-gui` treats every tile/pane inside a workspace as a **`Block`**, rather than hardcoding the workspace stage to terminal grids. **Only `TerminalBlock` is implemented for now**, but establishing this seam from Phase 1 allows future **dynamic UI blocks** (e.g., agent-driven live UI trees, diff/markdown/artifact viewers, approval cards, structured forms/inspectors) to plug directly into the same workspace splits, headers, sidebar, zoom, focus, and theme system without rewriting the shell:

```text
BlockId = u64

enum BlockKind {
    Terminal(TerminalBlock),   // Only implemented block kind for now (backed by bmux WirePaneFrame)
    // Future: dynamic UI block kinds (declarative UI tree, approval cards, diffs, viewers, etc.)
}

struct BlockMeta {
    id: BlockId,
    workspace_id: u64,
    title: str,                // Display name (e.g. app / OSC title / dynamic block title)
    subtitle: str,             // Optional secondary text (e.g. OSC 7501 msg)
    alive: bool,
    zoomed: bool,
    status: PaneStatusSummary, // Unified state/kind/progress/needs_attention for chrome & notifications
}
```

**Clean Host ↔ Block Seam (Keep Minimal — No Speculative Dynamic UI Yet):**
1. **Block Host / Shell owns workspace chrome & pixel layout:** Sidebar, status bar, walking `RenderFrame.layout_tree` (or full stage when `zoomed_pane` is set) into exact pixel rects + `1–2 px` draggable split dividers, block headers (any pixel height or `0 px` headerless; active dot, title, `ZOOM +N`, status/progress badge), focus & zoom state, global keybindings (`Ctrl+b` prefix, direct `Alt` chords), clipboard, notifications, and `ThemePalette`. The shell operates strictly in **pixels/DIPs** and `BlockMeta` — never assuming every block is a monospace cell grid.
2. **Each `Block` owns its content rect:** Given a pixel `content_rect` (below the block header) and `ThemePalette`, the block handles:
   - **Render:** Emit D3D12 quads + DirectWrite text clipped to `content_rect` (`TerminalBlock` renders `WireBgSpan` + `WireRun` + DECSCUSR cursor + selection/copy cursor).
   - **Resize / Metrics:** `TerminalBlock` computes `cols = max(1, floor(content_w / cell_w))`, `rows = max(1, floor(content_h / cell_h))` and reports exact per-pane sizes to the daemon via `SetPaneSizes` whenever any pane's cell dimensions change; future dynamic UI blocks lay out directly in pixels/DIPs with zero terminal-cell coupling.
   - **Input:** Receives block-local key/IME/paste/focus/pointer/wheel events (with pixel coords relative to `content_rect`) whenever global shell shortcuts do not consume them. `TerminalBlock` translates block-local pixels → 0-based terminal `(col, row)` for selection and `PaneInputEvent.{Key, Paste, Focus, Mouse}`.
3. **Current scope rule:** Implement **only `BlockKind.Terminal(TerminalBlock)`** in Phases 1–2; do not build speculative dynamic-UI schemas or widgets yet — just keep the `Block` / `BlockMeta` / `content_rect` boundary clean so adding a new `BlockKind` later is purely additive.

### Transport Commands (Plain Hidden `stdin`/`stdout` Pipes)
Launch `bmux bridge` with plain anonymous pipes for `stdin`, `stdout`, and `stderr` — **do not allocate a ConPTY / PTY**.

> **CRITICAL WSL2 / SSH `PATH` trap:** `wsl.exe -- bmux bridge` runs a **non-login** process, so `~/.bashrc` / `~/.profile` do NOT execute and `~/.local/bin` (where `install.sh` installs `bmux`) is often missing from `PATH`. Conversely, a login shell (`bash -lc`) can corrupt JSON framing if `.profile`/`.bashrc` prints MOTD text to `stdout`. Always spawn via a **non-login `sh -c`** wrapper that prepends `~/.local/bin` and `exec`s `bmux`:

| Target | Recommended Spawn Command | Notes |
|---|---|---|
| **Local WSL2 (default distro)** | `wsl.exe -- sh -c 'export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"; exec bmux bridge -s <session>'` | `CreateProcessW` with `CREATE_NO_WINDOW` and `STARTF_USESTDHANDLES`. |
| **Local WSL2 (named distro)** | `wsl.exe -d <distro> -- sh -c 'export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"; exec bmux bridge -s <session>'` | Discover distros via `wsl.exe -l -q` (UTF-16LE output; strip NULs/CRs). |
| **Remote Linux over SSH** | `ssh -T <host> 'PATH="$HOME/.local/bin:$PATH" exec bmux bridge -s <session>'` | `-T` disables remote PTY allocation so `stdout` stays framing-clean. |
| **Local Linux (dev / native)** | `bmux bridge -s <session> [--socket <path>]` | Auto-starts daemon if not running. |

### Connection Lifecycle & Version Handshake
- **State machine:** `Connecting` → `Attached` → `Disconnected { reason, stderr_tail }` (with an explicit Reconnect action on `wsl --shutdown`, SSH drop, or non-zero child exit — never leave a frozen blank window).
- **Version check:** Send `"Ping"` immediately before `Attach`. Verify `Pong.version` is present and `>= 0.1.15` (required for `Pong.version`, `native_layout`, `layout_tree` with `node_id`, `SetPaneSizes`, `SetSplitRatio`, `cursor_shape`, and `WireRow.links`). If `version` is empty or `< 0.1.15`, surface an actionable banner ("Upgrade `bmux` in WSL2/remote host via `install.sh` and restart `bmux kill-server`").
- **Multi-session discovery (Phase 3):** `bmux ls` inspects a single session. To list all live sessions on a host, scan `*.sock` under `$XDG_RUNTIME_DIR/bmux/` (fallback `/tmp/bmux-$(id -u)/`).

### Bridge & Framing Rules
1. **Auto-start:** `bmux bridge` automatically calls `ensure_daemon_running` (spawning detached `bmux __daemon`) if the target session daemon is not yet running.
2. **Line framing:** Newline-delimited UTF-8 JSON (`\n` / `0x0A` terminator). One `IpcRequest` per line on `stdin`; one `IpcResponse` per line on `stdout`.
3. **Max frame size:** `MAX_IPC_FRAME_BYTES = 4_194_304` (4 MiB). Discard/reconnect if an inbound line exceeds this limit.
4. **Protocol-clean `stdout`:** `bmux bridge` never prints banners, logs, or errors to `stdout`. All diagnostics go strictly to `stderr`.
5. **Backpressure & `FrameCoalescer`:**
   - `bmux bridge` uses non-blocking `epoll` with `256 KiB` (`262_144` bytes) high-water marks in both directions.
   - `daemon.blood` runs a per-client `FrameCoalescer`:
     - Enforces **at most 1 in-flight `RenderFrame`** (`out_buf.len() == 0` required before emitting the next frame), so slow pipes never accumulate stale frame backlogs.
     - Interactive / structural changes (`Attach`, `ResizeClient`, `SetPaneSizes`, `SetSplitRatio`, focus, split, close, zoom, scroll, status updates) are marked **urgent** and emitted with **0 ms delay**.
     - Continuous PTY bursts (`seq 1 50000`, build logs) are coalesced to **~60 Hz** (`FRAME_COALESCE_NS = 16_000_000` ns).
6. **Clean shutdown:** Send `"Detach"\n` (waits for `"Ok"\n`), then close the child `stdin` pipe. Closing `stdin` directly also triggers a clean write-side half-close (`shutdown_write`) in `bmux bridge`, allowing pending responses to flush before exit. Sessions and PTYs survive client detach.

### Critical Streaming Semantics (Attached vs. Detached)
Once a client sends `Attach`, the daemon switches that connection into **streaming attached mode**:
- **Do NOT wait for `"Ok"` after sending mutations while attached.**
  - `Attach`, `ResizeClient`, `SetPaneSizes`, `CreateWorkspace`, `RenameWorkspace`, `FocusWorkspace`, `FocusWorkspaceIndex`, `CycleWorkspace`, `CloseWorkspace`, `SplitPane`, `FocusPane`, `FocusDirection`, `FocusNextAttention`, `ResizePane`, `SetSplitRatio`, `ToggleZoomPane`, `ClosePane`, `ScrollPane`, `SearchPane`, and `SetStatus` do **not** emit `"Ok"` / `Focused` / `Zoomed` / `PaneCreated` / `WorkspaceCreated` when attached — instead they push an urgent `{"Frame":{"0":{...}}}` (or `{"Error":{"message":"..."}}` on failure).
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
| **Struct enum variant** | `{"Variant":{"field":...}}` | `{"Attach":{"cols":80,"rows":24,"sidebar_visible":true,"sidebar_width":26}}` |
| **1-tuple enum variant** | **`{"Variant":{"0":payload}}`** | **`{"PaneInput":{"0":{"Key":{...}}}}`**, **`{"Frame":{"0":{...}}}`**, **`{"Session":{"0":{...}}}`**, **`{"Indexed":{"0":6}}`** |
| **`Option<T>`** | `null` (`.None`) or bare `T` (`.Some`) | `"pane_id":null` or `"pane_id":1`, `"progress":68` |

> **Watch out for `"0"`:** The 4 tuple variants in the protocol are `IpcRequest.PaneInput(PaneInputEvent)`, `IpcResponse.Frame(RenderFrame)`, `IpcResponse.Session(SessionSnapshot)`, and `WireColor.Indexed(u8)`. Always wrap/unwrap them through `{"0": ...}`.

### `IpcRequest` Variants (Client → Daemon)

| Variant | Exact JSON Wire Shape | Attached Reply | Notes |
|---|---|---|---|
| `Ping` | `"Ping"` | `Pong` | Health / liveness check. |
| `Attach` | `{"Attach":{"cols":u16,"rows":u16,"sidebar_visible":bool,"sidebar_width":u16,"native_layout":bool}}` | `Frame` (or `Error`) | Enters streaming mode; auto-creates workspace `"main"` + default shell if empty. Set **`native_layout: true`** for `bmux-gui` (default `false` for TUI). When `native_layout: true`, initial auto-created pane uses exact `(cols, rows)` without TUI sidebar/header subtraction. |
| `ResizeClient` | `{"ResizeClient":{"cols":u16,"rows":u16,"sidebar_visible":bool,"sidebar_width":u16,"native_layout":bool}}` | `Frame` | Updates client viewport (TUI sizing, or optional fallback stage dims for `FocusDirection` on native clients). `native_layout` defaults to `false` (sticky once `true`). |
| `SetPaneSizes` | `{"SetPaneSizes":{"sizes":[{"pane_id":u64,"cols":u16,"rows":u16},...]}}` | `Frame` | **Native GUI primary resize API.** Sets exact 1:1 `(cols, rows)` (clamped `>= 1`, unknown `pane_id`s ignored) per pane for this client, triggers per-pane multi-client negotiation + PTY/VT resize, and pushes an urgent `Frame`. |
| `Detach` | `"Detach"` | `"Ok"` | Leaves streaming mode, re-negotiates remaining clients, closes connection after flush. |
| `SetColorScheme` | `{"SetColorScheme":{"light":bool}}` | *(none)* | Updates `vt.Terminal.set_color_scheme` and emits DEC 2031 (`CSI ? 997 ; 1/2 n`) to subscribed child panes. |
| `PaneInput` (`Key`) | `{"PaneInput":{"0":{"Key":{"pane_id":u64\|null,"code":u32,"mods":u8,"kind":u8,"key":u32,"us_key":u32}}}}` | *(none; PTY echo triggers `Frame`)* | `pane_id: null` targets active pane. `us_key: 0` means `.None`. Auto-scrolls pane to bottom on press/repeat if scrolled back. |
| `PaneInput` (`Paste`) | `{"PaneInput":{"0":{"Paste":{"pane_id":u64\|null,"text":str}}}}` | *(none)* | Encoded via `vt.Terminal.encode_paste` (handles `?2004h` bracketed paste). |
| `PaneInput` (`Focus`) | `{"PaneInput":{"0":{"Focus":{"pane_id":u64\|null,"gained":bool}}}}` | *(none)* | Encoded via `vt.Terminal.encode_focus` (handles `?1004h` focus reporting). |
| `PaneInput` (`Mouse`) | `{"PaneInput":{"0":{"Mouse":{"pane_id":u64,"focus":bool,"kind":u8,"button":u8,"col":u32,"row":u32,"mods":u8}}}}` | *(none, or `Frame` if focus/scroll changed)* | `col`/`row` are **0-based pane-inner-local** cell coords. If `focus: true`, focuses `pane_id` first. Falls back to primary scrollback (`±3` rows) on wheel if child doesn't consume it. |
| `SendInput` | `{"SendInput":{"pane_id":u64\|null,"data":str,"enter":bool}}` | *(none)* | Raw UTF-8 bytes + optional `\r` directly to PTY (e.g. double-prefix literal `0x02`). |
| `SplitPane` | `{"SplitPane":{"target_pane":u64\|null,"axis":"h"\|"v","command":str,"cwd":str,"cols":u16,"rows":u16}}` | `Frame` (or `Error`) | `"h"`/`"horizontal"`/`"right"` = side-by-side; `"v"`/`"vertical"`/`"down"` = stacked. Empty `command` uses default shell; empty `cwd` inherits target pane's tracked OSC 7 CWD. `cols`/`rows` `0` auto-sized. Auto-unzooms workspace. |
| `ClosePane` | `{"ClosePane":{"pane_id":u64}}` | `Frame` (or `Error`) | Kills pane PTY, promotes sibling in layout tree, auto-unzooms if needed. |
| `FocusPane` | `{"FocusPane":{"pane_id":u64}}` | `Frame` (or `Error`) | Focuses pane (switches workspace if needed), acknowledges `Done`/`Error`, auto-unzooms if switching to a different pane in a zoomed workspace. |
| `FocusDirection` | `{"FocusDirection":{"dir":"left"\|"right"\|"up"\|"down"}}` | `Frame` | Geometric focus navigation (`"h"`/`"j"`/`"k"`/`"l"` aliases accepted). Auto-unzooms. |
| `FocusNextAttention` | `"FocusNextAttention"` | `Frame` | Jumps to highest-priority attention pane (`Blocked` > unacked `Error` > unacked `Done`), rotating across ties. |
| `ResizePane` | `{"ResizePane":{"pane_id":u64,"axis":"h"\|"v","delta_permille":i32}}` | `Frame` (or `Error`) | Adjusts nearest enclosing split ratio along `axis` (clamped `100..=900` permille; positive grows `pane_id`). Auto-unzooms. Use for keyboard/CLI steps (`Ctrl+b H/J/K/L`). |
| `SetSplitRatio` | `{"SetSplitRatio":{"node_id":u64,"ratio_permille":u16}}` | `Frame` (or `Error`) | **Native GUI divider drag API.** Sets an absolute ratio (clamped `100..=900` permille) directly on split `node_id` from `RenderFrame.layout_tree` in the active workspace (reaches outer splits in nested same-axis layouts like `[1 \| 3] \|\| [2 \| 4]` with zero rounding drift). Auto-unzooms if zoomed; returns `Error` on leaf/invalid `node_id`. |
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
| `Pong` | `{"Pong":{"pid":u32,"session":str,"version":str}}` | Reply to `"Ping"` (`bmux-gui` requires `version >= 0.1.15`; empty on `< 0.1.13` daemons). |
| `Frame` | `{"Frame":{"0":RenderFrame}}` | Streaming frame push to attached clients. |
| `Yanked` | `{"Yanked":{"pane_id":u64,"text":str}}` | Reply to `YankPane`/`YankSelection`, **or unsolicited broadcast** when any child pane writes to clipboard via OSC 52 or Kitty OSC 5522! |
| `Session` | `{"Session":{"0":SessionSnapshot}}` | Reply to `"ListSession"`. |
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
            // Horizontal split -> vertical divider at column x, rows y..y+len
            // Vertical split   -> horizontal divider at row y, cols x..x+len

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
    rows: Vec<WireRow>,           // Length == inner terminal height (rect.h - 1 when rect.h >= 3)
}

WireRow      { bg_spans: Vec<WireBgSpan>, runs: Vec<WireRun>, links?: Vec<WireLinkSpan> }
             // `links` is omitted from JSON when empty (`@std.Json(omit_empty)`), present when OSC 8 links exist!
WireBgSpan   { start_col: u64, end_col: u64, color: WireColor }  // Half-open [start_col, end_col)
WireRun      { start_col: u64, text: str, fg: WireColor, bg: WireColor, attrs: u16 }
WireLinkSpan { start_col: u64, end_col: u64, uri: str }          // Half-open [start_col, end_col) OSC 8 hyperlink
WireColor    = "Default" | {"Indexed":{"0":u8}} | {"Rgb":{"r":u8,"g":u8,"b":u8}}
```

> **Rendering order per `WireRow`:**
> 1. Clear the row to the pane default background.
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
| `KEY_PRESS` | `1` | Initial key down (default if `0` is sent, but always send `1`). |
| `KEY_REPEAT` | `2` | Auto-repeat while held. |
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

> **Key field semantics (`code`, `key`, `us_key`):**
> - `code`: produced scalar (e.g. shifted `'T'` = `84` or `'%'` = `37`) or functional `KEY_*`.
> - `key`: unshifted physical key scalar in the current keyboard layout (e.g. `'t'` = `116`, `'5'` = `53`, or `0` for functional keys). When `MOD_SHIFT` is set and `code != key`, the daemon sets `shifted_key = Some(code)` for Kitty protocol encoding.
> - `us_key`: unshifted US-QWERTY base-layout scalar for non-Latin layouts, or `0` when unused.
> - **Standalone modifier keys** (`Shift`, `Ctrl`, `Alt`, `Super`, `CapsLock`, `NumLock`, `ScrollLock`): filter out before `KeyRouter` (never let them cancel `Ctrl+b` prefix mode).
> - **IME composition:** While Windows IME is composing (`WM_IME_STARTCOMPOSITION`..`WM_IME_ENDCOMPOSITION`), render preedit text locally; on `WM_IME_COMPOSITION` (`GCS_RESULTSTR`), forward the committed UTF-8 string via `PaneInputEvent.Paste` (or per-scalar `Key` presses if single char without bracketed paste).

#### KeyRouter Shortcut Reference & Windows Input Rules

`bmux-gui` runs `KeyRouter` locally (default prefix `Ctrl+b`, configurable `Ctrl+<a..z>`) before forwarding unconsumed keys via `PaneInputEvent.Key`:

| Mode | Shortcut | Action / IPC Request |
|---|---|---|
| **Windows GUI** | `Ctrl+Shift+C` / `Ctrl+Shift+V` | Copy active selection (`YankSelection`) / Paste from Win32 clipboard (`PaneInputEvent.Paste`) — leaves `Ctrl+C` free for terminal `SIGINT`. |
| **Windows GUI** | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Font size zoom in / out / reset (recompute `cell_w, cell_h` → `SetPaneSizes`). |
| **Direct `Alt`** | `Alt+1..9` | `FocusWorkspaceIndex { index: 0..8 }` |
| **Direct `Alt`** | `Alt+h` / `j` / `k` / `l` | `FocusDirection { dir: "left" \| "down" \| "up" \| "right" }` |
| **Direct `Alt`** | `Alt+n` / `Alt+b` | `FocusNextAttention` / Toggle sidebar visibility |
| **Prefix (`Ctrl+b`)** | `Ctrl+b` (double) | `SendInput { data: "\x02", enter: false }` (literal prefix byte) |
| **Prefix (`Ctrl+b`)** | `%` or `\|` / `"` or `-` | `SplitPane { axis: "h" }` / `SplitPane { axis: "v" }` |
| **Prefix (`Ctrl+b`)** | `x` / `z` / `d` / `b` / `a` | `ClosePane` / `ToggleZoomPane` / `Detach` / Toggle sidebar / `FocusNextAttention` |
| **Prefix (`Ctrl+b`)** | `c` / `n` / `p` / `1..9` / `,` | `CreateWorkspace` / `CycleWorkspace(+1)` / `CycleWorkspace(-1)` / `FocusWorkspaceIndex` / Inline rename (`RenameWorkspace`) |
| **Prefix (`Ctrl+b`)** | Arrows / `H` `J` `K` `L` | `FocusDirection` / `ResizePane { delta_permille: ±50 }` |
| **Prefix (`Ctrl+b`)** | `[` / `T` / `r` | Enter copy mode / Cycle theme preset / Reload config & theme |
| **Copy Mode** | `h`/`j`/`k`/`l`, Arrows, `w`/`e`/`b`/`W`/`E`/`B`, `0`/`^`/`$`, `H`/`M`/`L` | Move local `CopyCursor` (auto-scroll on top/bottom edge via `ScrollPane`). *(MVP can defer copy-mode Vim motions to Phase 2 and keep mouse selection + wheel scroll in Phase 1.)* |
| **Copy Mode** | `v`/`Space`, `V`, `y`/`Enter`, `/`, `PgUp`/`PgDn`/`g`/`G`, `q`/`Esc` | Char/line visual select, `YankSelection`/`YankPane`, `SearchPane`, `ScrollPane`, exit copy mode. |

> **Critical Windows Keyboard Traps:**
> - **Suppress Windows Alt-menu beeps:** Handle `WM_SYSKEYDOWN`, `WM_SYSKEYUP`, and `WM_SYSCHAR` (return `0` instead of forwarding to `DefWindowProcW`) for all `Alt+<key>` bindings; only pass `Alt+F4` (and `Alt+Space` if desired) to `DefWindowProcW`.
> - **`AltGr` on non-US keyboards:** Windows synthesizes `VK_LCONTROL` + `VK_RMENU` (`MOD_CTRL | MOD_ALT`) for `AltGr`. When `ToUnicodeEx` / `WM_CHAR` produces a printable character while `AltGr` is held (e.g. `@`, `{`, `}`, `|`, `\`), strip `MOD_CTRL | MOD_ALT` so it reaches the shell as a normal printable `Key` instead of triggering `Ctrl+Alt` shortcuts.

#### Mouse Constants (`PaneInputEvent.Mouse` & `WirePaneFrame.mouse_tracking`)
- **`kind: u8`:** `0` = `MOUSE_PRESS`, `1` = `MOUSE_RELEASE`, `2` = `MOUSE_DRAG`, `3` = `MOUSE_MOVE`, `4` = `MOUSE_SCROLL_UP`, `5` = `MOUSE_SCROLL_DOWN`, `6` = `MOUSE_SCROLL_LEFT`, `7` = `MOUSE_SCROLL_RIGHT`.
- **`button: u8`:** `0` = Left, `1` = Middle, `2` = Right, `3` = None (motion without button), `4+` = Extra buttons (`button - 4`).
- **`mouse_tracking: u8`:** `0` = Off, `1` = X10 (press only), `2` = Normal (press + release), `3` = Button (press + release + drag), `4` = Any (all motion).
- **Precedence rule (matches `mouse.blood`):**
  1. Sidebar clicks, divider drags, and pane header clicks are always handled by `bmux-gui`.
  2. Holding `Shift` or `Alt` (or being in copy mode) bypasses child mouse tracking so wheel scrolls `bmux` scrollback and left-drag selects text even inside Claude Code / `vim` / `htop`.
  3. Otherwise, if `pane.mouse_tracking > 0` (or `pane.alt_screen` for wheel), forward `PaneInputEvent.Mouse` with **0-based pane-inner-local** `(col, row)`.

### Layout & Coordinate Rules (Split-Tree Ownership in Daemon, Pixel Layout in `bmux-gui`)

`bmux` cleanly separates **topology ownership** (daemon) from **pixel geometry ownership** (`bmux-gui`):

1. **Daemon owns the split tree (`layout_tree`):**
   - Every `RenderFrame` carries `layout_tree: Option<WireLayoutNode>` with the active workspace's real binary split tree (`Leaf { pane_id }` and `Split { node_id, axis, ratio_permille, first, second }`, where `node_id` is the split's stable `LayoutTree` node index and `ratio_permille` is clamped `100..=900`).
   - When the active workspace has `zoomed_pane != null`, `layout_tree` **still carries the full underlying split tree** (so the GUI never loses topology), while `zoomed_pane` tells the GUI to render only that pane across the full stage rect (and `RenderFrame.panes` contains only the zoomed pane).
2. **`bmux-gui` owns pixel layout (`native_layout: true` + `SetPaneSizes` + `SetSplitRatio`):**
   - Connect with `{"Attach":{"cols":stage_cols,"rows":stage_rows,"sidebar_visible":false,"sidebar_width":0,"native_layout":true}}`.
   - **Ignore `pane.rect` in native mode:** When `native_layout: true`, `WirePaneFrame.rect` is strictly a TUI cell-space fallback and must be ignored by the GUI. Derive every pane's pixel bounds from `RenderFrame.layout_tree` (or the full pixel stage rect when `zoomed_pane != null`), and read live terminal cell dimensions from `pane.rows.len()` and `PaneView.{cols, rows}`.
   - Compute the pixel stage rect (`window_px` minus native pixel sidebar & status bar).
   - Walk `layout_tree` recursively in pixels (or assign the full pixel stage rect to `zoomed_pane`):
     - For `Split { node_id, axis: "Horizontal", ratio_permille, first, second }`: divide available width minus a crisp `1–2 px` vertical divider gap using `ratio_permille / 1000.0` (zero wasted cell columns!), associating that divider handle with `node_id`.
     - For `Split { node_id, axis: "Vertical", ratio_permille, first, second }`: divide available height minus a crisp `1–2 px` horizontal divider gap using `ratio_permille / 1000.0` (zero wasted cell rows!), associating that divider handle with `node_id`.
   - Inside each pane's pixel box, reserve **any desired pixel header height** (e.g., `24–28 px` DIPs, or **`0 px` for headerless panes**) — the remaining `content_rect` is the terminal viewport.
   - For each visible `TerminalBlock`, compute exact cell dims from DirectWrite monospace metrics:
     ```text
     cols = max(1, floor(content_rect.w / cell_w))
     rows = max(1, floor(content_rect.h / cell_h))
     ```
   - Send `SetPaneSizes` **only when any visible pane's `(cols, rows)` changed** (window resize, DPI/font change, sidebar toggle, split/close/zoom, or divider drag crossing a cell boundary).
   - **Smooth pixel divider dragging (`SetSplitRatio`):** Record the dragged divider's `node_id` and its enclosing split span in pixels. On pointer move, compute the **absolute** ratio `ratio_permille = clamp(round(pointer_offset_px * 1000 / split_span_px), 100, 900)` and send `SetSplitRatio { node_id, ratio_permille }` (eliminating rounding drift and reaching outer dividers in nested same-axis splits like `[1 | 3] || [2 | 4]`). Cancel any active drag if `active_ws` or pane membership changes so a stale `node_id` is never reused. Only emit `SetPaneSizes` when a pane's integer `(cols, rows)` actually changes. Keep `ResizePane` for keyboard shortcuts (`Ctrl+b H/J/K/L`).
3. **Multi-Client Per-Pane Negotiation (Verified in `layout.blood` & `daemon.blood`):**
   - **GUI-only (`native_layout: true`):** Every pane's PTY and `vt.Terminal` are resized to the **exact 1:1 `(cols, rows)`** sent in `SetPaneSizes` — zero daemon-subtracted header rows, zero 1-cell divider gaps. Newly spawned panes (before the GUI's first `SetPaneSizes`) keep their initial spawned size and are never shrunk to `0`.
   - **TUI + GUI simultaneously:** For each pane, the daemon computes `min(tui_inner, gui_pane_size)` per dimension (`negotiate_pane_dims`) so neither client clips. Detaching or disconnecting either client immediately restores the other client's exact dimensions. Always render using `pane.rows.len()` and `PaneView.{cols, rows}` from each incoming `RenderFrame`.
   - **TUI-only (`native_layout: false`):** 100% unchanged legacy whole-cell layout (`compute_workspace_area_with` + `pane_inner_rect`).

### Real Captured Wire Examples (Live `./bmux bridge` Output)

#### 1. Handshake (`Ping` → `Pong`)
```json
// Client -> bmux bridge
"Ping"
// bmux bridge -> Client
{"Pong":{"pid":195775,"session":"split-test","version":"0.1.15"}}
```

#### 2. Native GUI Attach (`native_layout: true`) & Exact `SetPaneSizes`
```json
// Client -> bmux bridge (initial exact 80x29 pane, zero lost header row)
{"Attach":{"cols":80,"rows":29,"sidebar_visible":false,"sidebar_width":0,"native_layout":true}}

// bmux bridge -> Client (RenderFrame includes layout_tree; rows array has exact 29 rows)
{"Frame":{"0":{"seq":1,"cols":80,"rows":29,"sidebar_visible":false,"sidebar_width":0,"session":{"session_name":"gui","pid":82301,"active_ws":1,"active_pane":1,"attention_pane":null,"outer_osc7501":"\u001b]7501;state=clear\u001b\\","workspaces":[{"id":1,"name":"main","active_pane":1,"zoomed_pane":null,"pane_ids":[1]}],"panes":[{"id":1,"workspace_id":1,"title":"","cwd":"","command":"","alive":true,"exit_code":null,"rows":29,"cols":80,"status":{"pane_id":1,"state":"Idle","kind":"","progress":null,"app":"","title":"","msg":"","needs_attention":false,"record_count":0}}]},"layout_tree":{"Leaf":{"pane_id":1}},"dividers":[],"panes":[{"pane_id":1,"rect":{"x":0,"y":0,"w":80,"h":28},"cursor_visible":true,"cursor_row":0,"cursor_col":0,"cursor_shape":2,"scrollback_len":0,"scroll_offset":0,"mouse_tracking":0,"alt_screen":false,"kitty_event_types":false,"rows":[{"bg_spans":[],"runs":[]}]}]}}}

// Client -> bmux bridge (exact per-pane resize after pixel layout)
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
Unlike `bmux attach` (which inherits terminal colors from an outer emulator), `bmux-gui` renders `"Default"` and `{"Indexed":{"0":0..255}}` directly:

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
- On Windows, listen for `WM_SETTINGCHANGE` (`"ImmersiveColorSet"`) and query `HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize\AppsUseLightTheme` (`0` = dark, `1` = light). When `theme == "auto"`, swap the palette, call `DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ...)`, and send `SetColorScheme`.
- The daemon stores `color_scheme`, updates every live `vt.Terminal.set_color_scheme`, and pushes DEC 2031 (`\x1b[?997;1n` dark / `\x1b[?997;2n` light) to every child pane that enabled `?2031h` (`color_scheme_reports`).

---

## 4. Windows Blood GPU Stack & Build Notes

### Blood `v0.0.28` Windows Prerequisites
- **OS:** Windows 10/11 x86-64-v3.
- **Toolchain:** Clang 16+ (`clang` / `lld-link`), MSVC C++ Build Tools (Desktop development with C++), and Windows 10/11 SDK (`d3d12.lib`, `dxgi.lib`, `dwrite.lib`, `user32.lib`, `gdi32.lib`, `dwmapi.lib`, `imm32.lib`, `ole32.lib`, `shell32.lib`).
- **Blood install:** Download the latest `v0.0.28+` Windows ZIP from `anomalyco/blood` releases (or run `install.ps1`), verify `blood --version` reports `0.0.28+`.

### Reusing Blood `pkg/ui` / `switchblade` `libs/ui/win`
`bmux-gui` can build directly on the existing Blood native GPU UI stack (`pkg/ui` / `switchblade` `libs/ui/win`):

| Component | Role in `bmux-gui` |
|---|---|
| `d3d12_win.c` + `shaders_dxil.inc` | D3D12 swapchain, instanced solid/rounded quads (`WireBgSpan`, chrome panels, dividers, progress bars, cursor), glyph atlas upload, vsync / waitable swapchain pacing. |
| `text_win.c` + `dwrite_c.h` | DirectWrite monospace font loading, exact DPI-aware cell metrics (`cell_w`, `cell_h`, baseline), Cleartype/grayscale glyph rasterization, fallback for box-drawing / Powerline / Nerd Font / emoji glyphs. |
| `shell_win.c` | Win32 window creation, Per-Monitor V2 HiDPI (`WM_DPICHANGED`), dark titlebar (`DWMWA_USE_IMMERSIVE_DARK_MODE`), mouse/wheel/focus/resize/clipboard, `WM_SETTINGCHANGE`. |
| `ui_ime.h` | Win32 IMM32 IME composition (`WM_IME_STARTCOMPOSITION`, candidate window positioning at active pane cursor, `GCS_RESULTSTR` commit). |
| `libs/gui2/linux` *(optional)* | Linux desktop backend if cross-platform local dev on Linux is desired alongside Windows. |

### Desktop Rendering & Input Details (Windows Quality Bar)
- **Fractional DPI scaling (`125%`, `150%`, `175%`):** Snap monospace `(cell_w, cell_h)` to **integer physical pixels** (`ceil`) before laying out `WireBgSpan` quads and glyph origins so there are zero subpixel seams between cells or blurry text baselines.
- **Box-drawing, block elements & braille (`─│┌┐└┘█▀▄⠋⠙`):** Either render Unicode Box Drawing (`U+2500..U+257F`), Block Elements (`U+2580..U+259F`), and Braille (`U+2800..U+28FF`) with crisp pixel-aligned D3D12 quads, or configure a reliable fallback font chain (`Cascadia Mono`, `JetBrainsMono Nerd Font`, `Consolas`, `Segoe UI Symbol`, `Segoe UI Emoji`).
- **Cursor blink & unfocused appearance:** Odd DECSCUSR `cursor_shape` values (`1` = `BlockBlink`, `3` = `UnderlineBlink`, `5` = `BarBlink`) blink on a ~530 ms Win32 timer (reset to visible solid on every keystroke, paused when unfocused). When the window is unfocused, draw a 1 px hollow outline block cursor instead of a solid filled block.
- **Precision touchpad / smooth wheel scrolling:** Accumulate fractional `WM_MOUSEWHEEL` deltas (`< WHEEL_DELTA = 120`) in a per-axis remainder variable and emit one scroll step per `±120` units so trackpad scrolling is smooth and never drops small gestures.
- **Resize-race clipping:** Between sending `SetPaneSizes` and receiving the resized `RenderFrame`, incoming frames may briefly carry the old `(cols, rows)`; always clip rendering to `min(pane.rows.len(), content_rows)` without crashing or stretching.
- **OSC 8 clickable hyperlinks:** When `WireRow.links` is present (and optional regex URL fallback), underline hovered links while `Ctrl` is held and open `link.uri` via `ShellExecuteW` on `Ctrl+Click` (validating `http://` / `https://` / `file://` schemes).

### Win32 Hidden-Pipe Transport Architecture
1. Create two anonymous pipe pairs (`CreatePipe` with `bInheritHandle = TRUE` on child ends, `SetHandleInformation(..., HANDLE_FLAG_INHERIT, 0)` on parent ends) for child `stdin` and `stdout` (plus optional `stderr` pipe for diagnostics/toast on startup failure).
2. Spawn the PATH-safe non-login bridge command (`wsl.exe -- sh -c 'export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"; exec bmux bridge -s <session>'` or `ssh -T <host> 'PATH="$HOME/.local/bin:$PATH" exec bmux bridge -s <session>'`) via `CreateProcessW` with `dwCreationFlags = CREATE_NO_WINDOW` and `STARTF_USESTDHANDLES`.
3. Run a small dedicated **bridge reader thread** reading `stdout` into a line ring/queue and waking the Win32 UI thread (`PostMessageW(hwnd, WM_APP_BRIDGE_MSG, 0, 0)`) whenever one or more complete JSON lines arrive.
4. Write outbound JSON request lines from the UI thread (or a non-blocking writer queue) to the `stdin` pipe; drain the inbound queue on `WM_APP_BRIDGE_MSG`, keeping only the **latest** `RenderFrame` if multiple arrived during one vsync interval (while still processing every `Yanked` / `Error` / `Pong` message).

---

## 5. Phased Implementation Plan

### Phase 0 — Bridge, Streaming Backpressure & Native-Layout Protocol `[DONE]`
- [x] `bmux bridge [-s|--session NAME] [--socket PATH]` non-blocking `epoll` stdio ↔ Unix socket relay with auto-daemon startup, `256 KiB` high-water backpressure, half-close on `stdin` EOF, and strictly protocol-clean `stdout`.
- [x] `FrameCoalescer` in `daemon.blood` (1-in-flight backpressure, 0 ms urgent pushes, ~60 Hz PTY burst coalescing).
- [x] Native-layout protocol (`Attach { native_layout: true }`, `RenderFrame.layout_tree: Option<WireLayoutNode>` with split `node_id`, `IpcRequest.SetPaneSizes`, `IpcRequest.SetSplitRatio`, and per-pane `negotiate_pane_dims` supporting 1:1 GUI sizing + simultaneous TUI/GUI co-attach), DECSCUSR `cursor_shape` forwarding, `Pong.version` handshake (`v0.1.15+`), and zero-overhead OSC 8 `WireRow.links`.
- [x] Unit tests (`63/63`) + headless raw-pipe E2E verified.

### Phase 1 — Minimal GPU Attach Window (MVP, `TerminalBlock` Only) `[NEXT]`
- [ ] **P1.1 Project scaffold, `Block` seam & Win32 pipe bridge:** Set up `bmux-gui` Blood package referencing `pkg/ui` / `libs/ui/win` + `ui.tokens`; define the minimal `Block` / `BlockKind.Terminal(TerminalBlock)` / `BlockMeta` host seam; implement Win32 hidden-pipe `BridgeProcess` (`CreateProcessW` + `CREATE_NO_WINDOW` + reader thread + `WM_APP_BRIDGE_MSG` wakeup) and JSON frame codec matching the `{"0":...}` tuple rules above.
- [ ] **P1.2 Pixel layout walker, monospace metrics & `SetPaneSizes`:** Measure DirectWrite monospace cell dimensions `(cell_w, cell_h)` at window DPI, send initial `Ping` + `Attach { native_layout: true, ... }` + `SetColorScheme`, walk `RenderFrame.layout_tree` (or `zoomed_pane`) into pixel rects, and send `SetPaneSizes` whenever any visible block's `floor(content_w / cell_w)` or `floor(content_h / cell_h)` changes (`WM_SIZE`, `WM_DPICHANGED`, split/close/zoom).
- [ ] **P1.3 `TerminalBlock` cell renderer:** Render `RenderFrame.panes` inside each block's pixel `content_rect` via D3D12 quads (`WireBgSpan` + run backgrounds + DECSCUSR block/underline/bar cursor from `cursor_shape`) and DirectWrite shaped `WireRun` text with full SGR `attrs` (`Bold`, `Dim`, `Italic`, `Underline`, `Reverse`, `Hidden`, `Strike`, `Undercurl`, `Overline`) and ANSI-16 / xterm-256 / 24-bit RGB color resolution.
- [ ] **P1.4 Shell input & `KeyRouter` port:** Translate Win32 `WM_KEYDOWN`/`WM_SYSKEYDOWN`/`WM_CHAR`/`WM_KEYUP` + IME (`ui_ime.h`) + `Ctrl+V`/middle-click paste + `WM_SETFOCUS`/`WM_KILLFOCUS` through shell `KeyRouter` (configurable `Ctrl+b` prefix, direct `Alt` chords, copy/rename modes, standalone modifier filtering), dispatching unconsumed events to the focused block (`TerminalBlock` → `PaneInputEvent.{Key, Paste, Focus}`) and shell commands to workspace/split/zoom IPC requests.
- **Exit gate:** Launch `bmux-gui.exe` on Windows → auto-connects to WSL2 `bmux` → interactive shell, `vim`/Neovim (with DECSCUSR bar/block cursor), Claude Code, splits (`Ctrl+b %`/`"`), zoom (`Ctrl+b z`), IME, and live co-attach with a Linux `bmux attach` TUI all work cleanly with zero ConPTY.

### Phase 2 — Native GPU Chrome, Mouse, Clipboard & Theme Sync
- [ ] **P2.1 Native GPU block chrome:** Draw pixel-crisp native D3D12 shell chrome driven by `layout_tree`, `BlockMeta`, and `ThemePalette` tokens (with arbitrary pixel header height or optional `0 px` headerless panes):
  - Left sidebar (session header, collapsible workspaces with `◆` background attention indicator & `Z` zoom tag, block cards with `▎` accent bars, 10-frame braille spinner, Unicode OSC 7501 badges, smooth GPU progress bars, truncated messages).
  - Real `1–2 px` crisp pixel split dividers with hit-slop for mouse dragging (`SetSplitRatio { node_id, ratio_permille }` absolute updates; `SetPaneSizes` emitted only when cell counts change).
  - Native block headers (`●`/`○`, block ID + title + dimmed `— subtitle`, `ZOOM +N` pill, OSC 7501 / scrollback / copy-mode badge).
  - Bottom status bar (mode pill `NORMAL`/`^B`/`COPY`/`COPY SEL`/`RENAME`, session chip, attention counters, flash message, progressive hints).
- [ ] **P2.2 Mouse, selection & OSC 8 hyperlinks:** Shell hit-tests sidebar, pixel dividers (dragging smoothly in pixels → `SetSplitRatio { node_id, ratio_permille }`), and block headers, then routes content-rect pointer/wheel events in block-local pixels to the target block (`TerminalBlock` converts to cell coords for drag/double/triple-click selection via `YankSelection`, wheel scroll via `ScrollPane`, child `PaneInputEvent.Mouse` forwarding with `Shift`/`Alt` bypass, and `Ctrl+Click` opening of `WireRow.links` OSC 8 hyperlinks + regex URLs via `ShellExecuteW` after `http://`/`https://`/`file://` scheme validation).
- [ ] **P2.3 Native clipboard & OSC 52 bridge:** Write incoming `IpcResponse.Yanked` (from `YankSelection`, `YankPane`, or child OSC 52 / Kitty OSC 5522) directly to the Win32 clipboard (`OpenClipboard`/`SetClipboardData(CF_UNICODETEXT)`) with brief status-bar flash; paste from Win32 clipboard via `PaneInputEvent.Paste`.
- [ ] **P2.4 Live theme & OS appearance sync:** Load `~/.config/bmux/config.toml` (or Windows `%APPDATA%\bmux-gui\config.toml`), support `Ctrl+b T` theme cycling and `Ctrl+b r` reload, and wire `WM_SETTINGCHANGE` → `theme = "auto"` + `DWMWA_USE_IMMERSIVE_DARK_MODE` + `SetColorScheme`.
- **Exit gate:** Full parity with `bmux attach` TUI features, plus pixel-crisp native chrome, native Windows clipboard sync, and live Windows dark/light switching.

### Phase 3 — Agent-First Desktop Features
- [ ] **P3.1 OS notifications & taskbar progress (`ITaskbarList3`):**
  - Edge-trigger Windows toast notifications when an unfocused window (or background pane) transitions into OSC 7501 `Blocked` (with `kind` + `title`/`msg`), `Error`, or `Done`; clicking the notification focuses the window and sends `FocusPane`.
  - Drive Windows taskbar progress (`ITaskbarList3::SetProgressValue` / `SetProgressState`: `TBPF_NORMAL` for `Working` progress, `TBPF_PAUSED` amber for `Blocked`, `TBPF_ERROR` red for `Error`, `TBPF_NOPROGRESS` when clear) and `FlashWindowEx` when `Blocked` while unfocused.
- [ ] **P3.2 Font, DPI & interactive zoom:** Config keys `font_family`, `font_fallback`, `font_size`, `line_height`, plus `Ctrl+=`/`Ctrl+-`/`Ctrl+0` live font scaling that recomputes `(cell_w, cell_h)` and sends `SetPaneSizes`.
- [ ] **P3.3 Connection profiles & switcher:** Config-driven connection profiles (local WSL distros, SSH hosts, named sessions) with reconnect banner/button if the bridge pipe drops (daemon survives, re-attaches seamlessly).
- **Exit gate:** Background agent permission prompt in WSL2 triggers native Windows taskbar amber state + toast; clicking toast jumps straight to the blocked pane.

### Phase 4 — Throughput & Latency Optimization
- [ ] **P4.1 Row-dirty `RenderFrame` diffs (daemon + GUI):** Add optional client capability negotiation (`Attach` flag or protocol v2) so the daemon sends only changed rows `(row_idx, WireRow)` per pane instead of full screen snapshots on single-line updates.
- [ ] **P4.2 Optional compact binary framing:** Evaluate binary length-prefixed encoding alongside JSON for ultra-high-throughput bursts while keeping JSON as the default interoperable mode.
- [ ] **P4.3 Profiling & benchmarks:** Measure input-to-photon latency and 120 Hz sustained scroll throughput (`seq 1 200000`, `yes | head -n 500000`, large Claude Code diffs) directly against Windows Terminal + WSL2.
- **Exit gate:** Zero dropped interactive keystrokes under heavy PTY load, smooth 60–120 Hz rendering, and measurably lower input latency than Windows Terminal + ConPTY.

---

## 6. Verification Checklist (for Windows Implementation)
1. **Protocol smoke test (no GPU needed):** Spawn `wsl.exe -- sh -c 'export PATH="$HOME/.local/bin:$HOME/.blood/bin:$PATH"; exec bmux bridge -s gui-test'`, verify `Ping` → `Pong` (`version >= 0.1.15`), `Attach` (`native_layout: true`) → `Frame` with `layout_tree`, `SetPaneSizes` → exact 1:1 `pane.rows.len()` (zero lost header row), `PaneInput.Key` → echo in `Frame`, `SplitPane` → `Split` `layout_tree` with `node_id`, `SetSplitRatio` (including nested `[1 | 3] || [2 | 4]` outer split) → updated `ratio_permille`, `ToggleZoomPane` → `zoomed_pane` while preserving `layout_tree`, `SetColorScheme`, `Detach` → `Ok`.
2. **Co-attach test:** Attach both `bmux-gui.exe` (Windows) and `bmux attach` (Linux/WSL2) to the same session; verify both stay in sync on splits, zoom, input, and negotiated resize restore on detach.
3. **Burst backpressure test:** Run `seq 1 50000` in a pane; verify UI remains responsive, memory stays bounded, and final line `50000` renders promptly with no stale backlog.
4. **Clipboard, OSC 8 links & OSC 7501 test:** Trigger `vim` OSC 52 copy and drag-selection yank → verify Windows clipboard receives exact UTF-8 text; print an OSC 8 link (`\033]8;;https://example.com\033\\docs\033]8;;\033\\`) → verify `WireRow.links` hover underline + `Ctrl+Click` opens browser; emit OSC 7501 `blocked:permission` + `progress=68` → verify sidebar badge, progress bar, taskbar state, and notification.
5. **Input matrix test:** Verify `Ctrl+Enter`, `Shift+Enter`, `Ctrl+b T` (Shift + uppercase), `Alt+h/j/k/l`, `Alt+n`, `Alt+1..9`, bracketed paste, and CJK IME commit inside `bash`, `vim`, and Claude Code.

---

## 7. Open Decisions
- **Repository layout:** Keep `bmux-gui` as a separate repository (clean Windows-only CI/release cadence, depends on `bmux` protocol spec) vs. a Blood sub-workspace inside `bmux` (shared `protocol.blood` / `keymap.blood` / `mouse.blood` / `theme.blood` directly).
- **Platform rollout:** Ship Windows-only (`libs/ui/win` D3D12 + DirectWrite) first for fastest WSL2 daily-driver payoff vs. building Windows + Linux (`libs/gui2/linux`) in parallel from Phase 1.
- **Future dynamic UI blocks (post-MVP):** Decide later whether dynamic UI blocks live purely in `bmux-gui` (with a client-side layout overlay around `RenderFrame.layout_tree`) or are daemon-owned (extending `WireLayoutNode` with a non-terminal block leaf so agents/CLI can spawn dynamic UI blocks inside the same shared split tree alongside terminal panes, while TUI clients render a text fallback/summary).
