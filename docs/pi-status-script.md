# pi_status_update.sh contract

Maintain one pi status per tmux pane and aggregate those statuses into the
per-window @pi_emojis option.

Usage:

  pi_status_update.sh ready|working|blocked|waiting|clear
  pi_status_update.sh --refresh-window <window_id>
  pi_status_update.sh --idle-if-token <pane_id> <token>
  pi_status_update.sh --gc-all [window_id]

`--gc-all` drops dots for gone panes or dead pi processes and clears stale
state. The tmux `pane-exited` / `after-kill-pane` hooks run it; it can also
be called by hand.

State files: $STATUS_DIR/<pane_id>, one line: emoji|token|owner_pid|epoch.
The default state dir is
$HOME/.tmux/pi_status/<socket-basename>-<serverpid> when TMUX is set (pane
ids repeat across tmux servers), else $HOME/.tmux/pi_status.
A pane file is stale only when the pane is gone, or when the pane has no
live pi process (itself or a descendant) AND the recorded owner_pid is dead.
A live pi pane is never cleaned based on the recorded owner alone.

Env:

- PI_TMUX_STATUS_DIR: state dir (default as above).
- PI_TMUX_IDLE_AFTER_SECONDS: ready -> waiting delay (default 300, 0 off).
- PI_TMUX_STATUS_SHAPE=square: use squares instead of circles.
- PI_TMUX_STATUS_LOG=<file>: append "epoch pane state" per accepted change.

Exit codes: 0 applied (or an intentional no-op); 1 with a stderr message on
lock timeout (~4s), any tmux query failure (the cycle is skipped and all
state is kept), an unresolvable pane, or bad arguments.

Lock: a mkdir lock dir ($STATUS_DIR/.lock.d) with an owner pid file and the
holder's process start time. A holder killed without releasing leaves the
dir; the next writer steals it when the recorded pid is dead or its start
time differs, under a short-lived steal mutex ($STATUS_DIR/.lock.steal.d) so
two waiters cannot delete a freshly taken lock. A lock with a missing or
empty owner is stale after 5 seconds. A live owner makes the writer wait and
fail after about 4 seconds. There is no file-lock binary on macOS, so the
script never calls one.

Owner lookup: find_owner_pid walks ancestors for a process named pi. When
the script is called by hand from a shell with no pi ancestor, the recorded
owner is its topmost ancestor (often the tmux server), so that dot does not
age out. Pi processes are matched by the name pi; a rebranded build with a
different process name is not recognized.

The script resolves its own path with python3 or perl realpath (macOS
readlink has no -f). It needs bash and tmux only.
