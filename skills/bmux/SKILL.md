---
name: bmux
description: Control bmux, an agent-aware terminal multiplexer with native OSC 7501 status tracking. Use when the user mentions bmux or asks to inspect, spawn, split, send input to, read output from, report OSC 7501 status for, or wait on panes and workspaces in a bmux session.
---

# bmux

`bmux` is a client-server terminal multiplexer written in Blood with native **OSC 7501 (Program Status Protocol)** tracking, an `epoll` Unix-socket daemon, and a `--json` CLI control plane.

## Before issuing commands

Check whether you are running inside a `bmux`-managed pane:

```sh
printf 'socket=%s session=%s pane=%s\n' "${BMUX_SOCKET:-}" "${BMUX_SESSION:-}" "${BMUX_PANE:-}"
```

- When `BMUX_SOCKET` is set, `bmux` automatically targets that daemon without needing `--socket`.
- To target a specific session from outside `bmux`, pass `-s <session>` or `--socket <path>` on every command.
- **Never run bare `bmux` or `bmux attach` from an agent** — both enter raw alt-screen interactive TUI mode and block for a human TTY. Use `bmux --help`, explicit subcommands, or `bmux bridge` (raw newline-delimited JSON IPC relay over `stdin`/`stdout` for external/WSL/SSH/GUI clients) instead.
- **Always pass `--json`** when parsing IDs or state so output is machine-readable.

## Discover live state

```sh
bmux --json ls
bmux --json ls --tag role=worker --children-of "$BMUX_PANE"
bmux --json status
bmux --json status --pane "$BMUX_PANE"
bmux --json events --type status_changed,pane_exited --count 5
```

- `ls` returns `{"Session":{"0":{...}}}` with `session_name`, `pid`, `active_ws`, `active_pane`, `attention_pane`, `outer_osc7501`, `workspaces`, and `panes` (each pane includes `id`, `workspace_id`, `name`, `parent_pane_id`, `tags`, `title`, `cwd`, `command`, `alive`, `exit_code`, `rows`, `cols`, `idle_ms`, `status_age_ms`, and `status` with `seq`).
- `status` returns `{"StatusList":{"panes":[...],"outer_osc7501":"..."}}` with each pane's effective `summary` and full hierarchical `records`.
- `events` streams newline-delimited `DaemonEvent` objects (`status_changed`, `pane_created`, `pane_closed`, `pane_exited`, `pane_updated`, `pane_respawned`, `ws_created`, `ws_closed`, `ws_renamed`, `focus_changed`, `command_finished`, `bell`) with optional `--pane`, `--ws`, `--type`, and `--count` filters.

Read pane and workspace IDs from `--json` responses (or assign stable names with `--name`) rather than assuming sequential numbering.

## Target panes explicitly

`bmux` injects `BMUX_SOCKET`, `BMUX_SESSION`, `BMUX_PANE`, `BMUX_WORKSPACE`, and (for spawned children) `BMUX_PARENT_PANE` into every spawned pane:

- `bmux status set` defaults to `$BMUX_PANE` when `--pane` is omitted.
- `send`, `read`, `search`, `pane split`, and `wait` default to the daemon's currently focused pane when `--pane` is omitted — which may belong to the user or change at any time.
- **Always pass `--pane <ID|NAME>` explicitly** (`--pane "$BMUX_PANE"` for your own pane, or the returned `pane_id` / `--name` alias for a pane you spawned).

## Spawn panes and workspaces

Prefer splitting a sibling pane in the current workspace and working directory unless the user asked for a separate workspace:

```sh
# Horizontal split (side-by-side): -h; vertical split (top/bottom): -v
bmux --json pane split --pane "$BMUX_PANE" -h \
  --name tests --tag role=verifier --env CI=1 --cwd "$PWD" --cmd "blood test"
# -> {"PaneCreated":{"pane_id":2,"ws_id":1}}
```

Create a new workspace (auto-starts the daemon if not already running):

```sh
bmux --json ws new --name worker --pane-name main --tag role=worker --cwd "$PWD" --cmd "/bin/sh"
# -> {"WorkspaceCreated":{"ws_id":2,"pane_id":3}}
```

Other layout & pane commands:

```sh
bmux ws rename <WS_ID> <NAME>
bmux ws focus <WS_ID>
bmux pane focus <PANE_ID|NAME>
bmux pane rename [--pane <PANE_ID|NAME>] <NEW_NAME>
bmux pane tag [--pane <PANE_ID|NAME>] role=builder --rm old_tag
bmux pane respawn [--pane <PANE_ID|NAME>] [--cmd CMD] [--cwd DIR]
bmux pane resize <PANE_ID|NAME> <h|v> <DELTA_PERMILLE>
bmux pane zoom [PANE_ID|NAME]
```

`bmux pane zoom` toggles per-workspace zoom on the given pane (or active pane when omitted), expanding it across the full stage; splitting, closing, resizing, or focusing a sibling pane auto-unzooms (`bmux --json ls` reports each workspace's `zoomed_pane`).

## Drive panes and read output

Send text, multi-line paste, stdin, or control keys to a pane:

```sh
bmux send --pane <PANE> --enter "blood test"
bmux send --pane <PANE> --key Ctrl+C
printf 'multi-line\nprompt' | bmux send --pane <PANE> --stdin --paste --enter
```

Note: `bmux` guards against cross-pane `send` into a pane that is `blocked` (`permission`/`auth`) — inspect with `bmux read` and confirm with the user (pass `--force` only with explicit user approval).

Read or search terminal text from a pane:

```sh
# Trimmed visible viewport (returns start_line, next_line, alive, exit_code, status)
bmux --json read --pane <PANE> --trim
# Incremental delta since a previous next_line cursor (zero overlap)
bmux --json read --pane <PANE> --since-line <NEXT_LINE> --trim
# Output of the latest OSC 133 command
bmux --json read --pane <PANE> --last-command --trim
# Case-insensitive scrollback search
bmux --json search --pane <PANE> --limit 50 "error"
```

`--json read` returns `{"PaneText":{"pane_id":...,"rows":...,"cols":...,"scrollback_len":...,"cursor_row":...,"cursor_col":...,"lines":[...],"start_line":...,"next_line":...,"truncated":...,"alive":...,"exit_code":...,"status":...}}`.

## Report and wait on OSC 7501 status

`bmux` tracks **OSC 7501** natively inside `pkg/vt` and automatically replies to `OSC 7501 ; ?` capability queries.

### States and lifecycle
- `working` — actively running (optional `progress`: `0..100`).
- `blocked` — waiting for user input (optional `kind`: `permission`, `question`, `auth`).
- `done` — completed successfully.
- `error` — failed.
- `idle` — ready / inactive.
- `clear` — removes matching status record (and child sub-records when `id` is hierarchical, e.g. `build/test`).

Transient `working` and `blocked` states clear automatically on OSC 133 `PromptStart` or child process exit. Completion states (`done`, `error`) persist until acknowledged (via focus/`attention`) or cleared.

### Emitting status from inside a pane

Native OSC 7501 escape sequence (`msg` and `title` are standard base64 UTF-8):

```sh
msg=$(printf 'Approve deploy to prod?' | base64 -w0)
printf '\033]7501;state=blocked:kind=permission:app=claude:msg=%s\033\\' "$msg"
```

CLI fallback for tools or scripts that do not emit OSC 7501 directly:

```sh
bmux status set --pane "$BMUX_PANE" \
  --state working --progress 50 --app build --msg "Compiling tests"

bmux status set --pane "$BMUX_PANE" --state done --app build --msg "All passed"
bmux status set --pane "$BMUX_PANE" --state clear
bmux status ack --pane <PANE>  # acknowledge done/error without changing focus
```

### Blocking wait (zero polling)

Use `bmux wait` instead of sleep/read polling loops when coordinating one or more panes:

```sh
# Wait for a fresh state transition (ignores stale prior state)
bmux --json wait --pane <PANE> --change --state blocked,done,error --timeout 120
# Fan-in: wait for the first (or all) of several worker panes
bmux --json wait --panes worker-1,worker-2 --any --state blocked,done,error --timeout 120
bmux --json wait --panes worker-1,worker-2 --all --state done --timeout 120
# Non-7501 triggers: process exit, text match, OSC 133 prompt, or output idle
bmux --json wait --pane <PANE> --exit --timeout 60
bmux --json wait --pane <PANE> --match "PASS|FAIL" --timeout 60
bmux --json wait --pane <PANE> --prompt --timeout 60
bmux --json wait --pane <PANE> --idle 2 --timeout 30
```

- `--state` accepts a comma-separated list (or repeated `--state` flags); omitting `--state` defaults to `blocked,done,error` when no other trigger (`--exit`/`--idle`/`--match`/`--prompt`) is specified.
- `--after-seq <N>` or `--change` prevents matching a stale status record from a prior command.
- `--timeout <SEC>` or `--timeout-ms <MS>` bounds the wait (`0` waits indefinitely).
- Exit codes:
  - `0` — matched (`{"WaitResult":{"pane_id":...,"matched":true,"timed_out":false,"summary":...,"reason":...,"exit_code":...,"matched_panes":[...],"matched_line":...}}`).
  - `124` — timed out (`"timed_out":true`).
  - `1` — daemon/protocol error (`{"Error":{"message":"..."}}`).

If `wait` returns `state: "Blocked"`, run `bmux read --pane <PANE_ID>` to inspect the prompt and confirm with the user before sending approval input.

## Attention queue

`bmux` ranks panes needing attention by `blocked` > unacknowledged `error` > unacknowledged `done`:

```sh
bmux --json attention
# -> {"Focused":{"ws_id":1,"pane_id":2}}
```

Note that `attention` moves the session's active focus and marks the target pane acknowledged; do not call it in background scripts unless the user asked to focus the next waiting pane.

## Safety rules

- **Do not run `bmux kill-server`** on the user's active session unless explicitly asked — it terminates all panes and removes the socket.
- **Use an isolated socket for tests or experiments:** `bmux --socket /tmp/bmux-test.sock --session test new ...` and clean up with `bmux --socket /tmp/bmux-test.sock kill-server`.
- **Do not close panes or workspaces you did not create** (`bmux pane close`, `bmux ws close`) unless explicitly requested.
- **Do not approve `blocked` permission prompts autonomously** — inspect the pane with `bmux read` and ask the user first.
