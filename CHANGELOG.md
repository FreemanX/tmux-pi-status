# Changelog

Notable changes to pi-tmux-status.

## [1.0.0] - 2026-12-19

Initial open-source release.

- Shows per-window tmux status dots for pi sessions from pi OSC 7501 reports.
- Taps stdout without changing output and writes an atomic per-pane JSON spool record.
- Provides the portable `tmux/pi_status_update.sh` dots and `--gc-all` script.
- Supports drive and log modes, idle downgrade, watchdog, and reload-safe library loading.
