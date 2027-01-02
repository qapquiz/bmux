<p align="center">
  <img src="web_assets/icon-192.png" alt="bmux logo" width="96" height="96" />
</p>

<h1 align="center">bmux</h1>

<p align="center">
  An <strong>agent-aware, client-server terminal multiplexer</strong> written in <a href="https://github.com/anomalyco/blood">Blood</a> with native <strong>OSC 7501 (Program Status Protocol)</strong> support and an embedded localhost PWA (<code>bmux web</code>).
</p>

> Open [demo.html](demo.html) in any browser for a self-contained interactive video demo and playable control sandbox (no build step or server required).

## Highlights

- **Native OSC 7501 status tracking:** Built on Blood's `pkg/vt` parser (`idle`, `working` + `progress`, `blocked` + `kind=permission|question|auth`, `done`, `error`, `clear`, hierarchical `id` records, base64 `msg`/`title`).
- **Automatic protocol lifecycle:** Replies to `OSC 7501 ; ?` capability queries automatically, clears transient `working`/`blocked` states on OSC 133 `PromptStart` or child process exit, and retains `done`/`error` until acknowledged.
- **Attention queue & upward forwarding:** Prioritizes `blocked` > unacknowledged `error` > unacknowledged `done` (`Alt+n` jumps directly across workspaces), forwards aggregated `OSC 7501` status (`state=clear` on detach), and keeps your outer terminal's window/tab title synced via `OSC 2` (`◆ N · <pane> — bmux:<session>`, restored via `CSI 22/23;2t` on detach).
- **Working-directory inheritance:** Tracks each pane's directory via `OSC 7` (`file://` percent-encoded URIs), `OSC 9;9`, and `OSC 1337 CurrentDir` so new splits (`Ctrl+b %`/`"`, `bmux pane split`) and workspaces (`Ctrl+b c`, `bmux ws new`) open in the active pane's directory automatically.
- **Client-server Unix-socket daemon:** Single-process `epoll` daemon over a `0600` Unix domain socket with same-UID `unix_peer` enforcement and multi-client viewport negotiation; sessions and panes survive client detach.
- **Modern TUI & terminal protocol fidelity:** Left workspace/agent sidebar with live Unicode badges, braille spinner, and inline progress bars, binary split-pane VT compositor, per-pane Kitty keyboard protocol (`CSI u`, preserving `Ctrl+Enter` / `Shift+Enter` / `Alt+Enter`), xterm `modifyOtherKeys`, DECCKM, bracketed paste, focus reporting, and child mouse/alt-screen forwarding for full-screen TUIs (Claude Code, `vim`/`nvim`, `htop`, `less`).
- **Copy mode, pane-aware selection & clipboard:** Visible amber copy-mode cursor with keyboard visual selection across scrollback and search (`Ctrl+b [`), pane-clamped drag/double/triple-click selection, child `OSC 52` / Kitty `OSC 5522` clipboard passthrough, automatic `tmux`/`screen` DCS wrapping, and detached local clipboard sync (`wl-copy`, `xclip`, `xsel`, `pbcopy`, or custom `clipboard_cmd`).
- **Themes & live light/dark sync:** 10 built-in presets + `auto` (`OSC 11` / `DEC 2031` live appearance tracking and child pane color-scheme propagation), custom theme files, live reload (`Ctrl+b r`), and live preset cycling (`Ctrl+b T`).
- **Agent-ready CLI & JSON control plane:** Every spawned pane receives `BMUX_SOCKET`, `BMUX_SESSION`, and `BMUX_PANE`. Agents can inspect and orchestrate sibling panes via `--json` commands including blocking `bmux wait`.
- **Zero external C sources:** Uses pure-Blood POSIX PTY and syscall bindings (`pty_posix.blood`).

## Installation

### Pre-built Binaries (Linux `x86_64` & `arm64`)

Install the latest release into `~/.local/bin` (SHA-256 verified):

```sh
curl -fsSL https://raw.githubusercontent.com/qapquiz/bmux/main/install.sh | sh
```

Customize with flags (`--version v0.1.23`, `--dir /usr/local/bin`) or environment variables (`BMUX_VERSION`, `BMUX_INSTALL_DIR`, `BMUX_REPO`), for example:

```sh
curl -fsSL https://raw.githubusercontent.com/qapquiz/bmux/main/install.sh | sh -s -- --version v0.1.23 --dir /usr/local/bin
```

Each release archive (`bmux-v<ver>-<target>.tar.gz`, published with `SHA256SUMS.txt` on [GitHub Releases](https://github.com/qapquiz/bmux/releases)) includes the `bmux` binary, `README.md`, and the bundled agent skill at `skills/bmux/SKILL.md`.

To update an existing installation in place (SHA-256 verified, atomic replace):

```sh
bmux update            # download & install latest release if newer
bmux update --check    # check for updates without installing
```

### Build from Source

- **Blood toolchain:** `v0.0.30+` (`blood --version`)
- **Platform:** Linux `x86_64` (Clang 16+) or `arm64` (Clang 18+), glibc 2.27+

```sh
git clone https://github.com/qapquiz/bmux.git
cd bmux
blood pkg fetch
blood check
blood test
blood build -o ./bmux
install -m 755 ./bmux ~/.local/bin/bmux
```

## Quick Start

Start or attach to the default session (auto-starts the background daemon):

```sh
bmux
```

Inside a `bmux` pane, emit an OSC 7501 report to see live sidebar badges, pane tinting, and outer-terminal forwarding:

```sh
msg=$(printf 'Approve deploy to prod?' | base64 -w0)
printf '\033]7501;state=blocked:kind=permission:app=claude:msg=%s\033\\' "$msg"
```

Detach at any time with `Ctrl+b d` — your daemon and panes keep running in the background. Reattach with `bmux` or inspect from another terminal with `bmux ls`.

## Keybindings

Default prefix is **`Ctrl+b`** (customizable in `config.toml`, e.g. `prefix = "ctrl-a"`).

### Prefix Commands (`Ctrl+b` then key)

| Keys | Action |
|---|---|
| `Ctrl+b %` or `Ctrl+b \|` | Split active pane horizontally (inherits active pane CWD) |
| `Ctrl+b "` or `Ctrl+b -` | Split active pane vertically (inherits active pane CWD) |
| `Ctrl+b x` | Close active pane |
| `Ctrl+b c` | Create new workspace (inherits active pane CWD) |
| `Ctrl+b ,` | Inline rename active workspace |
| `Ctrl+b n` / `Ctrl+b p` | Next / previous workspace |
| `Ctrl+b 1`..`9` | Switch to workspace 1–9 |
| `Ctrl+b` + Arrow | Move pane focus directionally |
| `Ctrl+b H` / `J` / `K` / `L` | Resize active split |
| `Ctrl+b z` | Toggle zoom on active pane (auto-unzooms on split, close, resize, or focus change) |
| `Ctrl+b [` | Enter copy / scrollback mode |
| `Ctrl+b b` | Toggle sidebar |
| `Ctrl+b a` | Jump to next attention pane |
| `Ctrl+b A` | Open interactive Attention Triage overlay (`j/k`, `Enter` jump, `a` ack, `Esc` close) |
| `Ctrl+b d` | Detach from session |
| `Ctrl+b r` | Reload `~/.config/bmux/config.toml` and theme live |
| `Ctrl+b T` | Cycle built-in themes live |
| `Ctrl+b Ctrl+b` | Send literal prefix byte (`0x02`) to focused pane |

### Direct Shortcuts (No Prefix)

| Keys | Action |
|---|---|
| `Alt+n` | Jump to next attention pane (`blocked` > `error` > `done`) |
| `Alt+h` / `j` / `k` / `l` | Focus pane left / down / up / right |
| `Alt+1`..`9` | Switch directly to workspace 1–9 |
| `Alt+b` | Toggle left sidebar |

### Copy & Scrollback Mode (`Ctrl+b [`)

| Key | Action |
|---|---|
| `h` / `j` / `k` / `l` or Arrow keys | Move the amber block cursor (auto-scrolls at top/bottom edge) |
| `w` / `e` / `b`, `W` / `E` / `B` | Vim word / WORD motions (next word, end of word, previous word; wraps across lines) |
| `0`, `^`, `$` | Jump to column 0 / first non-blank / last non-blank character on line |
| `H` / `M` / `L` | Jump cursor to top / middle / bottom of viewport |
| `PgUp` / `Ctrl+u`, `PgDn` / `Ctrl+d` | Page up / down |
| `g` / `Home`, `G` / `End` | Jump to top of scrollback / live bottom |
| `v` / `Space`, `V` | Toggle character / full-line visual selection (even across scrollback) |
| `/` then query + `Enter` | Case-insensitive search in scrollback |
| `y` / `Enter` | Copy active selection (or whole viewport with `y`) to clipboard and exit |
| `Esc` / `q` | Cancel visual selection first (`Esc`), or exit copy mode and return to live bottom |

### Mouse & Clipboard

- **Click** any workspace or pane in the sidebar, or any split pane, to focus it.
- **Hold left-click + drag** inside a pane to select text strictly within that pane and copy on release (double-click = word, triple-click = full wrapped line).
- **Mouse-tracking & alt-screen apps** (Claude Code, `vim`, `htop`, `less`): wheel and pointer events forward directly to the child PTY; hold **`Alt` + drag** (or enter `Ctrl+b [` copy mode) for `bmux` selection/scrollback, and **`Shift` + wheel** for `bmux` scrollback.
- **Drag** any horizontal or vertical split divider to resize panes.
- **Clipboard delivery:** Every copy — drag/click selection, copy-mode `y`/`Enter`, and child PTY `OSC 52` or Kitty `OSC 5522` writes (e.g. from `vim`/`nvim`) — is emitted via **OSC 52** (automatically DCS-wrapped inside `tmux`/`screen`) **and** mirrored to the local system clipboard (`wl-copy`, `xclip`, `xsel`, `pbcopy`, or a custom `clipboard_cmd`), showing a copied-text preview flash in the status bar.

## CLI & JSON Control Plane

Every CLI command accepts `--json`, `-s|--session <name>`, and `--socket <path>`.

```sh
# Attach interactively (or just run `bmux`)
bmux attach [--no-sidebar | --sidebar]

# Raw stdio <-> daemon Unix socket IPC relay (for WSL/SSH/GUI external clients)
bmux bridge [-s|--session NAME] [--socket PATH]

# Localhost HTTP + WebSocket server serving the installable bmux PWA desktop client
# (loopback-only bind, strict Origin check, auto-starts the daemon on first /ws upgrade)
bmux web [-s|--session NAME] [--socket PATH] [--host 127.0.0.1] [--port 7680] [--dev-dir DIR] [--open]

# Session & workspace lifecycle
bmux new [--name WS] [--pane-name P] [--cmd CMD] [--cwd DIR] [--tag K=V]... [--env K=V]...
bmux ls [--tag K=V]... [--children-of ID|NAME] [--state S1,S2] [--json]
bmux ws new|ls|focus|rename|close ...
bmux kill-server

# Pane management (accepts numeric ID or pane name)
bmux pane split [PANE] [-h|-v] [--name P] [--cmd CMD] [--cwd DIR] [--tag K=V]... [--env K=V]...
bmux pane focus <PANE>
bmux pane resize <PANE> <h|v> <DELTA_PERMILLE>
bmux pane zoom [PANE]
bmux pane rename [--pane PANE] <NEW_NAME>
bmux pane tag [--pane PANE] <K=V>... [--rm K]...
bmux pane respawn [--pane PANE] [--cmd CMD] [--cwd DIR]
bmux pane close <PANE>

# Agent I/O, inspection & orchestration
bmux send [--pane PANE] [--enter] [--paste] [--stdin] [--key KEY]... [--force] [text]
bmux read [--pane PANE] [--lines N] [--scrollback] [--since-line N] [--trim] [--last-command] [--json]
bmux search [--pane PANE] [--limit N] <query> [--json]
bmux status [--pane PANE] [--json]
bmux status set [--pane PANE] --state <idle|working|blocked|done|error|clear> \
    [--kind permission|question|auth] [--progress 0..100] [--app NAME] [--title TITLE] [--msg TEXT] [--id ID]
bmux status ack [--pane PANE]
bmux wait [--pane PANE]... [--panes P1,P2] [--ws WS] [--any|--all] \
    [--state blocked,done,error] [--after-seq N|--change] [--exit] [--idle SEC] [--match TEXT] [--prompt] [--timeout SEC] [--json]
bmux events [--pane PANE] [--ws WS] [--type status_changed,pane_exited] [--count N] [--json]
bmux attention [--json]
bmux theme list [--json]
bmux skill [show | install [--agents|--claude|--codex|--gemini|--project|--dir DIR|--path FILE]] [--json]
bmux update [--check] [--force] [--version TAG] [--dir DIR] [--repo OWNER/REPO] [--json]
bmux --version [--json]
```

Every spawned pane automatically receives:

- `BMUX_SOCKET` — daemon Unix socket path
- `BMUX_SESSION` — active session name
- `BMUX_PANE` — numeric pane ID
- `BMUX_WORKSPACE` — numeric workspace ID
- `BMUX_PARENT_PANE` — spawner pane ID (when created from inside another pane)

`bmux pane split` and `bmux ws new` inherit the target/active pane's tracked working directory (`OSC 7` / `OSC 9;9` / `OSC 1337`) when `--cwd` is omitted. `bmux wait` blocks efficiently on the daemon's `epoll` loop (zero polling) and exits `0` when the target pane reaches a requested state, or `124` on timeout.

## Configuration & Themes

Create `~/.config/bmux/config.toml` (or point `$BMUX_CONFIG` to a custom file). Both flat keys and `[ui]`/`[keys]`/`[shell]`/`[theme]`/`[colors]` sections are supported:

```toml
prefix = "ctrl-b"         # supports "ctrl-a", "C-a", "^a", or "a".."z"
mouse = true
shell = "/bin/bash"       # empty inherits $SHELL
clipboard_cmd = ""        # optional custom command reading UTF-8 text from stdin (auto-detects wl-copy/xclip/xsel/pbcopy when empty)

[ui]
sidebar_visible = true
sidebar_width = 26        # clamped to 16..48
critters = false          # opt-in: assign each workspace a procedural Braille critter stage in the sidebar (from benjilx/cli-kit, MIT)
theme = "auto"            # "auto", built-in preset, or custom file under ~/.config/bmux/themes/<name>.toml
theme_dark = "tokyo-night"
theme_light = "catppuccin-latte"

# Optional per-token color overrides ("#RRGGBB", "#RGB", "default", "ansi:0..15", "palette:0..255")
[colors]
accent = "#7aa2f7"
selection_bg = "#3460a8"
copy_cursor_bg = "#facc15"
```

**Built-in themes** (`bmux theme list`, cycle live with `Ctrl+b T`, reload config live with `Ctrl+b r`):
`dark`, `light`, `ansi` (inherits your terminal emulator's palette), `tokyo-night`, `catppuccin-mocha`, `catppuccin-latte`, `gruvbox-dark`, `nord`, `dracula`, `crimson` (alias `blood`, `#C7313A` accent), and `auto` (live-tracks terminal light/dark changes via `OSC 11` / `DEC 2031` and forwards color-scheme reports to child panes).

Custom themes can also be placed at `~/.config/bmux/themes/<name>.toml` with an optional `base = "<preset>"`, `light = true|false`, and any color token overrides.

**Sidebar critters** (`critters = true` under `[ui]`): Opt-in inline 3-row Braille mascot stages randomly assigned per new workspace without repeats across active workspaces (`dog`, `octopus`, `t. rex`, `crab`, `ostrich`, `chameleon`, `monkey`, `kangaroo`, `beaver`, `cat`, `elephant`, `penguin`) that animate while an agent in that workspace is working, celebrate on completion, and pause when blocked. Ported from [`benjilx/cli-kit`](https://github.com/benjilx/cli-kit) by Ben Gordon (MIT license).

## Agent Skill

`bmux` embeds the agent skill ([skills/bmux/SKILL.md](skills/bmux/SKILL.md)) directly in the binary so coding agents can read or install it without needing a repo checkout:

```sh
# Print SKILL.md directly for an agent to read (or pass --json)
bmux skill

# Install into an agent skills directory (defaults to ~/.agents/skills/bmux/SKILL.md)
bmux skill install
bmux skill install --claude     # ~/.claude/skills/bmux/SKILL.md
bmux skill install --codex      # ~/.codex/skills/bmux/SKILL.md
bmux skill install --gemini     # ~/.gemini/skills/bmux/SKILL.md
bmux skill install --project    # .agents/skills/bmux/SKILL.md
bmux skill install --dir /path/to/skills
```

From a source checkout, you can also symlink it directly:

```sh
ln -sfn "$PWD/skills/bmux" ~/.agents/skills/bmux
```

## Development

See [PLAN.md](PLAN.md) for architecture notes, module map, and milestone history.

```sh
blood check        # typecheck & ownership verification
blood test         # 79 unit, live PTY/VT, and pkg/verify model-checking tests
blood lint --dead  # soundness, style, and dead-code lints
blood build -o ./bmux
```
