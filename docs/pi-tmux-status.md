# pi-tmux-status

pi 1.1.0 or newer reports its state on stdout as OSC 7501 (working, blocked,
done, error, idle, clear when the TUI stops) when PI_PROGRAM_STATUS=1 is set.
Without that variable pi reports only after the terminal answers the OSC 7501
support query; tmux does not forward it. The pi-tmux-status extension taps
process.stdout.write (observe only), parses the reports with
lib/osc7501.mjs, and writes the per-pane spool file
(lib/pane-status-spool.mjs). In drive mode it also drives the tmux window
dots through the dots script (bundled tmux/pi_status_update.sh, or the
installed ~/.tmux/pi_status_update.sh when present).

clear is handled at process exit. pi-tui also sends clear when terminal.stop()
runs for Ctrl+Z suspend or the external editor; the spool file and dot stay
in place until the pi process exits, when they are removed synchronously.

Modes (PI_OSC_STATUS): unset or 'log' (default) = spool, dots untouched;
'drive' = also drive the dots; '0' = off. Anything else behaves as 'log'. No
work at all when TMUX is unset or PI_TMUX_PI_STATUS_EXT=0. Change the mode
with /reload or a pi restart. There is no /command.

The tap keeps the last report on a shared record across /reloads and rewrites
the spool at session_start with the current session id, including after /new,
/resume and /fork. The watchdog only warns in TUI mode, checks the shared tap
record (and the spool as a fallback), and its timer is cleared on
session_shutdown. Reports are matched by app name pi; a rebranded build with a
different APP_NAME is not recognized.

Env:

- PI_OSC_STATUS=log|drive|0: mode (default log).
- PI_PROGRAM_STATUS=1: must be in pi's env under tmux or pi sends no reports.
- PI_TMUX_PI_STATUS_EXT=0: disable this extension.
- PI_STATUS_SPOOL_DIR=<dir>: spool location (default
  ${XDG_CACHE_HOME:-~/.cache}/pi-status).
- PI_TMUX_STATUS_SCRIPT=<path>: dots script (default
  ~/.tmux/pi_status_update.sh when present, else the bundled
  tmux/pi_status_update.sh).

The dots script is portable shell: it resolves its own path without GNU
readlink, and takes its lock with a mkdir lock dir (no file-lock binary on
macOS). State is kept per tmux server in
$HOME/.tmux/pi_status/<socket>-<serverpid>/<pane_id>. A held lock makes a
write fail after about 4 seconds, dots unchanged; a lock with no owner is
stale after 5 seconds. See docs/pi-status-script.md for the script contract.

Setup: drive mode falls back to the bundled script, so only the tmux gc hooks
need ~/.tmux/pi_status_update.sh installed. Fetch the script from the release
tag (or copy it from a clone) and make it executable:

  mkdir -p ~/.tmux &&
  curl -fsSL https://raw.githubusercontent.com/FreemanX/pi-tmux-status/v1.0.0/tmux/pi_status_update.sh -o ~/.tmux/pi_status_update.sh &&
  chmod +x ~/.tmux/pi_status_update.sh

The tmux config lines (env, hooks, dots in the window list) are in the
README.
