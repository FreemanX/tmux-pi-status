# pi-tmux-status

Show the state of every pi session in the tmux window list.

## What it does

pi-tmux-status shows the state of every pi session in the tmux window list. Each tmux window that runs a pi session gets a colored status dot, so you can see at a glance which sessions are working, waiting on you, finished, or failed.

The agent status maps to these window dots:

| Dot | Square (`PI_TMUX_STATUS_SHAPE=square`) | Agent status |
| --- | --- | --- |
| 🟡 | 🟨 | Working (`working`) |
| 🔴 | 🟥 | Blocked or error (`blocked`, `error`) |
| 🟢 | 🟩 | Ready (`done`, `idle`) |
| ⚪ | ⬜ | Waiting (ready after `PI_TMUX_IDLE_AFTER_SECONDS`, default 300, `0` off) |
| none | none | Removed (`clear` / process exit) |

- **Drive or log.** In drive mode (`PI_OSC_STATUS=drive`) the extension updates the tmux window dots. In the default log mode it only writes status records and leaves the dots untouched; `0` turns the extension off.
- **Per-pane status record.** Each status report also writes a small JSON record for the pane, so other tools can read the current state from the spool directory.
- **Watchdog.** If pi sends no status reports for 15 seconds after session start, the extension warns about missing `PI_PROGRAM_STATUS=1` or a changed pi output format.
- **Scope.** The extension does no work when `TMUX` is unset or `PI_TMUX_PI_STATUS_EXT=0`.

## Install

Install the pi package:

```
pi install git:github.com/FreemanX/pi-tmux-status
```

Drive mode uses the bundled `tmux/pi_status_update.sh` when `~/.tmux/pi_status_update.sh` is missing. Install the script at `~/.tmux/pi_status_update.sh` so the tmux `--gc-all` hooks can call it too:

```
mkdir -p ~/.tmux
curl -fsSL https://raw.githubusercontent.com/FreemanX/pi-tmux-status/v1.0.0/tmux/pi_status_update.sh -o ~/.tmux/pi_status_update.sh
chmod +x ~/.tmux/pi_status_update.sh
```

From a local clone, `cp tmux/pi_status_update.sh ~/.tmux/pi_status_update.sh` also works (the script resolves its own path through python3 or perl realpath when invoked through a symlink).

Add these tmux config lines (in `~/.tmux.conf`, or `~/.tmux.conf.local` with Oh My Tmux):

```
set-environment -g PI_PROGRAM_STATUS 1
set-environment -g PI_OSC_STATUS drive
set-hook -g 'pane-exited[75]' 'run-shell -b "$HOME/.tmux/pi_status_update.sh --gc-all"'
set-hook -g 'after-kill-pane[75]' 'run-shell -b "$HOME/.tmux/pi_status_update.sh --gc-all"'
```

Then append `#{?#{@pi_emojis}, #{@pi_emojis},}` to `window-status-format` and `window-status-current-format` so the dots show in the window list. With Oh My Tmux these are `tmux_conf_theme_window_status_format` and `tmux_conf_theme_window_status_current_format`. The fixed hook index `[75]` leaves your own hooks alone and does not pile up when the config is sourced again.

Reload the tmux config (`tmux source-file <config>`). Then open a new pane or window (or run `export PI_PROGRAM_STATUS=1 PI_OSC_STATUS=drive` in an existing shell) and start pi there. `set-environment -g` reaches only panes created afterwards, and pi reads `PI_PROGRAM_STATUS` only at start.

## Usage

![Real Pi TUI session in tmux: a prompt and OK reply with the pi-tmux-status extension loaded, and a green ready dot in the tmux window bar](docs/screenshot.png)

*Real Pi TUI session in tmux after a prompt; the tmux window bar shows the green pi-tmux-status ready dot for the pi window.*

Start pi inside tmux with `PI_OSC_STATUS=drive` (the tmux config line above sets it). Each pi pane contributes its dot to the window list through `@pi_emojis`. In the screenshot, the tmux window bar at the bottom shows the green ready dot for the pi window while the session is idle; while it works the dot is yellow, and when it is blocked or errors the dot is red. The spool record and dot stay in place while pi is suspended (Ctrl+Z) or opens an external editor (Ctrl+G); they are cleared when the pi process exits.

The extension also writes the per-pane spool record, readable as JSON at:

```
${XDG_CACHE_HOME:-~/.cache}/pi-status/<socket>-<serverpid>-<pane>
```

The record has the fields `schema_version`, `app`, `state`, `kind`, `msg`, `ts`, `pid`, and `session_id`. Example record:

```
{"schema_version":1,"app":"pi","state":"done","kind":null,"msg":null,"ts":1797653633609,"pid":68215,"session_id":"01a28c81-728c-74e9-8410-6c2a98525ac9"}
```

The tmux script can be called directly:

```
~/.tmux/pi_status_update.sh ready|working|blocked|waiting|clear
~/.tmux/pi_status_update.sh --refresh-window <window_id>
~/.tmux/pi_status_update.sh --idle-if-token <pane_id> <token>
~/.tmux/pi_status_update.sh --gc-all [window_id]
```

Exit codes are 0 for an applied change (or an intentional no-op) and 1 with a stderr message on a lock timeout (about 4 seconds), a tmux query failure (the cycle is skipped and all state is kept), an unresolvable pane, or bad arguments. `--gc-all` drops dots from dead panes or processes; with a window id only that window is re-aggregated. See [docs/pi-status-script.md](docs/pi-status-script.md) for the script contract and [docs/pi-tmux-status.md](docs/pi-tmux-status.md) for the extension notes.

## Requirements

- pi 1.1.0 or newer with extension support (OSC 7501 reports arrived in pi 1.1.0; tested with pi 1.11.0).
- tmux.
- bash, for `tmux/pi_status_update.sh`.
- macOS or Linux. The script is portable shell: it resolves its own path with `python3` or `perl` realpath when available (no GNU `readlink -f`), and it uses a `mkdir` lock directory (no file-lock binary).
- A terminal that renders the dot characters (Unicode circles by default; squares with `PI_TMUX_STATUS_SHAPE=square`).

## Configuration

Extension environment variables:

| Variable | Meaning |
| --- | --- |
| `PI_OSC_STATUS` | Mode: `log` (default), `drive`, or `0` (off). Anything else behaves as `log`. |
| `PI_PROGRAM_STATUS` | Set to `1` in pi's environment, otherwise pi sends no reports. |
| `PI_TMUX_PI_STATUS_EXT` | Set to `0` to disable the extension. |
| `PI_STATUS_SPOOL_DIR` | Spool directory (default `${XDG_CACHE_HOME:-~/.cache}/pi-status`). |
| `PI_TMUX_STATUS_SCRIPT` | Dots script path (default `~/.tmux/pi_status_update.sh` when present, else the bundled `tmux/pi_status_update.sh`). |

Script environment variables:

| Variable | Meaning |
| --- | --- |
| `PI_TMUX_STATUS_DIR` | State directory (default `$HOME/.tmux/pi_status/<socket>-<serverpid>` when `TMUX` is set, else `$HOME/.tmux/pi_status`). |
| `PI_TMUX_IDLE_AFTER_SECONDS` | Ready to waiting delay in seconds (default 300, `0` off). |
| `PI_TMUX_STATUS_SHAPE` | `square` uses squares instead of circles. |
| `PI_TMUX_STATUS_LOG` | File path; append `epoch pane state` for each accepted change. |

## Design

![Architecture](docs/architecture.svg)

pi reports its own state on stdout as OSC 7501 when `PI_PROGRAM_STATUS=1` is set (without it pi reports only after the terminal answers the OSC 7501 support query, which tmux does not forward); this package taps those reports, writes one status record per pane, and in drive mode turns them into tmux window dots.

### Files layout

- `extensions/pi-tmux-status.ts` - pi extension entry point (declared in `pi.extensions` in `package.json`).
- `extensions/lib/osc7501.mjs`, `extensions/lib/pane-status-spool.mjs`, `extensions/lib/tmux-status-retry.mjs` - report parser, spool record writer, and script retry helper, with `.test.mjs` suites.
- `extensions/shared/load-lib.ts` - reload-safe library staging.
- `tmux/pi_status_update.sh` - tmux state files and window dots script.
- `docs/pi-tmux-status.md`, `docs/pi-status-script.md` - extension notes and script contract.

### OSC 7501 reports

pi 1.1.0 and newer reports its state on stdout as `ESC ] 7501 ; state=... ST` (or BEL-terminated). `state` is `working`, `blocked`, `done`, `error`, `idle`, or `clear` when the TUI stops (on exit, Ctrl+Z suspend, or external editor). Dialogs report `blocked` with the dialog title. Payload fields are `state=`, `app=pi`, `kind=`, and `msg=` (standard base64 UTF-8); at startup with no `PI_PROGRAM_STATUS` pi sends a query (`?`) instead of reports. Reports are sent when `PI_PROGRAM_STATUS=1` is in pi's environment; otherwise pi reports only after the terminal answers the support query, which tmux does not forward.

### Extension tap

`extensions/pi-tmux-status.ts` wraps `process.stdout.write` (observe only: every chunk passes through unchanged) and parses complete reports with `extensions/lib/osc7501.mjs`. The parser handles reports split across chunks, both terminators, duplicate suppression of identical events, and a bounded unterminated remainder (about 4096 bytes) that resyncs on overflow after complete reports are extracted.

### Per-pane spool

Each mapped report writes one JSON record for the current pane: `{schema_version:1, app, state, kind, msg, ts, pid, session_id}` (msg decoded and bounded to 2048 UTF-8 bytes) to `${XDG_CACHE_HOME:-~/.cache}/pi-status/<socket>-<serverpid>-<pane>`. Writes use a unique temp file plus rename (atomic replace), file mode 0600, and directory mode 0700. The file is removed on process exit. The tap keeps the last report on a shared record that survives `/reload`, and rewrites it at `session_start` with the current session id, including after `/new`, `/resume`, and `/fork`.

### tmux window dots (drive mode)

In drive mode the extension runs `bash <script> <dot>` with `TMUX_PANE` preserved. `<script>` is `PI_TMUX_STATUS_SCRIPT`, else `~/.tmux/pi_status_update.sh` when present, else the bundled `tmux/pi_status_update.sh`. `extensions/lib/tmux-status-retry.mjs` retries once on a resolved nonzero exit (for example lock contention); a killed/timeout result (`killed: true`) or a rejected call is not retried, and the child_process fallback rejects on timeout or spawn error. The script keeps one state file per pane in the default state dir `~/.tmux/pi_status/<socket>-<serverpid>/<pane_id>` (one line: `emoji|token|owner_pid|epoch`; the flat `~/.tmux/pi_status/<pane_id>` when `TMUX` is unset), aggregates them, and sets the per-window tmux option `@pi_emojis`. It drops state for panes that are gone or no longer run pi. Process-exit clear runs synchronously, also with one retry; temporary TUI stops keep the spool and dot.

### State to dot mapping

working -> yellow (working), blocked/error -> red (blocked), done/idle -> green (ready), clear -> removed. After `PI_TMUX_IDLE_AFTER_SECONDS` (default 300, 0 off) a ready dot downgrades to white (waiting), unless the token changed in the meantime.

### Watchdog

15 seconds after session start in TUI mode, if the tap has seen no report from this process (tracked on the shared tap record and by the spool record), the extension shows a warning: missing `PI_PROGRAM_STATUS=1` or a changed pi output format. The watchdog timer is cleared on `session_shutdown`.

### Modes

`PI_OSC_STATUS` unset or `log` (default) = spool only, dots untouched; `drive` = spool and drive the dots; `0` = off. Anything else behaves as `log`. Change the mode with `/reload` or a pi restart. There is no `/command`. The extension does no work when `TMUX` is unset or `PI_TMUX_PI_STATUS_EXT=0`. `clear` reports from temporary TUI stops (Ctrl+Z, external editor) are ignored; the spool file and dot are removed synchronously at process exit.

### Reload-safe library loading

`extensions/shared/load-lib.ts` copies the `extensions/lib/*.mjs` modules into a private per-user temp directory named by a content hash, so `/reload` picks up library edits. An edit to `load-lib.ts` itself needs a pi restart.

### Limits

- Mode changes need `/reload` or a pi restart; there is no `/command`.
- The extension does no work when `TMUX` is unset, `PI_TMUX_PI_STATUS_EXT=0`, or `PI_OSC_STATUS=0`.
- Temporary TUI stops (Ctrl+Z suspend, external editor Ctrl+G) emit `clear`; the spool and dot stay until the pi process exits. A hard kill (SIGKILL) leaves stale state that the next update or `--gc-all` cleans up.
- A held script lock makes a write fail after about 4 seconds with exit 1, dots unchanged. The extension retries once on a resolved nonzero exit. A lock with no owner is treated as stale after 5 seconds.
- If tmux cannot be queried, the script skips the cycle and keeps all state. If `tmux` is not in `PATH`, the script exits 0 silently.
- Spool consumers must treat a stale `ts` or a dead `pid` as unknown, never clear, and sanitize `msg` before display.
- A pane state file is stale only when the pane is gone, or when the pane has no live pi process (itself or a descendant) and the recorded `owner_pid` is dead. When the script is called by hand from a shell with no pi ancestor, the recorded owner is its topmost ancestor (often the tmux server), so an idle dot does not age out.
- Reports are matched by app name `pi` and the script matches processes named `pi`; rebranded builds with a different app or process name are not recognized.
- Without `PI_PROGRAM_STATUS=1` in pi's environment under tmux, pi sends no reports; the watchdog warns 15 seconds after session start.

## License

MIT. See [LICENSE](LICENSE).
