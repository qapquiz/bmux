# bmux — Plan & Handoff

> **Living plan.** Keep this file updated after every completed milestone or significant architectural change so any agent or developer can pick up seamlessly.

## Vision & Requirements

`bmux` is an **agent-aware, client-server terminal multiplexer** written in **Blood** (`v0.0.19+`).

### Locked Requirements
- **Architecture:** Background client-server daemon over a Unix domain socket (`$BMUX_SOCKET` -> `$XDG_RUNTIME_DIR/bmux/<session>.sock` -> `/tmp/bmux-<uid>/<session>.sock`), `0700` dir / `0600` socket, same-UID `std.os.unix_peer` verification. Auto-started on demand; sessions survive client detach.
- **Hierarchy:** `Server` -> `Workspace` (tabs) -> binary split tree of `Pane`s (each owning a `PosixPty` + `vt.Terminal`).
- **Agent awareness via OSC 7501 (Program Status Protocol):**
  - Uses `pkg/vt`'s built-in OSC 7501 parser (`vt.Event.OscExt(.ProgramStatus { .. })`) and automatic `OSC 7501 ; ?` query reply (`vt.Event.Reply`).
  - Tracks `state` (`idle`, `working`, `blocked` + `kind=permission|question|auth`, `done`, `error`, `clear`), `progress` (`0..=100`), `app`, base64-decoded `title`/`msg`, and hierarchical `id` records per pane.
  - Lifecycle: clears transient `working`/`blocked` states on OSC 133 `PromptStart` or child exit; preserves `done`/`error` until user acknowledges/focuses or clears.
  - Attention queue: prioritizes `blocked` > unacknowledged `error` > unacknowledged `done`, rotating across equal-priority panes.
  - Upward forwarding: emits aggregated OSC 7501 status sequence to the outer host terminal (when attached).
  - CLI fallback: `bmux status set` for tools that do not emit OSC 7501 natively.
- **Agent ergonomics:**
  - Every spawned pane receives `BMUX_SOCKET`, `BMUX_SESSION`, `BMUX_PANE`, `TERM=xterm-256color`, `COLORTERM=truecolor`.
  - Blocking orchestration primitive: `bmux wait [pane] --state <s1,s2> [--timeout SEC]` (exit `0` on match, `124` on timeout).
  - `--json` supported across all CLI commands.
- **UI & Keybindings (M2+):**
  - Left sidebar (workspaces + panes with live OSC 7501 badges, progress, app/msg summary) + right binary split-pane VT compositor + bottom status bar.
  - **Default prefix:** `Ctrl+b` (splits, close, detach, workspace actions).
  - **Direct `Alt` chords:** `Alt+1..9` (switch workspace), `Alt+h/j/k/l` (directional pane focus), `Alt+n` (jump to next attention pane), `Alt+b` (toggle sidebar).

---

## Architecture & Module Map

| File | Responsibility | Status |
|---|---|---|
| `package.blood` | Blood manifest (`vt`, `terminal` deps; `ffi.symbols` for POSIX PTY/process syscalls) | Done |
| `layout.blood` + `layout_tests.blood` | Pure binary split tree (`LayoutTree`), `Rect` geometry, `Divider`s, clamping resize, geometric `focus_in_direction` | Done |
| `model.blood` + `model_tests.blood` | Pure `SessionModel` (`WorkspaceMeta`, `PaneMeta`, split/close/focus/rename) | Done |
| `status.blood` + `status_tests.blood` | Pure `StatusTracker` (OSC 7501 records, hierarchical `id`, base64 decode, OSC 133/exit boundary clearing, attention queue, outer OSC 7501 formatter) | Done |
| `protocol.blood` + `protocol_tests.blood` | `@derive(std.Json)` newline-delimited IPC `IpcRequest`/`IpcResponse` + framing helpers | Done (extend in M2 for attach frames) |
| `pty_posix.blood` + `pty_posix_tests.blood` | Pure-Blood, zero-C POSIX PTY (`posix_openpt`, `ptsname_r`, `TIOCSWINSZ`, `TIOCSCTTY`, pre-fork envp/argv prep) + `spawn_detached_process` | Done |
| `daemon.blood` | Single-process `epoll` daemon multiplexing listener, IPC clients, and PTY FDs; owns live PTYs + `vt.Terminal`s; handles `PendingWait` subscriptions | Done (extend in M2 for attach clients + dynamic layout resize) |
| `client.blood` | Socket path resolution, `ipc_call`, `daemon_is_alive`, `ensure_daemon_running` | Done (extend in M2 for streaming attach connection) |
| `cli.blood` | CLI parser & human/`--json` renderer (`new`, `ls`, `ws`, `pane`, `send`, `read`, `status`, `wait`, `attention`, `kill-server`, `__daemon`) | Done (add `attach` / default attach in M2) |
| `main.blood` | Thin entrypoint wiring `Host`, `Libc`, `ProcSys`, `EpollSys`, `BmuxSys` | Done (add `terminal.HostSys`, `ExitCleanup`, `TermWakeCtlSys` in M2) |
| `demo.html` | Self-contained single-page video demo & interactive showcase (4-scene 48s timeline + live controls) | Done |
| `render.blood` *(planned M2)* | `pkg/terminal` compositor: sidebar, split-pane VT snapshot blitter, active/attention borders, cursor placement, status bar | Pending |
| `keymap.blood` *(planned M2)* | `Ctrl+b` prefix state machine + `Alt+1..9`, `Alt+h/j/k/l`, `Alt+n`, `Alt+b` router + raw key encoder for forwarding to PTY | Pending |
| `attach.blood` *(planned M2)* | TUI client event loop (host terminal raw mode + resize + streaming daemon updates + outer OSC 7501 forwarding) | Pending |

### Important Technical Notes for Next Agents
1. **Why `pty_posix.blood` instead of `pkg/pty`:** On Debian 13 arm64 (this machine), `/usr/include/aarch64-linux-gnu/asm/bitsperlong.h` symlinks into `/usr/lib/linux/uapi/arm64/...`, which Blood's external-package C include sandbox refuses. Using `extern service BmuxSys` directly avoids C compilation altogether and links cleanly.
2. **`epoll` tagging:** Use `std.os.ep_ctl(ep, op, fd, std.os.ep_entry_for(arch, events, tag))` directly rather than `std.os.ep_arm_for` (which packs 32-bit `udata` with `fd << 32`).
3. **`vt.Terminal` OSC 7501 behavior:** `pkg/vt` automatically emits `vt.Event.Reply(...)` for `OSC 7501 ; ?` queries (daemon forwards all `.Reply` bytes back to the pane PTY) and `vt.Event.OscExt(.ProgramStatus { status: .Report { state, fields }, .. })` with validated base64 `msg`/`title` (which `status.blood` base64-decodes).
4. **Blood idioms/gotchas:**
   - Dotted field interpolation in strings requires braces: `"${snap.session_name}"`, NOT `"$snap.session_name"`.
   - `f() catch { ... }` does NOT take a leading `try` (use `try f()` only when turning failures into `Result`).
   - Run `blood test` for fast inner loop; run `blood check && blood test && blood build -o ./bmux` before handoff.

---

## Milestone Roadmap

### Milestone 1 — Daemon, PTY/VT Core, OSC 7501 & CLI Control Plane [DONE]
- [x] Initialize Blood package with `vt` + `terminal` dependencies (`package.blood`, `package.lock`)
- [x] Implement & unit-test binary split-tree layout engine (`layout.blood`)
- [x] Implement & unit-test session/workspace/pane metadata model (`model.blood`)
- [x] Implement & unit-test OSC 7501 status tracker, OSC 133/exit lifecycle, attention queue, and outer OSC 7501 formatter (`status.blood`)
- [x] Implement & test pure-Blood POSIX PTY + detached daemon spawner (`pty_posix.blood`)
- [x] Implement & test framed JSON IPC protocol (`protocol.blood`)
- [x] Implement `epoll` Unix-socket daemon with PTY/VT multiplexing, UID peer check, `BMUX_*` env injection, and blocking `WaitStatus` (`daemon.blood`)
- [x] Implement CLI control plane (`new`, `ls`, `ws`, `pane`, `send`, `read`, `status`, `status set`, `wait`, `attention`, `kill-server`, `--json`) (`cli.blood`, `client.blood`)
- [x] Verify with `blood check`, `blood test` (15/15 passing), `blood build -o ./bmux`, and 8-step live E2E test suite against `./bmux`

### Milestone 2 — Attachable TUI Client (Sidebar + Splits + Status Bar) [NEXT]
- [ ] **M2.1 Attach streaming protocol (`protocol.blood`, `daemon.blood`):**
  - Add `Attach { cols: u16, rows: u16, sidebar_visible: bool }`, `ResizeClient { cols: u16, rows: u16, sidebar_visible: bool }`, `FocusDirection { dir: str }`, `FocusWorkspaceIndex { index: u64 }`, `Detach` requests.
  - Add `RenderFrame` server-push response containing: `SessionSnapshot`, computed `LayoutResult` (`PanePlacement` + `Divider`s), active cursor position/visibility, and styled cell rows for each visible pane (only re-pushed when dirty or layout/status changes!).
  - Dynamically resize live PTYs + `vt.Terminal`s to match each pane's computed `Rect` whenever the attached client resizes, splits, closes, or toggles sidebar.
- [ ] **M2.2 Keybinding router (`keymap.blood` + `keymap_tests.blood`):**
  - Pure keybinding state machine with `Ctrl+b` prefix (`%`/`|` h-split, `"`/`-` v-split, `x` close pane, `c` new workspace, `n`/`p` next/prev workspace, `d` detach, `b` toggle sidebar, `Ctrl+b` send literal `0x02`, arrow/`H`/`J`/`K`/`L` resize).
  - Direct `Alt` chords: `Alt+1..9` workspace switch, `Alt+h/j/k/l` directional focus, `Alt+n` jump-to-next-attention, `Alt+b` toggle sidebar.
  - Key-to-VT byte encoder to forward normal keystrokes/paste/arrows/Ctrl chords to the focused pane's PTY (respecting `vt.Terminal` cursor-key / bracketed-paste / Kitty keyboard modes).
- [ ] **M2.3 `pkg/terminal` compositor (`render.blood` + `render_tests.blood`):**
  - Render left sidebar (fixed width e.g. 26 cols when visible): session header, workspaces list, panes with color-coded OSC 7501 badges (`● blocked`, `✖ error`, `⠋ working 60%`, `✔ done`, `○ idle`) and truncated `app`/`msg`.
  - Blit each visible pane's styled VT cells into its clipped `Rect`, draw split dividers (highlighting focused pane and attention-needing pane borders), and position hardware cursor in the focused pane.
  - Render 1-row bottom status bar: session name, attention counter, prefix-active indicator (`^B`), and quick key hints.
  - Unit-test rendering into an offscreen `terminal.Grid` (no real TTY required!).
- [ ] **M2.4 Interactive attach client (`attach.blood`, `cli.blood`, `main.blood`):**
  - Wire `bmux` (no args) and `bmux attach` to auto-start daemon, ensure at least one workspace exists, enter raw alt-screen via `pkg/terminal` (with `std.os.ExitCleanup` for signal-safe restore), multiplex host stdin/SIGWINCH + daemon Unix socket, render frames via `terminal.Screen`, and emit outer-terminal OSC 7501 whenever `outer_osc7501` changes (emitting `state=clear` on detach!).
  - Verify with headless PTY test attaching `./bmux attach` inside a `PosixPty`, driving splits/focus/`Alt+n`/detach, and asserting clean terminal restore.

### Milestone 3 — Polish & Daily-Driver Features [PLANNED]
- [ ] Per-pane scrollback viewing & copy mode (`Ctrl+b [` -> `j/k/PgUp/PgDn/q`, search, OSC 52 clipboard yank)
- [ ] Mouse support (click sidebar workspace/pane to focus, click pane to focus, scroll wheel for scrollback, drag divider to resize)
- [ ] Multi-client attach negotiation (smallest-client or active-client viewport sizing)
- [ ] Configuration file (`~/.config/bmux/config.toml` via `pkg/toml`: custom prefix key, sidebar width/default, theme, shell, keybindings)
- [ ] Workspace rename prompt / command palette overlay + `blood lint` cleanup across all modules

---

## Verification Log

- **2026-12-23 (M1 complete):**
  - `blood check`: `ok: check`
  - `blood test`: `15 passed, 0 failed, 0 refused`
  - `blood build -o ./bmux`: `ok: built bmux.main -> ./bmux`
  - Live E2E (`new`, `BMUX_*` env vars, `pane split`, OSC 7501 `blocked:permission` base64 decode, `status set`, `attention`, blocking `wait --state done`, `OSC 7501 ; ?` reply round-trip, `kill-server`): **all 8 checks passed**.
