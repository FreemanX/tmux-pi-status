#!/bin/bash
# Maintain one pi status per tmux pane and aggregate those statuses into the
# per-window @pi_emojis option.
#
# Installed as ~/.tmux/pi_status_update.sh (a copy of or symlink to this file). It must work when
# invoked through a symlink, so it resolves its own path with python3 or perl
# realpath (macOS readlink has no -f).
#
# Usage:
#   pi_status_update.sh ready|working|blocked|waiting|clear
#   pi_status_update.sh --refresh-window <window_id>
#   pi_status_update.sh --idle-if-token <pane_id> <token>
#   pi_status_update.sh --gc-all [window_id]
#                                       drop dots from dead panes/processes
#                                       and clear stale state; run by the tmux
#                                       pane-exited / after-kill-pane hooks;
#                                       with a window id, only that window
#                                       is re-aggregated
#
# State files: $STATUS_DIR/<pane_id>, one line:
#   emoji|token|owner_pid|epoch
# A pane file is stale only when the pane is gone, or when the pane has no
# live pi process (itself or a descendant) AND the recorded owner_pid is dead.
# A live pi pane is never cleaned based on the recorded owner alone.
#
# Env:
#   PI_TMUX_STATUS_DIR           state dir (default $HOME/.tmux/pi_status/<socket>-<serverpid>
#                                when TMUX is set, else $HOME/.tmux/pi_status)
#   PI_TMUX_IDLE_AFTER_SECONDS   ready -> waiting delay (default 300, 0 off)
#   PI_TMUX_STATUS_SHAPE=square  use squares instead of circles
#   PI_TMUX_STATUS_LOG=<file>    append "epoch pane state" per accepted change
#
# Exit codes: 0 applied (or an intentional no-op); 1 with a stderr message on
# lock timeout (~4s), any tmux query failure (the cycle is skipped and all
# state is kept), an unresolvable pane, or bad arguments.
#
# Pi processes are matched by the name pi (pi sets its process title to pi).
set -u

command -v tmux >/dev/null 2>&1 || exit 0

# Pane ids repeat across tmux servers, so key the default state dir by the
# socket basename and server pid from TMUX, like the spool key.
default_status_dir() {
  local base="$HOME/.tmux/pi_status"
  local tmux="${TMUX:-}"
  if [ -n "$tmux" ]; then
    local socket="${tmux%%,*}"
    local rest="${tmux#*,}"
    local server_pid="${rest%%,*}"
    local name="${socket##*/}"
    if [ -n "$name" ] && [[ "$server_pid" =~ ^[0-9]+$ ]]; then
      name=$(printf '%s' "$name" | sed 's/[^A-Za-z0-9._+-]/_/g')
      printf '%s/%s-%s' "$base" "$name" "$server_pid"
      return 0
    fi
  fi
  printf '%s' "$base"
}

STATUS_DIR="${PI_TMUX_STATUS_DIR:-$(default_status_dir)}"
SELF="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$0" 2>/dev/null || perl -e 'use Cwd qw(realpath); print realpath($ARGV[0])' "$0" 2>/dev/null || printf '%s' "$0")"
IDLE_AFTER_SECONDS="${PI_TMUX_IDLE_AFTER_SECONDS:-300}"
LOG_FILE="${PI_TMUX_STATUS_LOG:-}"
mkdir -p "$STATUS_DIR"

# Dot shapes: circles by default, squares when
# PI_TMUX_STATUS_SHAPE=square so pi panes are distinguishable at a glance.
case "${PI_TMUX_STATUS_SHAPE:-circle}" in
  square)
    EMOJI_READY="🟩"; EMOJI_WORKING="🟨"; EMOJI_BLOCKED="🟥"; EMOJI_WAITING="⬜"
    ;;
  *)
    EMOJI_READY="🟢"; EMOJI_WORKING="🟡"; EMOJI_BLOCKED="🔴"; EMOJI_WAITING="⚪"
    ;;
esac

fail() {
  printf 'pi_status_update: %s\n' "$*" >&2
  exit 1
}

log_transition() { # $1=pane_id $2=state; off by default
  [ -n "$LOG_FILE" ] || return 0
  printf '%s %s %s\n' "$(date +%s)" "$1" "$2" >>"$LOG_FILE" 2>/dev/null || true
}

# Executable name of a pid. macOS ps prints comm as the full exec path when the
# program was started by path (e.g. /path/to/pi); Linux prints the bare name.
# Strip the directory so both compare as pi.
process_name() { # $1=pid
  local name
  name=$(ps -o comm= -p "$1" 2>/dev/null | tr -d ' ')
  printf '%s' "${name##*/}"
}

has_pi_ancestor() {
  local process_id=$$
  local command_name
  while [ -n "$process_id" ] && [ "$process_id" -gt 1 ] 2>/dev/null; do
    command_name=$(process_name "$process_id")
    case "$command_name" in
      pi)
        return 0
        ;;
    esac
    process_id=$(ps -o ppid= -p "$process_id" 2>/dev/null | tr -d ' ')
  done
  return 1
}

resolve_pane() {
  local pane="${TMUX_PANE:-}"
  local ancestors=" "
  local process_id
  local pane_id
  local pane_process_id

  if [ -n "$pane" ]; then
    # display-message exits 0 with EMPTY output for an unknown pane, so the id must be echoed back
    if [ "$(tmux display-message -t "$pane" -p '#{pane_id}' 2>/dev/null)" = "$pane" ]; then
      printf '%s' "$pane"
      return 0
    fi
    printf 'pi_status_update: TMUX_PANE=%s is not a pane of this tmux server\n' "$pane" >&2
    return 1
  fi

  # TMUX_PANE missing (e.g. launched under `env -i`): walk our own ancestry and
  # match a pane whose #{pane_pid} is one of our ancestors.
  process_id=$$
  while [ -n "$process_id" ] && [ "$process_id" -gt 1 ] 2>/dev/null; do
    ancestors="${ancestors}${process_id} "
    process_id=$(ps -o ppid= -p "$process_id" 2>/dev/null | tr -d ' ')
  done

  while read -r pane_id pane_process_id; do
    [ -n "$pane_id" ] || continue
    case "$pane_process_id" in ''|*[!0-9]*) continue ;; esac
    case "$ancestors" in
      *" $pane_process_id "*)
        # The fallback found our own pane; only a pi process may claim it.
        if has_pi_ancestor; then
          printf '%s' "$pane_id"
          return 0
        fi
        printf 'pi_status_update: refusing pane %s: TMUX_PANE is unset and the caller is not a pi process\n' "$pane_id" >&2
        return 1
        ;;
    esac
  done < <(tmux list-panes -a -F '#{pane_id} #{pane_pid}' 2>/dev/null)
  printf 'pi_status_update: cannot resolve a tmux pane (TMUX_PANE is unset and no ancestor pane found)\n' >&2
  return 1
}

find_owner_pid() {
  local process_id=$PPID
  local command_name
  local fallback=""

  while [ -n "$process_id" ] && [ "$process_id" -gt 1 ] 2>/dev/null; do
    fallback=$process_id
    command_name=$(process_name "$process_id")
    case "$command_name" in
      pi)
        printf '%s' "$process_id"
        return
        ;;
    esac
    process_id=$(ps -o ppid= -p "$process_id" 2>/dev/null | tr -d ' ')
  done

  printf '%s' "$fallback"
}

# 0 = the pane runs pi (itself or a descendant); 1 = certainly not;
# 2 = cannot tell (tmux or ps failed) - the caller must keep state.
pane_has_live_pi() {
  local pane=$1
  local pane_pid
  local table
  pane_pid=$(tmux display-message -t "$pane" -p '#{pane_pid}' 2>/dev/null) || return 2
  [ -n "$pane_pid" ] || return 2
  table=$(ps -eo pid=,ppid=,comm= 2>/dev/null) || return 2
  [ -n "$table" ] || return 2
  printf '%s\n' "$table" | awk -v root="$pane_pid" '
    # comm is the rest of the line, not $3: macOS prints the full exec path,
    # which may contain spaces ("/path with spaces/pi"); Linux prints the bare name.
    { pid=$1; ppid=$2; comm=$0; sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]+/, "", comm); sub(/[ \t]+$/, "", comm)
      sub(/.*\//, "", comm); kids[ppid]=kids[ppid] " " pid; name[pid]=comm }
    END {
      q[1]=root; seen[root]=1; head=1; tail=1
      while (head <= tail) {
        p=q[head++]
        c=name[p]
        if (c == "pi") exit 0
        n=split(kids[p], a, " ")
        for (i=1; i<=n; i++) if (a[i] != "" && !(a[i] in seen)) { seen[a[i]]=1; q[++tail]=a[i] }
      }
      exit 1
    }'
}

owner_allows_clear() { # $1=recorded owner_pid; 0 = caller is the owner, 3 = owner dead/unknown, 1 = live foreign owner
  local owner=${1:-}
  local process_id
  [ -z "$owner" ] && return 3
  kill -0 "$owner" 2>/dev/null || return 3
  process_id=$$
  while [ -n "$process_id" ] && [ "$process_id" -gt 1 ] 2>/dev/null; do
    [ "$process_id" = "$owner" ] && return 0
    process_id=$(ps -o ppid= -p "$process_id" 2>/dev/null | tr -d ' ')
  done
  return 1
}

gc_closed_panes() {
  # One server query decides everything: when the server cannot be queried,
  # every file is kept - a resolve error is not proof a pane is gone.
  local pane_list
  local file
  local pane_id
  pane_list=$(tmux list-panes -a -F '#{pane_id}' 2>/dev/null) || return 1
  shopt -s nullglob
  for file in "$STATUS_DIR"/%*; do
    pane_id=${file##*/}
    if ! printf '%s\n' "$pane_list" | grep -qxF "$pane_id"; then
      rm -f "$file"
      log_transition "$pane_id" clear
    fi
  done
  shopt -u nullglob
  return 0
}

aggregate_window() { # $1=window_id; 1 = skipped on tmux failure, state kept
  local window_id=$1
  local pane_list
  local emojis=""
  local pane_id
  local file
  local emoji
  local token
  local owner_pid
  local pi_check

  gc_closed_panes || {
    printf 'pi_status_update: cannot list panes, keeping state for window %s\n' "$window_id" >&2
    return 1
  }
  pane_list=$(tmux list-panes -t "$window_id" -F '#{pane_id}' 2>/dev/null) || {
    printf 'pi_status_update: cannot list panes of window %s, keeping state\n' "$window_id" >&2
    return 1
  }
  while read -r pane_id; do
    [ -n "$pane_id" ] || continue
    file="$STATUS_DIR/$pane_id"
    [ -f "$file" ] || continue
    IFS='|' read -r emoji token owner_pid _ < "$file" || continue
    if [ -n "${owner_pid:-}" ] && ! kill -0 "$owner_pid" 2>/dev/null; then
      pi_check=0
      pane_has_live_pi "$pane_id" || pi_check=$?
      if [ "$pi_check" -eq 1 ]; then
        rm -f "$file"
        log_transition "$pane_id" clear
        continue
      fi
      # pi_check 0 (live pi) or 2 (cannot tell): keep the file.
    fi
    emojis="${emojis}${emoji:-}"
  done <<<"$pane_list"

  tmux set-option -w -t "$window_id" @pi_emojis "$emojis" 2>/dev/null || {
    printf 'pi_status_update: cannot set option on window %s\n' "$window_id" >&2
    return 1
  }
  return 0
}

dir_age_seconds() { # $1=path; prints integer age in seconds, or nothing when stat fails
  local mtime now
  mtime=$(stat -c %Y "$1" 2>/dev/null) || mtime=$(stat -f %m "$1" 2>/dev/null) || return 0
  case "$mtime" in ''|*[!0-9]*) return 0 ;; esac
  now=$(date +%s)
  printf '%s' "$((now - mtime))"
}

process_start_time() { # $1=pid; trimmed lstart value or empty
  ps -o lstart= -p "$1" 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

lock_is_stale() {
  local owner=""
  local age
  local recorded
  local current
  owner=$(cat "$LOCK_DIR/owner" 2>/dev/null || true)
  case "$owner" in
    ''|*[!0-9]*)
      # A holder killed between mkdir and writing its owner leaves an empty
      # owner; treat it as stale once it is old enough to be a failed acquire.
      age=$(dir_age_seconds "$LOCK_DIR")
      [ -n "$age" ] && [ "$age" -ge 5 ]
      return
      ;;
  esac
  if ! kill -0 "$owner" 2>/dev/null; then
    return 0
  fi
  # PID reuse: when the lock records its holder's start time, a live pid with
  # a different start time is a different process.
  recorded=$(cat "$LOCK_DIR/start" 2>/dev/null || true)
  if [ -n "$recorded" ]; then
    current=$(process_start_time "$owner")
    if [ -n "$current" ] && [ "$current" != "$recorded" ]; then
      return 0
    fi
  fi
  return 1
}

with_lock() {
  # mkdir lock dir (no file-lock binary on macOS): we own it once mkdir succeeds.
  # A lock left by a dead owner (or an old ownerless lock) is stolen under a
  # short-lived steal mutex so two waiters cannot delete a freshly taken lock.
  # A live owner makes us wait ~4s.
  LOCK_DIR="$STATUS_DIR/.lock.d"
  local steal_dir="$STATUS_DIR/.lock.steal.d"
  local attempts=0
  local started
  local mutex_age
  while :; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '%s' "$$" > "$LOCK_DIR/owner" 2>/dev/null || true
      started=$(process_start_time "$$")
      [ -n "$started" ] && printf '%s' "$started" > "$LOCK_DIR/start" 2>/dev/null || true
      trap 'rm -rf "$LOCK_DIR"' EXIT
      return 0
    fi
    if lock_is_stale; then
      if mkdir "$steal_dir" 2>/dev/null; then
        if lock_is_stale; then
          rm -rf "$LOCK_DIR"
        fi
        rmdir "$steal_dir" 2>/dev/null || rm -rf "$steal_dir"
        continue
      fi
      mutex_age=$(dir_age_seconds "$steal_dir")
      if [ -n "$mutex_age" ] && [ "$mutex_age" -ge 5 ]; then
        rm -rf "$steal_dir"
        continue
      fi
    fi
    attempts=$((attempts + 1))
    [ "$attempts" -gt 8 ] && fail "cannot take lock $LOCK_DIR within 4s"
    sleep 0.5
  done
}

refresh_window() {
  local window_id=${1:-}
  [ -n "$window_id" ] || fail "--refresh-window needs a window id"
  with_lock
  aggregate_window "$window_id" || exit 1
}

# Re-aggregate every window (or one window when given): drops dots whose pane
# is gone or whose pi process died (crash, machine shut down, or status files restored
# from a stale copy).
gc_all() {
  local only_window=${1:-}
  local window_id
  local windows
  local failed=0
  with_lock
  if [ -n "$only_window" ]; then
    aggregate_window "$only_window" || exit 1
    return 0
  fi
  windows=$(tmux list-windows -a -F '#{window_id}' 2>/dev/null) || fail "cannot list windows"
  while read -r window_id; do
    [ -n "$window_id" ] || continue
    aggregate_window "$window_id" || failed=1
  done <<<"$windows"
  [ "$failed" -eq 0 ] || exit 1
}

set_idle_if_unchanged() {
  local pane=${1:-}
  local expected_token=${2:-}
  local file
  local emoji
  local token
  local owner_pid
  local window_id
  local temporary_file
  local pi_check

  { [ -n "$pane" ] && [ -n "$expected_token" ]; } || fail "--idle-if-token needs a pane id and a token"
  file="$STATUS_DIR/$pane"
  with_lock
  [ -f "$file" ] || exit 0
  IFS='|' read -r emoji token owner_pid _ < "$file" || exit 0
  [ "$emoji" = "$EMOJI_READY" ] && [ "$token" = "$expected_token" ] || exit 0
  if [ -n "${owner_pid:-}" ] && ! kill -0 "$owner_pid" 2>/dev/null; then
    pi_check=0
    pane_has_live_pi "$pane" || pi_check=$?
    if [ "$pi_check" -eq 2 ]; then
      fail "cannot check pane $pane, keeping state"
    fi
    if [ "$pi_check" -eq 1 ]; then
      rm -f "$file"
      log_transition "$pane" clear
      if window_id=$(tmux display-message -t "$pane" -p '#{window_id}' 2>/dev/null); then
        aggregate_window "$window_id" || exit 1
      fi
      exit 0
    fi
    # Live pi in the pane: fall through to the downgrade below.
  fi

  temporary_file="$file.tmp.$$"
  printf '%s|%s|%s|%s\n' "$EMOJI_WAITING" "$token" "$owner_pid" "$(date +%s)" > "$temporary_file"
  mv -f "$temporary_file" "$file"
  log_transition "$pane" waiting
  window_id=$(tmux display-message -t "$pane" -p '#{window_id}' 2>/dev/null) || fail "cannot resolve window for pane $pane"
  aggregate_window "$window_id" || exit 1
}

case "${1:-}" in
  --refresh-window)
    refresh_window "${2:-}"
    exit 0
    ;;
  --idle-if-token)
    set_idle_if_unchanged "${2:-}" "${3:-}"
    exit 0
    ;;
  --gc-all)
    gc_all "${2:-}"
    exit 0
    ;;
esac

STATE=${1:-}
[ -n "$STATE" ] || fail "usage: pi_status_update.sh <ready|working|blocked|waiting|clear|--refresh-window <window>|--gc-all [window]|--idle-if-token <pane> <token>>"
PANE=$(resolve_pane) || exit 1
[ -n "$PANE" ] || fail "cannot resolve a tmux pane"
WINDOW_ID=$(tmux display-message -t "$PANE" -p '#{window_id}' 2>/dev/null) || fail "cannot resolve window for pane $PANE"
[ -n "$WINDOW_ID" ] || fail "cannot resolve window for pane $PANE"

case "$STATE" in
  ready) EMOJI="$EMOJI_READY" ;;
  working) EMOJI="$EMOJI_WORKING" ;;
  blocked) EMOJI="$EMOJI_BLOCKED" ;;
  waiting) EMOJI="$EMOJI_WAITING" ;;
  clear) EMOJI="" ;;
  *) fail "unknown state: $STATE" ;;
esac

with_lock
FILE="$STATUS_DIR/$PANE"
if [ -z "$EMOJI" ]; then
  # Guarded clear: a late shutdown from an old incarnation must not delete a
  # newer incarnation's file. Delete when the clear comes from the owner itself
  # (in our ancestry), or when the recorded owner is dead (or unknown) AND the
  # pane no longer runs pi.
  if [ -f "$FILE" ]; then
    IFS='|' read -r _ _ CLEAR_OWNER _ < "$FILE" || CLEAR_OWNER=""
    owner_allows_clear "$CLEAR_OWNER"
    case $? in
      0) DELETE_ON_CLEAR=1 ;; # the owner itself is shutting down
      3) # owner dead or unknown: only delete when no pi is left in the pane; a live pi (or "cannot tell")
         # keeps its dot, the next write or the hooks heal a truly stale file
         pane_has_live_pi "$PANE"
         [ $? -eq 1 ] && DELETE_ON_CLEAR=1 ;;
    esac
    if [ "${DELETE_ON_CLEAR:-0}" = 1 ]; then
      rm -f "$FILE"
      log_transition "$PANE" clear
    fi
  fi
else
  OWNER_PID=$(find_owner_pid)
  TOKEN="$(date +%s)-${OWNER_PID:-0}-$$"
  TEMPORARY_FILE="$FILE.tmp.$$"
  printf '%s|%s|%s|%s\n' "$EMOJI" "$TOKEN" "$OWNER_PID" "$(date +%s)" > "$TEMPORARY_FILE"
  mv -f "$TEMPORARY_FILE" "$FILE"
  log_transition "$PANE" "$STATE"
fi
aggregate_window "$WINDOW_ID" || exit 1

# After going idle, downgrade 🟢 -> ⚪ once the session has been quiet for a
# while (unless something changed the dot in the meantime, hence the token).
# The sleeper re-invokes this script by its resolved path, with the current
# TMUX context and status env carried over so it reaches the same server.
if [ "$STATE" = "ready" ] && [[ "$IDLE_AFTER_SECONDS" =~ ^[0-9]+$ ]] && [ "$IDLE_AFTER_SECONDS" -gt 0 ]; then
  IDLE_ENV_Q=""
  if [ -n "${TMUX:-}" ]; then
    printf -v _Q '%q' "$TMUX"
    IDLE_ENV_Q="${IDLE_ENV_Q}TMUX=${_Q} "
  fi
  if [ -n "${PI_TMUX_STATUS_DIR:-}" ]; then
    printf -v _Q '%q' "$PI_TMUX_STATUS_DIR"
    IDLE_ENV_Q="${IDLE_ENV_Q}PI_TMUX_STATUS_DIR=${_Q} "
  fi
  if [ -n "${PI_TMUX_STATUS_LOG:-}" ]; then
    printf -v _Q '%q' "$PI_TMUX_STATUS_LOG"
    IDLE_ENV_Q="${IDLE_ENV_Q}PI_TMUX_STATUS_LOG=${_Q} "
  fi
  if [ "${PI_TMUX_STATUS_SHAPE:-circle}" = "square" ]; then
    IDLE_ENV_Q="${IDLE_ENV_Q}PI_TMUX_STATUS_SHAPE=square "
  fi
  printf -v IDLE_COMMAND 'sleep %q; %s%q --idle-if-token %q %q' \
    "$IDLE_AFTER_SECONDS" "$IDLE_ENV_Q" "$SELF" "$PANE" "$TOKEN"
  tmux run-shell -b "$IDLE_COMMAND" 2>/dev/null || true
fi
