# bmux — Plan & Handoff

> **Living plan.** Keep this file updated after every completed milestone or significant architectural change so any agent or developer can pick up seamlessly.

## Vision & Requirements

`bmux` is an **agent-aware, client-server terminal multiplexer** written in **Blood** (`v0.0.30+`).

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
| `package.blood` | Blood manifest (`vt`, `terminal`, `toml` deps; `ffi.symbols` for POSIX PTY/process syscalls) | Done |
| `layout.blood` + `layout_tests.blood` | Pure binary split tree (`LayoutTree`), `Rect` geometry, `Divider`s, clamping resize, geometric `focus_in_direction`, multi-client `negotiate_stage_dims` | Done |
| `model.blood` + `model_tests.blood` | Pure `SessionModel` (`WorkspaceMeta` with per-workspace `zoomed_pane`, `PaneMeta`, split/close/focus/rename/zoom) | Done |
| `status.blood` + `status_tests.blood` | Pure `StatusTracker` (OSC 7501 records, hierarchical `id`, base64 decode, OSC 133/exit boundary clearing, attention queue, outer OSC 7501 formatter) | Done |
| `config.blood` + `config_tests.blood` | TOML config loader (`$BMUX_CONFIG`, XDG, `~/.config/bmux/config.toml`) for custom prefix, sidebar visibility/width, opt-in sidebar critters, mouse, theme, and default shell | Done |
| `protocol.blood` + `protocol_tests.blood` | `@derive(std.Json)` newline-delimited IPC `IpcRequest`/`IpcResponse` (including `Attach`, `ResizeClient`, `Detach`, `FocusDirection`, `FocusWorkspaceIndex`, `CycleWorkspace`, `ScrollPane`, `SearchPane`, `YankPane`, `RenderFrame`) | Done |
| `pty_posix.blood` + `pty_posix_tests.blood` | Pure-Blood, zero-C POSIX PTY (`posix_openpt`, `ptsname_r`, `TIOCSWINSZ`, `TIOCSCTTY`, pre-fork envp/argv prep) + `spawn_detached_process` | Done |
| `daemon.blood` | Single-process `epoll` daemon multiplexing listener, IPC clients, streaming attach clients, and PTY FDs; owns live PTYs + `vt.Terminal`s; multi-client negotiated PTY/VT resizing; `FrameCoalescer` latest-frame backpressure & 60 Hz burst coalescing; `PendingWait` subscriptions | Done |
| `client.blood` | Socket path resolution, `ipc_call`, `daemon_is_alive`, `ensure_daemon_running`, and `run_bridge` (`bmux bridge` bidirectional non-blocking `epoll` stdio <-> Unix socket relay) | Done |
| `skill.blood` + `skill_tests.blood` | Embedded `skills/bmux/SKILL.md` (`BMUX_SKILL_MD`), `--json` `SkillDocument` / `SkillInstallResult`, and target path resolver / installer for `bmux skill [show\|install]` | Done |
| `update.blood` + `update_tests.blood` | Self-updater (`bmux update [--check\|--force\|--version\|--dir\|--repo] [--json]`): GitHub Releases `SHA256SUMS.txt` parser, SHA-256 verification, atomic binary staging/replacement, and running daemon version check | Done |
| `web.blood` + `web_assets.blood` (+ `web_tests.blood`) + `web_assets/` | `bmux web` embedded localhost HTTP/1.1 + RFC 6455 WebSocket server (loopback-only, strict Origin, `epoll`, 256 KiB backpressure, 1:1 WS ↔ daemon IPC relay), embedded PWA assets, `/api/sessions` scanner | Done (P1.1) |
| `main.blood` | Thin entrypoint wiring `Host`, `Libc`, `ProcSys`, `EpollSys`, `ExitCleanup`, `terminal.HostSys`, `terminal.TermWakeCtlSys`, `BmuxSys` | Done |
| `demo.html` | Self-contained single-page video demo & interactive showcase (4-scene 48s timeline + live controls) | Done |
| `keymap.blood` + `keymap_tests.blood` | Configurable `Ctrl+<key>` prefix router (`%`/`|`, `"`/`-`, `x`, `c`, `n`/`p`, `d`, `b`, `z`, `a`, `,` inline rename, `[` copy/scroll/search/yank mode, `H`/`J`/`K`/`L`, arrows, literal double-prefix), direct `Alt` chords, VT key & paste encoder | Done |
| `mouse.blood` + `mouse_tests.blood` | Pure mouse router: click sidebar workspaces/panes/critters or split panes to focus, wheel scroll for scrollback, drag split dividers to resize | Done |
| `critters.blood` + `critters_tests.blood` | Pure procedural Braille sidebar critters (all 12 critters ported from `benjilx/cli-kit`, MIT): random non-repeating client-side workspace assignment (`CritterTracker`), 26-col horizontal scaling, dark/light palette adaptation, and per-workspace `Working`/`Done`/`Blocked`/`Error`/`Idle` lifecycle clocks | Done |
| `render.blood` + `render_tests.blood` | `pkg/terminal` compositor: left sidebar with OSC 7501 badges/progress/msgs and optional inline 3-row workspace critter stages, split dividers, per-pane headers (incl. scrollback offset), clipped styled VT row blitter, active cursor routing, status bar (`^B`/`^A`, `COPY`, `/search`, `RENAME`, flash) | Done |
| `attach.blood` | Interactive TUI attach loop (`terminal.Host` raw alt-screen + mouse + `ExitCleanup`, `WakeChannel.wait_host`, `terminal.Screen`, OSC 52 clipboard yank, upward outer OSC 7501 forwarding + `state=clear` on detach) | Done |
| `verify_tests.blood` | Formal `pkg/verify` model-checking (`explore`, `conform`, `liveness`) & shrinking `verify.property` tests for `SessionModel`+`LayoutTree`+zoom, `StatusTracker`, `KeyRouter`, `MouseRouter`, and streaming parsers | Done |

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

### Milestone 2 — Attachable TUI Client (Sidebar + Splits + Status Bar) [DONE]
- [x] **M2.1 Attach streaming protocol (`protocol.blood`, `layout.blood`, `daemon.blood`):**
  - Added `Attach`, `ResizeClient`, `FocusDirection`, `FocusWorkspaceIndex`, `CycleWorkspace`, `Detach`, and `RenderFrame` (`WirePaneFrame` / `WireRow` / `WireRun` / `WireBgSpan` / `WireColor`).
  - Shared `compute_workspace_area` and `pane_inner_rect` between daemon PTY/VT sizing and client compositor; dynamically resizes live PTYs + `vt.Terminal`s on attach, split, close, resize, and sidebar toggle.
- [x] **M2.2 Keybinding router (`keymap.blood` + `keymap_tests.blood`):**
  - `Ctrl+b` prefix (`%`/`|`, `"`/`-`, `x`, `c`, `n`/`p`, `d`, `b`, `a`, `1..9`, arrows, `H`/`J`/`K`/`L`, double `Ctrl+b` literal `0x02`).
  - Direct `Alt` chords (`Alt+1..9`, `Alt+h/j/k/l`, `Alt+n`, `Alt+b`) + full VT key/arrow/F-key/Ctrl/paste encoder.
- [x] **M2.3 `pkg/terminal` compositor (`render.blood` + `render_tests.blood`):**
  - Left sidebar (session header, workspaces, panes with OSC 7501 badges, progress, truncated message), split dividers, 1-row pane headers with active/blocked/error tints, clipped VT styled row blitter, active cursor routing, bottom status bar with `^B` indicator & attention counts.
  - Verified with offscreen `terminal.Grid` unit tests.
- [x] **M2.4 Interactive attach client (`attach.blood`, `cli.blood`, `main.blood`):**
  - Wired `bmux` (no args) and `bmux attach [--no-sidebar]` with `terminal.Host` raw alt-screen + `ExitCleanup`, `WakeChannel.wait_host` multiplexing host TTY + SIGWINCH + daemon Unix socket, `terminal.Screen` diff rendering, and upward outer OSC 7501 forwarding (emitting `state=clear` on detach).
  - Verified with 8-step live interactive PTY E2E test (`attach`, typing, `Ctrl+b %`, live OSC 7501 badge + outer forwarding, `Alt+n`, `Alt+b`, `Ctrl+b d` clean detach with surviving daemon/panes, `kill-server`).

### Milestone 3 — Polish & Daily-Driver Features [DONE]
- [x] Per-pane scrollback viewing & copy mode (`Ctrl+b [` -> `j/k/PgUp/PgDn/g/G/q`, `/search` via `vt.search_find_all_icase`, `y` OSC 52 clipboard yank via `terminal.clip_seq`)
- [x] Mouse support (`mouse.blood`: click sidebar workspaces/panes or split panes to focus, scroll wheel for scrollback, drag split dividers to resize)
- [x] Multi-client attach negotiation (`negotiate_stage_dims` smallest-client sizing across attached clients, auto-restoring on detach/disconnect)
- [x] Configuration file (`config.blood`: `~/.config/bmux/config.toml` / `$BMUX_CONFIG` via `pkg/toml` for custom prefix key, sidebar visibility/width, mouse, theme, and default shell)
- [x] Inline workspace rename prompt (`Ctrl+b ,`) + `blood lint` warning cleanup across all `bmux` modules

### Milestone 4 — Theme System [DONE]
- [x] **M4.1 Semantic palette & built-in presets (`theme.blood` + `theme_tests.blood`):** `ThemePalette` tokens, `#RRGGBB`/`#RGB`/`ansi:N`/`palette:N`/`default` color parser, 9 built-in presets (`dark`, `light`, `ansi`, `tokyo-night`, `catppuccin-mocha`, `catppuccin-latte`, `gruvbox-dark`, `nord`, `dracula`), TOML override merging.
- [x] **M4.2 Themed compositor (`render.blood` + `render_tests.blood`):** Replaced all hardcoded RGB values with `ThemePalette` across sidebar, dividers, pane headers, agent badges, selection highlight, copy cursor, and status bar.
- [x] **M4.3 Theme configuration (`config.blood` + `config_tests.blood`):** Added `theme = "<preset>|auto|<custom>"`, `theme_dark`, `theme_light`, `[theme]`/`[colors]` per-token overrides, and `~/.config/bmux/themes/<name>.toml` custom theme loader.
- [x] **M4.4 Live switching & child sync (`attach.blood`, `keymap.blood`, `protocol.blood`, `daemon.blood`, `cli.blood`):** Live `Event.Background` auto light/dark switching, `Ctrl+b r` live config/theme reload, `Ctrl+b T` interactive preset cycling, `bmux theme list [--json]` CLI, and `vt.Terminal.set_color_scheme` + DEC 2031 (`CSI ? 997 ; 1/2 n`) propagation to child panes.
- [x] **M4.5 Docs & verification:** Updated `README.md`, `PLAN.md`, `.github/workflows/release.yml` lint list; verified `blood check`, `blood test` (34/34), zero-warning `blood lint`, `blood build`, and live PTY E2E.

### Milestone 5 — TUI Visual Polish (`demo.html` Aesthetic) [DONE]
- [x] **M5.1 Shared sidebar row model (`render.blood` + `mouse.blood`):**
  - Extracted pure `SidebarRow` / `build_sidebar_rows(frame, main_h)` layout helper shared by `render_sidebar` and `hit_sidebar` so mouse click targets stay strictly synchronized with header separators, workspace gaps, and progress bars.
- [x] **M5.2 Upgraded sidebar hierarchy, cards & Unicode badges (`render.blood`):**
  - Header with bold `bmux` + right-aligned session & pane count (`default · 2p`), and subtle horizontal separator (`─`).
  - 1-row breathing space between workspaces, muted workspace index, `▾`/`▸` active/inactive markers, and right-aligned attention indicator (`◆`) when a background workspace has a `blocked`/`error` pane.
  - Pane cards with column-0 accent bar (`▎` in `accent` / amber / red), tinted row backgrounds for `blocked` & `error` states, 10-frame braille spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`) + crisp Unicode status icons (`⠋ run`/`⠋ 68%`, `◆ perm`/`◆ ask`/`◆ auth`, `✕ err`, `✓ done`, `· idle`), inline progress bar (`━━━━━─── 68%`) when `status.progress` is present, and clean ellipsis (`…`) truncation on long titles/messages.
- [x] **M5.3 Pane headers & status bar polish (`render.blood`):**
  - Pane headers with active/inactive indicator dot (`●`/`○`), clean title + dimmed `— msg` with `…` truncation, right-aligned colored status badge / copy-mode pill, and clean box-drawing divider intersections (`├`/`┤`/`┬`/`┴`/`┼`) where splits and the sidebar border meet.
  - Status bar with distinct mode pill (`NORMAL`, `^B`, `COPY`, `COPY SEL`, `RENAME`), `bmux:<session>` chip, icon-prefixed attention summary (`◆ N blocked`, `✕ N error`, `⠋ N working`, `✓ all clear`), and keycap-styled right hints that progressively drop lower-priority items on narrow terminals.
- [x] **M5.4 Align default `dark` / `light` themes with `demo.html` (`theme.blood`):**
  - Tuned `ThemePalette.dark()` and `ThemePalette.light()` to match `demo.html`'s navy-slate & crisp light palette (`#18202e` sidebar, `#223048` active pane header, `#7aa2f7` accent, `#4bc2c5` working, `#f0a830` blocked, `#56c288` done, `#e85d6b` error, `#0d121b` status bar) out of the box.
- [x] **M5.5 Tests & verification (`render_tests.blood`, `mouse_tests.blood`, `theme_tests.blood`):**
  - Updated and extended unit tests for shared sidebar layout, click hit-testing (header/gaps/progress/footer), Unicode badges, 10-frame braille spinner, progress bars, ellipsis truncation, split intersections, progressive status hints, and updated default palettes; verified `blood check`, `blood test` (38/38), `blood lint --dead` (0 warnings, 0 dead), `blood build -o ./bmux`, and live PTY render smoke test at `120x28` and `64x18`.

### Milestone 6 — Localhost PWA Desktop Client (`bmux web`) [IN PROGRESS]
- Installable desktop PWA frontend served directly by `bmux web` (embedded localhost HTTP/1.1 + RFC 6455 WebSocket server inside `bmux`), bridging WebSocket JSON frames 1:1 to the headless `bmux` daemon over its Unix domain socket (WSL2 forwards `localhost:<port>` automatically to Windows Edge/Chrome; remote Linux uses `ssh -L`), skipping ConPTY with zero Windows build toolchain while sharing live sessions with TUI/SSH clients. Uses a block-based workspace model where **`Terminal` is one `BlockKind`** (the only block type implemented initially, keeping the shell/layout/chrome cleanly extensible for future dynamic UI blocks).
- [x] **Phase 0 [DONE]:** `bmux bridge` non-blocking stdio-to-socket relay + `FrameCoalescer` streaming backpressure (`v0.1.10`) + native-layout protocol (`Attach { native_layout: true }`, `RenderFrame.layout_tree` with split `node_id`, `SetPaneSizes`, `SetSplitRatio`, and per-pane TUI/GUI size negotiation).
- [x] **Phase 1.1 [DONE] `bmux web` server (`v0.1.24`):** `bmux web [-s NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]` — self-contained HTTP/1.1 + RFC 6455 on `std.os.tcp_listen_with` + `epoll` (zero new deps; SHA-1+base64 handshake): embedded `web_assets/` PWA shell smoke page + manifest + service worker + icon, `/api/sessions` sorted socket scan, `/ws` strict exact-Origin upgrade guard (403 fail-closed), `?session=` override, auto-daemon start, 256 KiB per-direction backpressure, fragmentation assembly, 4 MiB cap (close `1009`), `PING`/`PONG`/`CLOSE`, graceful close draining (no RST mid-send), `X-Bmux-Version` header. 23 unit tests + 25-check live WS E2E + 50k-line burst (4 frames) + two-client co-attach.
- [ ] **Phases 1.2–4 [NEXT]:** installable PWA shell + `Block`/`TerminalBlock` renderer (`index.html`, dirty-row Canvas 2D, `KeyRouter` + IME), native-feel chrome/mouse/clipboard/theme sync, agent-first Web Notifications & taskbar badge + multi-session switcher, and row-dirty diff / optional WebGL2-WebGPU throughput optimization.
- **Standalone plan & verified wire protocol spec:** see [`docs/bmux-gui-plan.md`](docs/bmux-gui-plan.md).

### Milestone 7 — Agent Orchestration v2 & Fleet Supervision UX [DONE]
- **Orchestration v2:**
  - [x] Multi-pane & race-free `bmux wait` (`--panes`, `--ws`, `--any`, `--all`, `--after-seq`, `--change`, `--exit`, `--idle`/`--idle-ms`, `--match`, `--prompt`) with `PaneStatusSummary.seq`
  - [x] Streaming daemon event feed (`SubscribeEvents` / `bmux events [--json] [--pane] [--ws] [--type] [--count]`)
  - [x] Richer `bmux send` (`--key <KEY>`, `--paste`, `--stdin`, `--force` + `Blocked` permission/auth cross-pane send guardrail)
  - [x] Token-efficient `bmux read` (`--since-line`, `--trim`, `--last-command` via OSC 133 marks, returned `start_line`/`next_line`/`truncated`/`alive`/`exit_code`/`status`) + CLI `bmux search`
- **Agent Lineage, Metadata & Fleet UX:**
  - [x] Pane lineage (`parent_pane_id`, `BMUX_PARENT_PANE`, `BMUX_WORKSPACE`), pane names (`--pane-name` / `bmux pane rename`, targetable by name or ID across CLI), tags (`--tag k=v`, `bmux pane tag`, `bmux ls --tag/--children-of/--state`), custom `--env K=V`, `bmux pane respawn`, `bmux status ack`, and pane/status timestamps (`created_at_ms`, `last_output_ms`, `idle_ms`, `status_age_ms`)
  - [x] TUI fleet polish: `pane_display_name` honoring `name` & `status.title`, elapsed durations (`45s`/`2m`), hierarchical sub-record `+N` badge, exited-pane `exit N` badge, child pane indentation (`└ `), scrollable sidebar with `▲`/`▼` indicators & wheel scroll, interactive **Attention Triage Overlay (`Ctrl+b A`)**, active-pane keypress auto-ack, plus `PosixPty` shell/pgrp cleanup fixes

### Backlog — Zero-Config Awareness for Non-OSC-7501 Tools & Agents
- [ ] Synthesize `Done`/`Error` on `--cmd` pane exit (so `bmux wait` works for plain commands without OSC 7501)
- [ ] Full OSC 133 `C` (`CommandExecuted`) / `D` (`CommandEnd`) automatic shell status lifecycle
- [ ] Fallback terminal protocol translation: OSC 9;4 progress, OSC 9 / OSC 99 / OSC 777 notifications, and BEL (`\x07`)
- [ ] Built-in agent hook shims/templates (`bmux hook claude|codex|...`) and host desktop notifications (`notify_cmd` / OSC 99)

---

## Verification Log

- **2026-12-23 (M1 complete):**
  - `blood check`: `ok: check`
  - `blood test`: `15 passed, 0 failed, 0 refused`
  - `blood build -o ./bmux`: `ok: built bmux.main -> ./bmux`
  - Live E2E (`new`, `BMUX_*` env vars, `pane split`, OSC 7501 `blocked:permission` base64 decode, `status set`, `attention`, blocking `wait --state done`, `OSC 7501 ; ?` reply round-trip, `kill-server`): **all 8 checks passed**.
- **2026-12-23 (M2 complete):**
  - `blood check`: `ok: check`
  - `blood test`: `19 passed, 0 failed, 0 refused` (added `keymap_tests.blood` + `render_tests.blood`)
  - `blood build -o ./bmux`: `ok: built bmux.main -> ./bmux`
  - Live interactive PTY E2E (`bmux attach` in 100x28 PTY: boot render, live typing, `Ctrl+b %` split, OSC 7501 badge + outer-terminal forwarding, `Alt+n` attention jump, `Alt+b` sidebar toggle, `Ctrl+b d` clean detach + outer `state=clear` + surviving daemon, `kill-server`): **all 8 checks passed**, plus M1 8-step regression suite **passed**.
- **2026-12-23 (M3 complete):**
  - `blood check`: `ok: check`
  - `blood test`: `26 passed, 0 failed, 0 refused` (added `mouse_tests.blood`, `config_tests.blood`, copy/rename `keymap_tests`, multi-client `layout_tests`)
  - `blood lint`: zero warnings across all `bmux` source modules
  - `blood build -o ./bmux`: `ok: built bmux.main -> ./bmux`
  - Live interactive PTY E2E (`e2e_m3.py` custom TOML `ctrl-a` prefix, `Ctrl+a ,` inline rename, `Ctrl+a [` copy mode + scrollback + OSC 52 yank, SGR mouse focus, multi-client `110x28`+`80x20` viewport negotiation & restore, plus full M2 & M1 regression suites): **all passed**.
- **2026-12-24 (Child-pane mouse & alt-screen wheel forwarding):**
  - Added `WirePaneFrame.mouse_tracking` / `alt_screen` and `IpcRequest.PaneMouse` so `bmux` forwards mouse wheel and pointer events (with pane-inner-local coordinates) to mouse-tracking / alternate-screen TUI apps (e.g., Claude Code, vim, htop, less) via `vt.Terminal.encode_mouse`, while keeping `Shift+wheel` and `Ctrl+b [` copy mode bound to `bmux` scrollback.
  - `blood check`, `blood test` (`28 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (SGR mouse wheel/click forwarding + alt-screen arrow fallback): **all passed**.
- **2026-12-24 (Pane-aware drag-to-select & OSC 52 copy):**
  - Added `PaneSelection` in `mouse.blood` (left-click + drag, double-click word, triple-click line, clamped strictly inside the starting pane; `Alt`+drag or `Ctrl+b [` copy mode bypasses mouse-tracking apps like Claude Code), live selection highlighting in `render.blood`, and `IpcRequest.YankSelection` backed by `vt.selection_extract_text` in `daemon.blood` (supporting primary, scrollback, and alternate screens).
  - `blood check`, `blood test` (`29 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (drag-select `"BETA"` + double-click `"GAMMA"` → OSC 52 clipboard): **all passed**.
- **2026-12-24 (Visible copy-mode cursor & keyboard visual selection):**
  - Added `CopyCursor` (`mouse.blood` + `keymap.blood` + `render.blood` + `attach.blood` + `daemon.blood`) with a high-contrast amber block cursor (even when child apps like Claude Code hide the PTY cursor), cyan active-pane copy header (`[COPY L<row>:C<col> · <off>/<total>]`), status-bar position (`COPY p<id> L<row>:C<col>` / `COPY SEL`), `hjkl`/arrow movement with edge auto-scroll, `0`/`$`/`H`/`M`/`L` jumps, `v`/`Space` char & `V` line visual selection across scrollback (`anchor_scroll_offset`), and `y`/`Enter` OSC 52 copy.
  - `blood check`, `blood test` (`30 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (hidden-cursor pane → `Ctrl+b [` → `H j 7l v 5l y` → OSC 52 `"TARGET"`): **all passed**.
- **2026-12-24 (M4 — Theme System complete):**
  - Added `theme.blood` + `theme_tests.blood` (9 built-in presets + `auto` + hex/ANSI parser + TOML override merging), fully themed `render.blood`, extended `config.blood` (`theme`, `theme_dark`, `theme_light`, `[colors]`/`[theme]` overrides, `~/.config/bmux/themes/<name>.toml`), added `Ctrl+b r` live reload, `Ctrl+b T` theme cycling, `bmux theme list [--json]`, live `Event.Background` switching, and `SetColorScheme` DEC 2031 child pane sync.
  - `blood check`, `blood test` (`34 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (`bmux theme list`, `Ctrl+b T`, `Ctrl+b r`, DEC 2031 `\x1b[?997;2n`/`\x1b[?997;1n` child delivery): **all passed**.
- **2026-12-24 (Per-pane Kitty keyboard, `modifyOtherKeys`, bracketed paste, and focus forwarding):**
  - Replaced client-side legacy `encode_key_bytes` with `PaneInputEvent.{Key, Paste, Focus, Mouse}` encoded inside the daemon via `vt.Terminal.encode_key(..., .Both)`, `encode_paste`, and `encode_focus`, preserving `Ctrl+Enter` / `Shift+Enter` / `Alt+Enter`, DECCKM `app_cursor`, Kitty keyboard flags (`CSI > ... u`), xterm `modifyOtherKeys` (`CSI > 4 ; m m`), bracketed paste (`?2004h`), and focus events (`?1004h`).
  - `blood check`, `blood test` (`34 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (`\x1b[?0u`, `\x1b[13;5u`, `\x1b[13;2u`, `\x1b[13;3u`, `\x1b[27;5;13~`, `\x1b[200~...\x1b[201~`, `\x1b[I`): **all passed**.
- **2026-12-24 (Child OSC 52/5522 passthrough, outer mux DCS wrapping, and local clipboard sync):**
  - Added `clipboard.blood` + `clipboard_tests.blood` (`Osc52Scanner` streaming BEL/ST OSC 52 parser for child PTYs, Kitty OSC 5522 write forwarding, `format_copy_preview`, and detached `copy_to_local_clipboard` supporting `clipboard_cmd`, `wl-copy`, `xclip`, `xsel`, `pbcopy`), switched `attach.blood` from `clip_seq` to `clip_seq_for(text, host_caps.mux)` for `tmux`/`screen` DCS passthrough, and added `clipboard_cmd` to `config.blood`.
  - `blood check`, `blood test` (`36 passed, 0 failed`), `blood lint` (`0 warnings`), `blood build -o ./bmux`, and live PTY E2E (`vim` OSC 52 passthrough, `tmux` DCS wrapping, double-click `"WORD123"` + local `clipboard_cmd`): **all passed**.
- **2026-12-24 (Blood `v0.0.22` toolchain & lockfile upgrade):**
  - Updated local Blood toolchain and bundled skill from `0.0.19` to `0.0.22`, ran `blood pkg update`, bumped `BLOOD_VERSION` to `0.0.22` in `.github/workflows/release.yml`, and updated `is .Some(...)` copy-cursor mutations in `attach.blood` for `v0.0.22`'s `cannot_mutate_immutable_borrow` check.
  - `blood check`, `blood test` (`36 passed, 0 failed`), `blood lint` (`0 warnings/errors` across `bmux` source modules), and `blood build -o ./bmux`: **all passed**.
- **2026-12-24 (Whole-project simplification pass):**
  - Removed **1,530 net lines** across 20 `.blood` files (`+1,348 / -2,878`): eliminated dead/single-use helpers (`LayoutTree.empty`, `compute_workspace_area`, `BmuxConfig.parse_toml`, `ascii_lower_str`, `push_utf8_scalar`, `find_pane_rect`, `hit_pane_at`, etc.), deduplicated IPC/pane/focus/config/theme/prompt/selection paths, replaced manual loops/clamps/UTF-8/framing code with Blood stdlib primitives, and merged the redundant `MemFs` test in `config_tests.blood`.
  - `blood check`, `blood test` (`35 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 test-only exports`), `blood build -o ./bmux`, and live CLI/daemon E2E smoke test: **all passed**.
- **2026-12-24 (`--version` CLI & copy-mode Vim word/line motions):**
  - Added `bmux --version` / `-V` / `version` (with `--json` support and CI version-sync check against `package.blood`).
  - Added Vim copy-mode motions in `mouse.blood` + `keymap.blood` + `attach.blood`: `w`/`e`/`b` (3-class word/punct/blank), `W`/`E`/`B` (whitespace WORDs), `^` (first non-blank), and `$` (last non-blank character on line, instead of far viewport edge), with cross-line wrapping and viewport-edge scrollback.
  - `blood check`, `blood test` (`36 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and live PTY E2E (`H^wwvey` → `"beta"`, `H$bv$y` → `"omega"`): **all passed**.
- **2026-12-24 (`Ctrl+Enter` / raw LF newline fix for Windows Terminal + Claude Code):**
  - Preserved raw `0x0A` (`\n`, sent by Windows Terminal for `Ctrl+Enter` and universal `Ctrl+J`) in `attach.blood` instead of letting `pkg/terminal` collapse `0x0A` into `KEY_ENTER` (`\r`), flushed `host.show(mut screen, 0u64)` immediately when `screen.modes.want != 0` so Kitty mode push isn't delayed, and added `encode_pane_key` in `keymap.blood` for legacy `Ctrl+Enter` → `\n` and `modifyOtherKeys=1` modified Enter.
  - `blood check`, `blood test` (`36 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and live PTY E2E across `none`/`mok1`/`mok2`/`kitty` child modes: **all passed**.
- **2026-12-24 (M5 — TUI Visual Polish / `demo.html` Aesthetic complete):**
  - Aligned default `ThemePalette.dark()` and `ThemePalette.light()` with `demo.html` tokens (`theme.blood`, `theme_tests.blood`).
  - Shared `SidebarRow` / `build_sidebar_rows` layout model between `render_sidebar` and `hit_sidebar` (`render.blood`, `mouse.blood`, `mouse_tests.blood`).
  - Upgraded sidebar cards (`▎` accent bar, `blocked`/`error` tinted backgrounds, 10-frame braille spinner `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, Unicode status badges, `━━━━━─── 68%` inline progress bars, `…` truncation, `▾`/`▸` workspaces with background `◆` attention dot, pinned footer), pane headers (`●`/`○`, dimmed `— msg`, copy pill), box-drawing split intersections (`├`/`┤`/`┬`/`┴`/`┼`), and status bar (`NORMAL`/`^B`/`COPY`/`COPY SEL`/`RENAME` pills, session chip, icon-prefixed attention counts, progressive keycap hints).
  - `blood check`, `blood test` (`38 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`, `0 test-only exports`), `blood build -o ./bmux`, and live PTY render smoke test at `120x28` and `64x18`: **all passed**.
- **2026-12-25 (OSC 7 split CWD inheritance & OSC 2 outer terminal title):**
  - Added `parse_osc_cwd` and `SessionModel.pane_cwd` in `model.blood` (decoding `OSC 7` `file://host/path` percent-encoded URIs as well as `OSC 9;9` and `OSC 1337 CurrentDir` paths, rejecting malformed/control payloads) and wired `daemon.blood` so `SplitPane` and `CreateWorkspace` inherit the target/active pane's tracked CWD whenever `cwd` is omitted.
  - Added `format_outer_title` in `render.blood` and wired `attach.blood` to push the host title stack (`CSI 22;2t`), emit sanitized `OSC 2` window/tab titles via `terminal.write_title` (showing active pane, session, and `◆`/`✕` attention counts), and restore the host title on detach (`CSI 23;2t`).
  - `blood check`, `blood test` (`40 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and 6-check live PTY E2E (`OSC 7` `%20` decode, split + new-workspace CWD inheritance, `CSI 22;2t`, `OSC 2` initial & `◆ 1` blocked update, `CSI 23;2t` restore on detach): **all passed**.
- **2026-12-25 (Blood `v0.0.23` toolchain & lockfile upgrade):**
  - Updated local Blood toolchain (`0.0.22` → `0.0.23`), ran `blood pkg update` (`ansi`, `terminal`, `toml`, `ui.tokens`, `vt` → `f3fc22cb0bea`), bumped `BLOOD_VERSION` to `0.0.23` and CI package cache path to `~/.cache/blood/v1/pkgs` in `.github/workflows/release.yml`, and updated version references in `README.md` and `PLAN.md`.
  - `blood check`, `blood test` (`40 passed, 0 failed`), `blood lint` (`0 warnings/errors` across all 16 `bmux` source modules), and `blood build -o ./bmux`: **all passed**.
- **2026-12-27 (Blood `v0.0.25` toolchain & lockfile upgrade):**
  - Upgraded to Blood `0.0.25`, ran `blood pkg update` (`ansi`, `terminal`, `toml`, `ui.tokens`, `vt` → `427981f4d5a5`), verified `blood rewrite --to 0.0.25 --from 0.0.23` required no source migrations, bumped `BLOOD_VERSION` to `0.0.25` in `.github/workflows/release.yml`, and updated version references in `README.md` and `PLAN.md`.
  - `blood check`, `blood test` (`40 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead` across all 16 `bmux` source modules), and `blood build -o ./bmux`: **all passed**.
- **2026-12-27 (Remove duplicate sidebar shortcut footer):**
  - Removed the redundant pinned shortcut footer from `render_sidebar` / `SidebarRow` / `build_sidebar_rows` and folded `^b %/" split` into the bottom status bar's progressive right-aligned hints so shortcuts live in one place and the sidebar has 3 extra rows for workspaces/panes.
- **2026-12-29 (Pane zoom `Ctrl+b z` & `bmux pane zoom`):**
  - Added per-workspace `zoomed_pane: Option<u64>` and `WorkspaceMeta.compute_layout` in `model.blood` (no-op on single-pane workspaces; auto-unzooms on split, close, resize, directional focus, or focusing a different pane in the same workspace; preserves zoom per workspace when switching workspaces).
  - Added `IpcRequest.ToggleZoomPane` / `IpcResponse.Zoomed` (`protocol.blood`), `KeyCommand.ToggleZoom` (`Ctrl+b z` in `keymap.blood`), daemon layout/PTY resize handling (`daemon.blood`), single-pane flash feedback (`attach.blood`), `bmux pane zoom [PANE_ID]` CLI (`cli.blood`), mid-drag divider guard (`mouse.blood`), and `ZOOM +N` / `Z` indicators across the zoomed pane header, sidebar, and status bar (`render.blood`).
  - Verified with `blood check`, `blood test` (`43 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and live PTY E2E confirming `Ctrl+b z` toggles zoom, resizes PTY/VT to full stage, and restores split dimensions on unzoom/auto-unzoom.
- **2026-12-29 (Blood `v0.0.26` toolchain & lockfile upgrade):**
  - Upgraded to Blood `0.0.26`, ran `blood pkg update` (`ansi`, `terminal`, `toml`, `ui.tokens`, `vt` → `5e39bf1df33b`), declared explicit `ui.tokens` dependency in `package.blood` for `v0.0.26`'s undeclared-dep check (`#8925`), verified `blood rewrite --to 0.0.26 --from 0.0.25` required no source migrations, bumped `BLOOD_VERSION` to `0.0.26` in `.github/workflows/release.yml`, and updated version references in `README.md` and `PLAN.md`.
  - `blood check`, `blood test` (`44 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead` across all 16 `bmux` source modules), and `blood build -o ./bmux`: **all passed**.
- **2026-12-29 (Formal `pkg/verify` model checking, mutation gates, and multi-record status fix):**
  - Added `verify` under `test_deps` in `package.blood` (zero production binary overhead) and created `verify_tests.blood` with 11 formal verification tests:
    - Exhaustive `explore` + `conform` over `SessionModel` + `LayoutTree` + pane zoom (disjoint/exact-coverage rect geometry, active pane validity, workspace/pane bijectivity) plus 30-step `verify.property` stress test.
    - Exhaustive `explore` + `conform` over single-record and 3-slot hierarchical multi-record `StatusTracker` (`""`, `"build"`, `"build/test"`) plus `liveness` proof that attention rotation is starvation-free (`[]<>FocusedP1 && []<>FocusedP2`).
    - Exhaustive `explore` + `conform` over `KeyRouter` (mode exclusivity, Kitty standalone modifier/lock invariance, shifted lowercase normalization) plus `liveness` proof that `Escape` returns to Normal mode from every reachable modal state.
    - Exhaustive `explore` + `conform` over `MouseRouter` (drag/selection exclusivity, mid-drag zoom divider guard, strict pane clamping).
    - Shrinking `verify.property` tests for `CopyCursor` (scrollback shifts, all 12 Vim/line/viewport motions, offscreen visual anchor rendering), `take_line_frame`, and `Osc52Scanner` (BEL & ST).
    - Fail-first mutation checks (`verify.breaks` + `verify.assert_all_break`) proving zoom, liveness, and Kitty conformance specs catch planted bugs.
  - **Bug caught & fixed in `status.blood`:** `bmux.status.hier.conform` exposed that `StatusTracker.summarize_pane` ranked records by raw `AgentState.rank()`, allowing an acknowledged `Error` to mask live `Working` (emitting `state=clear` to the outer terminal) or resurrect a false error alert when a sibling record reached unacknowledged `Done`. Replaced with `record_display_rank(state, acknowledged)` (`Blocked > unacked Error > Working > unacked Done > acked Error > acked Done > Idle`).
- **2026-12-29 (`crimson` built-in theme with `#C7313A` accent):**
  - Added `ThemePalette.crimson()` (aliased as `blood`) with `#C7313A` primary accent, dark obsidian-plum surfaces, high-contrast `#FAF5F5` badge ink on crimson/jewel-toned pills, and distinct semantic agent state colors; wired into `builtin_theme_names()`, `ThemePalette.by_name()`, `theme_tests.blood`, and `README.md`.
- **2026-12-29 (Phase 0 external/GUI attach support — `bmux bridge` & `FrameCoalescer`):**
  - Added `bmux bridge [-s|--session NAME] [--socket PATH]` (`client.blood`, `cli.blood`) auto-starting the daemon if needed and relaying raw bytes bidirectionally between `stdin`/`stdout` and the daemon Unix socket via non-blocking `epoll` with partial-write buffering, `256 KiB` backpressure high-water marks, clean half-close (`shutdown_write`) on `stdin` EOF, and strictly protocol-clean `stdout` (diagnostics on `stderr` only).
  - Added pure `FrameCoalescer` in `daemon.blood`: enforces at-most-one in-flight `RenderFrame` per attached client (`out_buf.len() == 0`), pushes interactive/urgent UI changes immediately with 0 ms lag, paces continuous PTY bursts to ~60 Hz (`16 ms`) with tightened `epoll_wait` timeouts, and handles graceful client write-side half-close without dropping pending replies.
  - Added unit tests in `protocol_tests.blood` (`FrameCoalescer` + `parse_cli_args`) and verified with `blood check`, `blood test` (`57 passed, 0 failed`), `blood lint --dead`, `blood build -o ./bmux`, and a live headless raw-pipe E2E test (`Ping`, `Attach`, bursty `seq 1 50000` coalescing, `Detach`/EOF shutdown).
- **2026-12-29 (DECSCUSR cursor shape forwarding `CSI Ps SP q`):**
  - Added `WirePaneFrame.cursor_shape: u8 = 0u8` (`protocol.blood`, `docs/bmux-gui-plan.md`), `encode_vt_cursor_shape` (`daemon.blood`) mapping `vt.CursorShape` + `blink` to DECSCUSR `1..=6` without flickering on transient cursor hides, and `desired_cursor_shape` + `host.set_cursor_shape` sync (`attach.blood`) that tracks the active pane's cursor shape (e.g., Neovim/bvim Insert bar / Replace underline / Normal block) and resets to `.Default` (`CSI 0 SP q`) in copy mode, search/rename prompts, pane switches, and on detach.
  - Added unit tests in `protocol_tests.blood` and `render_tests.blood`; verified with `blood check`, `blood test` (`59 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and a 7-step live PTY E2E test (`CSI 6 SP q` bar, `CSI 4 SP q` underline, copy-mode reset/restore, split/pane-switch switching, and detach reset).
- **2026-12-30 (Native-GUI layout architecture: `layout_tree`, `native_layout`, `SetPaneSizes`):**
  - Added recursive `WireLayoutNode` + `RenderFrame.layout_tree: Option<WireLayoutNode> = .None` (`protocol.blood`, `layout.blood`), `native_layout: bool = false` on `Attach`/`ResizeClient`, and `IpcRequest.SetPaneSizes { sizes: Vec<PaneSizeSpec> }` so `bmux` daemon owns the split-tree topology while `bmux-gui` owns pixel layout (arbitrary pixel headers or `0 px` headerless panes, `1–2 px` pixel dividers, exact 1:1 per-pane cell sizing).
  - Added pure `negotiate_pane_dims` (`layout.blood`) and updated `daemon.blood` per-pane multi-client sizing negotiation (TUI-only unchanged, GUI-only exact 1:1 `SetPaneSizes`, TUI+GUI simultaneous `min` per pane, automatic cleanup on close/detach/EOF).
  - Added unit tests (`layout_tests.blood`, `protocol_tests.blood`), updated `docs/bmux-gui-plan.md` with live-captured wire examples, and verified with `blood check`, `blood test` (`62 passed, 0 failed`), `blood lint --dead` (`0 warnings`, `0 dead`), `blood build -o ./bmux`, and a 7-step live `./bmux bridge` E2E test (including simultaneous TUI + GUI co-attach negotiation & detach restore).
- **2026-12-30 (`Pong.version` handshake, OSC 8 `WireRow.links`, & GUI plan gap closure):**
  - Added `Pong.version: str = ""` (reusing `pub const BMUX_VERSION`) and zero-overhead `@std.Json(omit_empty) links: Vec<WireLinkSpan> = []` on `WireRow` (`protocol.blood`, `daemon.blood`, `cli.blood`, `protocol_tests.blood`) so `bmux-gui` can verify daemon capabilities on connect and support `Ctrl+Click` OSC 8 hyperlinks with zero wire overhead on plain rows.
  - Closed remaining implementation gaps in `docs/bmux-gui-plan.md`: safe non-login WSL2/SSH `PATH` spawn commands, terminal default + ANSI-16 + xterm-256 palettes, complete `KeyRouter` shortcut table + Windows `WM_SYSKEYDOWN`/`AltGr` rules, fractional DPI cell snapping, box-drawing/braille rendering, cursor blink/unfocused rules, precision touchpad wheel accumulation, reconnect state machine, multi-session discovery, and shared-split dynamic block decisions.
- **2026-12-30 (Blood `v0.0.28` toolchain & lockfile upgrade):**
  - Upgraded to Blood `0.0.28`, ran `blood pkg update` (`ansi`, `terminal`, `toml`, `ui.tokens`, `verify`, `vt` → `c3b7430d145e`), reviewed `blood rewrite --to 0.0.28 --from 0.0.26` notes, and removed the now-obsolete `raw_lf` workaround in `attach.blood` (since `pkg/terminal` `0.0.27+` decodes legacy LF `0x0A` as `Event.Key ('j', MOD_CTRL)` instead of `KEY_ENTER`).
  - Bumped `BLOOD_VERSION` to `0.0.28` in `.github/workflows/release.yml` and updated version references in `README.md`, `PLAN.md`, and `docs/bmux-gui-plan.md`.
  - `blood check`, `blood test` (`62 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead` across all 16 `bmux` source modules), and `blood build -o ./bmux`: **all passed**.
- **2026-12-30 (Direct split-ratio control: `WireLayoutNode.Split.node_id` + `SetSplitRatio`, `v0.1.15`):**
  - Exposed each split's `LayoutTree` node index as `node_id: u64` on `WireLayoutNode.Split` (`protocol.blood`, `layout.blood`), added `LayoutTree.set_split_ratio`, `SessionModel.set_split_ratio`, and `IpcRequest.SetSplitRatio { node_id, ratio_permille }` (`daemon.blood`) clamping to `100..=900`, auto-unzooming if zoomed, broadcasting a `Frame` to attached clients, and rejecting invalid/leaf/empty `node_id`s with `Error` while preserving `ResizePane` for keyboard/CLI workflows.
  - Bumped package/CLI version to `0.1.15` (`package.blood`, `cli.blood`, `README.md`) and aligned `docs/bmux-gui-plan.md` (`node_id` + `SetSplitRatio`, unified `v0.1.15+` minimum version, consistent non-login PATH-safe `wsl.exe` spawn commands, explicit `pane.rect` native-mode guidance, and `SetPaneSizes` for Phase 3.2 font zoom).
  - Verified with `blood check`, `blood test` (`63 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`), `blood build -o ./bmux`, and live `./bmux bridge` E2E on nested same-axis `[1 | 3] || [2 | 4]` splits.
- **2026-12-31 (M7 — Agent Orchestration v2 & Fleet Supervision UX complete):**
  - Added multi-pane & race-free `bmux wait` (`--panes`, `--ws`, `--any`, `--all`, `--after-seq`, `--change`, `--exit`, `--idle`/`--idle-ms`, `--match`, `--prompt`), streaming `bmux events` (`SubscribeEvents` / `DaemonEvent`), richer `bmux send` (`--key`, `--paste`, `--stdin`, `--force` + cross-pane `Blocked` permission/auth send guardrail), token-efficient `bmux read` (`--since-line`, `--trim`, `--last-command`, returned `start_line`/`next_line`/`truncated`/`alive`/`exit_code`/`status`), and CLI `bmux search`.
  - Added pane lineage (`parent_pane_id`, `BMUX_PARENT_PANE`, `BMUX_WORKSPACE`), pane aliases (`--pane-name` / `bmux pane rename`, name-or-ID targeting across all CLI commands), tags (`--tag`, `bmux pane tag`, `bmux ls --tag/--children-of/--state`), custom `--env K=V`, `bmux pane respawn`, `bmux status ack`, and monotonic pane/status timestamps (`created_at_ms`, `last_output_ms`, `idle_ms`, `status_age_ms`, `PaneStatusSummary.seq`).
  - Upgraded TUI fleet UX: `pane_display_name` priority (`name` > `status.title` > `app` > `title`), elapsed status durations (`45s`/`2m`), hierarchical `+N` sub-record badge, exited-pane `exit N` badge, same-workspace child indentation (`└ `), scrollable sidebar (`▲`/`▼` overflow + active-pane auto-scroll + wheel scroll), interactive **Attention Triage Overlay (`Ctrl+b A`)**, active-pane keypress auto-ack, and `PosixPty.spawn` direct-shell / process-group cleanup fixes.
  - Verified with `blood check`, `blood test` (`68 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 test-only exports`), `blood build -o ./bmux`, 11-check live CLI/daemon E2E suite, and live interactive PTY TUI E2E (`Ctrl+b A` triage overlay + clean detach).
- **2026-12-31 (`bmux skill` CLI command for agents):**
  - Added `skill.blood` + `skill_tests.blood` embedding `skills/bmux/SKILL.md` verbatim (`BMUX_SKILL_MD`) with `@derive(std.Json)` `SkillDocument` / `SkillInstallResult`, target path resolution (`--agents`, `--claude`, `--codex`, `--gemini`, `--project`, `--dir`, `--path`), and parent-creating installation (`install_skill_to`).
  - Wired `bmux skill [show|install]` into `cli.blood` (offline, no daemon required, full `--json` support), documented `bmux status ack` in `skills/bmux/SKILL.md`, updated `README.md`, and added `skill.blood` + `diff -u skills/bmux/SKILL.md <(... skill)` sync verification to `.github/workflows/release.yml`.
  - Verified with `blood check`, `blood test` (`71 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 test-only exports`), `blood build -o ./bmux`, and live CLI smoke tests (`show`, `--json`, `install` presets/`--dir`/`--path`, and error cases).
- **2026-12-31 (Expanded `pkg/verify` formal verification & 5 bugs caught/fixed):**
  - Expanded `verify_tests.blood` from 11 to 16 formal verification suites exercising `Spec.explore`, `Spec.conform`, `Spec.liveness` (`Eventually`, `AlwaysEventually`, `LeadsTo` with multi-law weak fairness), `Spec.fold()` symmetry reduction (`Symmetric<S>`), Antithesis-style `verify.simulate_with` + `verify.ReachTracker` (`always`, `sometimes`, `reachable`, `maximize`, `assert_all`), differential testing (`verify.compare`), shrinking `verify.property`, and 6 fail-first mutation gates (`verify.breaks` + `verify.assert_all_break`).
  - Added formal coverage for: `KeyRouter` 6-mode state machine (incl. `triage_active`, `.Paste` modal isolation, 8-state `Escape` liveness), `FrameCoalescer` backpressure/16ms pacing/wakeup accuracy/emission liveness, pure `eval_wait_group` multi-pane `--any`/`--all`/`--after-seq`/`--exit` with `(p1, p2)` symmetry folding + liveness, `ReachTracker` simulation of scrollable sidebar ↔ `MouseRouter` hit-testing equivalence, `verify.compare` differential + fuzz testing of `parse_key_spec`, and `LayoutTree.to_wire` + `set_split_ratio` geometry invariants.
  - **5 real bugs caught & fixed:**
    1. `keymap.blood`: `.Paste` leaked pasted bytes into the background child PTY while `triage_active` or `rename_active` was open (now returns `.Noop` across `copy_mode || triage_active || rename_active`).
    2. `daemon.blood`: `FrameCoalescer.next_wait_ms` returned `default_ms` (25ms sleep) instead of `0` when a frame was already ready to emit (`dirty && (urgent || last_sent_ns == 0) && out_buf_len == 0`).
    3. `daemon.blood`: Multi-pane `--all` wait silently dropped closed panes from `alive_targets` and resolved `matched: true` on survivors instead of returning an error when a required watched pane closed (extracted pure `eval_wait_group` returning `Option<IpcResponse>` directly, with `WaitCondition` embedded in `PendingWait`).
    4. `layout.blood`: `LayoutTree.compute` (`split_span`) didn't reserve subtree `min_span`, allowing extreme `set_split_ratio`/`resize` on nested same-axis splits in small terminals to crush a nested pane to `0` height/width and drop its divider (caught & shrunk to 9 draws by `verify.property`; fixed with `LayoutTree.min_span` + `split_span_min`).
    5. `render.blood`: `build_sidebar_rows_scrolled` at `main_h == 2` (`body_cap == 0`) computed `max_sc = body.len()` instead of `0`, disagreeing with `sidebar_max_scroll` and rendering a phantom `▲` scroll indicator when `scroll > 0` (caught by `ReachTracker` `always("scroll_bounds_accurate")`).
  - Verified with `blood check`, `blood test` (`76 passed, 0 failed, 0 refused`), `blood lint verify_tests.blood` (`0 lint findings`), `blood lint --dead` (`0 dead`, `0 only tests use it`, `0 warnings/errors` across all source modules), and `blood build -o ./bmux`.
- **2027-01-01 (Blood `v0.0.30` toolchain & lockfile upgrade):**
  - Upgraded to Blood `0.0.30`, ran `blood pkg update` (`ansi`, `terminal`, `toml`, `ui.tokens`, `verify`, `vt` → `c28f09053cb2`), reviewed `blood rewrite --to 0.0.30 --from 0.0.28` (`0` edits required; all `std.os.from_raw` and scoped `std.ffi.CStr` call sites already complied), and replaced the `Clock.sleep` poll loop in `pty_posix_tests.blood` with event-driven `epoll_wait` to clear `warning lint[sleep_in_test]`.
  - Bumped `BLOOD_VERSION` to `0.0.30` in `.github/workflows/release.yml` and updated version and Linux arm64 Clang 18+ references in `README.md`, `PLAN.md`, and `docs/bmux-gui-plan.md`.
  - `blood check`, `blood test` (`76 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 only tests use it` across the entire repo), and `blood build -o ./bmux` (`bmux 0.1.18` + `SKILL.md` sync check): **all passed**.
- **2027-01-01 (Opt-in sidebar workspace critters from `benjilx/cli-kit`):**
  - Added `critters.blood` + `critters_tests.blood` porting all 12 procedural Braille critters (`dog`, `octopus`, `trex`, `crab`, `ostrich`, `chameleon`, `monkey`, `kangaroo`, `beaver`, `cat`, `elephant`, `penguin`) and the glitch pen (`shaky` boiling lines + periodic RGB-split tear) from `benjilx/cli-kit` (MIT), with deterministic workspace assignment (`(ws_id - 1) % 12`), horizontal scaling to fit 26-col sidebars (capped/centered at 30 cols on wide sidebars, hidden below 18 cols), light/dark theme ink adaptation, and per-workspace `CritterTracker` lifecycle clocks (`Working` animates at ~22 FPS, `Working -> Done` plays the ~1s completion payoff then settles, `Blocked` pauses mid-stride with amber tint/accent, `Error` halts without celebrating with red tint/accent, `Idle` rests calm with zero animation ticks).
  - Added opt-in `critters = false` (`sidebar_critters` alias) in `config.blood` + `config_tests.blood`, inline 3-row `SidebarRow.WorkspaceCritter(ws_index, sub_row)` rendering in `render.blood`, click-to-focus workspace hit-testing in `mouse.blood`, adaptive `45ms`/`80ms` tick & `Ctrl+b r` live reload in `attach.blood`, and updated `.github/workflows/release.yml` + `README.md`.
  - Verified with `blood check`, `blood test` (`79 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 only tests use it`), `blood build -o ./bmux`, and a live interactive PTY E2E test (`critters = true` at `sidebar_width = 26` with `working`, `blocked`, and `working -> done` transitions).
- **2027-01-01 (`bmux update` self-updater):**
  - Added `update.blood` + `update_tests.blood` and `chmod_path` in `pty_posix.blood`, implementing `bmux update [--check] [--force] [--version TAG] [--dir DIR] [--repo OWNER/REPO] [--json]` with HTTPS-only GitHub Releases `SHA256SUMS.txt` parsing, `sha256sum`/`shasum` verification, atomic sibling-staged binary replacement, and best-effort running-daemon version probing (`Pong.version`).
  - Wired into `cli.blood`, `.github/workflows/release.yml` lint list, `README.md`, and `PLAN.md`; verified with `blood check`, `blood test` (`82 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 only tests use it`), `blood build -o ./bmux`, and live E2E (`./bmux update -h`, `./bmux update --check --json`, and `./bmux update --version v0.1.20 --dir <tmp> --json` → `bmux 0.1.20`).
- **2027-01-01 (Client-side random critter assignment per new workspace):**
  - Kept critters 100% client-side (zero daemon/model/protocol/CLI changes): extended `CritterTracker` in `critters.blood` with `kinds: Map<u64, CritterKind>`, `rng: std.rand.Rng`, `CritterTracker.seeded(seed)`, and `CritterTracker.kind_for(ws_id)`, seeded from monotonic clock nanos in `attach.blood`, and wired `render.blood` to `critters.kind_for(ws.id)`.
  - Every new workspace (including the first) picks uniformly at random among least-used critters without heap allocations (no duplicates across up to 12 active workspaces, reusing freed critters on close, and staying balanced past 12). Verified with `blood check`, `blood test` (`83 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors`, `0 dead`, `0 only tests use it`), and `blood build -o ./bmux`.
- **2027-01-02 (Phase 1.1 — `bmux web` HTTP/WebSocket server complete):**
  - Added `web.blood` (self-contained HTTP/1.1 request parser + RFC 6455 codec + epoll server), `web_assets.blood` (embedded `index.html` / `manifest.webmanifest` / `sw.js` / `icon.svg` from `web_assets/`), and `web_tests.blood` (23 tests, incl. the RFC 6455 known `Sec-WebSocket-Accept` vector and disk-sync checks).
  - `bmux web [-s|--session NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]` in `cli.blood` (+ usage line): loopback-only bind (refuses non-127/8 `--host`), strict fail-closed `Origin` check on `/ws` (mandatory) and `/api/*` (when present), `?session=<name>` override with `resolve_socket_path`, auto-daemon startup (`ensure_daemon_running`) at upgrade time with `502` on failure, single non-blocking `epoll` loop with per-client unique IDs (order-preserving `try_remove` reaping), `256 KiB` per-direction write backpressure via EPOLLIN pause/resume, WS fragmentation assembly, `4 MiB` message cap (close `1009`), interleaved control frames (`PING`→`PONG` echo, `CLOSE` handshake with FIN + bounded absorb draining so oversized closes never RST mid-send), `1:1` TEXT frame ↔ newline-delimited IPC relay with `MAX_IPC_FRAME_BYTES` enforcement both directions, `X-Bmux-Version` on every response, `Cache-Control: no-cache` + `nosniff` assets, and `--dev-dir` live override with `..` traversal rejection.
  - Bugs caught by live E2E and fixed: WS mask/payload offsets (`header_len-4` mask key), `-s` global-flag vs `web` subcommand session resolution, `/` content-type aliasing, upgraded-client read cap (was HTTP 32 KiB head cap → 4 MiB frames deadlocked), EOF-with-final-bytes dropping queued replies (`Detach -> Ok` now always precedes the close frame), close-after-flush starvation (reap now runs before the epoll wait), and close-handshake RST (upgraded closes now half-close write side and absorb peer bytes until EOF/2 s deadline).
  - Verified with `blood check`, `blood test` (`106 passed, 0 failed`), `blood lint --dead` (`0 warnings/errors/advice`, `0 dead`, `0 only tests use it`), `blood build -o ./bmux`, and a 25-check live WS E2E suite (`/tmp/web_e2e.py`): handshake + accept-key, `Ping`→`Pong.version>=0.1.24`, native `Attach` `layout_tree`, exact `SetPaneSizes`, key echo, `SplitPane` `node_id`, nested same-axis `SetSplitRatio` (outer 700, inners preserved, invalid → `Error`), zoom preserving `layout_tree`, `SetColorScheme` no-ack + `ListSession`, `/api/sessions` listing auto-started sessions, `Detach` → `Ok` → close, forged-Origin `403`, `PING`→`PONG` echo, `YankPane`/OSC-52 `Yanked` relay, oversized `1009`, plus a 50k-line burst (4 coalesced frames, server responsive), two-client co-attach, and `--dev-dir`/arg-validation smoke tests.
  - Bumped version to `0.1.24` (`package.blood`, `cli.blood`), registered `web.blood` in `.github/workflows/release.yml` lint list, and documented `bmux web` in `README.md` and `docs/bmux-gui-plan.md` (P1.1 marked done).
