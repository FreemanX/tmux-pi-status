/**
 * pi-tmux-status: pi's own OSC 7501 state reports drive the spool, and in drive mode the dots.
 *
 * pi 1.1.0+ reports its state on stdout as OSC 7501 (working|blocked|done|error|idle,
 * clear when the TUI stops; dialogs report blocked with the dialog title) when
 * PI_PROGRAM_STATUS=1 is set. Without that variable pi reports only after the terminal
 * answers the OSC 7501 support query, which tmux does not forward. This extension taps
 * process.stdout.write (observe only: every chunk passes through to the original writer
 * unchanged), parses the reports with lib/osc7501.mjs, and writes the per-pane spool file
 * (lib/pane-status-spool.mjs). In drive mode it additionally drives the tmux window dots
 * through ~/.tmux/pi_status_update.sh, falling back to the bundled script.
 *
 * clear is handled at process exit: pi-tui also sends clear while the TUI is stopped for
 * Ctrl+Z or the external editor, and those temporary stops keep the spool and dot.
 *
 * Modes (PI_OSC_STATUS): unset or 'log' (default) = spool, dots untouched;
 * 'drive' = also drive the dots; '0' = off. Anything else behaves as 'log'. No work at
 * all when TMUX is unset or PI_TMUX_PI_STATUS_EXT=0. Change the mode with /reload
 * or a pi restart. There is no /command.
 *
 * Env:
 *   PI_OSC_STATUS=log|drive|0    mode (default log)
 *   PI_PROGRAM_STATUS=1           must be in pi's env under tmux or pi sends no reports
 *   PI_TMUX_PI_STATUS_EXT=0       disable this extension
 *   PI_STATUS_SPOOL_DIR=<dir>     spool location (default ${XDG_CACHE_HOME:-~/.cache}/pi-status)
 *   PI_TMUX_STATUS_SCRIPT=<path>  dots script (default ~/.tmux/pi_status_update.sh, else bundled)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLib } from "./shared/load-lib.ts";

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const LIB = join(EXT_DIR, "lib");
type OscCore = typeof import("./lib/osc7501.mjs");
type SpoolCore = typeof import("./lib/pane-status-spool.mjs");
type RetryCore = typeof import("./lib/tmux-status-retry.mjs");

const TAP_KEY = Symbol.for("pi.piTmuxStatus.stdoutTap");
const SCRIPT_DEFAULT = join(homedir(), ".tmux", "pi_status_update.sh");
const SCRIPT_BUNDLED = join(EXT_DIR, "..", "tmux", "pi_status_update.sh");
const WATCHDOG_MS = 15000;
const EXEC_TIMEOUT_MS = 5000;

const DOT_OF: Record<string, string> = {
  working: "working",
  blocked: "blocked",
  error: "blocked",
  done: "ready",
  idle: "ready",
};

interface StatusEvent {
  state: string;
  app?: string;
  kind?: string;
  msg?: string;
}

interface TapRecord {
  original: (...args: unknown[]) => unknown;
  wrapper: (...args: unknown[]) => unknown;
  handle: (chunk: unknown) => void;
  sawReport: boolean;
  lastRecord: StatusEvent | null;
  exitCleanup: (() => void) | null;
  exitHooked: boolean;
  warnedMissingScript: boolean;
}

type TappedStdout = {
  write: (...args: unknown[]) => unknown;
} & Record<symbol, TapRecord | undefined>;

export default async function (pi: ExtensionAPI): Promise<void> {
  const stdout = process.stdout as unknown as TappedStdout;
  const deactivateExistingTap = (): void => {
    const existing = stdout[TAP_KEY];
    if (existing && stdout.write === existing.wrapper) existing.handle = () => {};
  };
  if (!process.env.TMUX) {
    deactivateExistingTap();
    return;
  }
  if (process.env.PI_TMUX_PI_STATUS_EXT === "0") {
    deactivateExistingTap();
    return;
  }
  const mode = process.env.PI_OSC_STATUS ?? "log";
  if (mode === "0") {
    deactivateExistingTap();
    return;
  }
  const drive = mode === "drive";

  const osc = await loadLib<OscCore>(LIB, "osc7501.mjs");
  const spool = await loadLib<SpoolCore>(LIB, "pane-status-spool.mjs");
  if (!osc || !spool) return; // a lib failed to load: inert, pi unaffected
  // Drive-only: without the retry helper dots still run, with a single attempt.
  const retry = drive ? await loadLib<RetryCore>(LIB, "tmux-status-retry.mjs") : null;

  const script =
    process.env.PI_TMUX_STATUS_SCRIPT || (existsSync(SCRIPT_DEFAULT) ? SCRIPT_DEFAULT : SCRIPT_BUNDLED);
  const scriptFound = existsSync(script);
  const canDrive = drive && scriptFound;
  const missingScript = drive && !scriptFound;
  const hasExec = typeof (pi as unknown as { exec?: unknown }).exec === "function";
  let queue: Promise<unknown> = Promise.resolve();

  const scriptEnv = () => ({ ...process.env, TMUX_PANE: process.env.TMUX_PANE ?? "" });

  // child_process fallback for runtimes without pi.exec: resolves {code} on exit,
  // rejects on timeout/spawn error (never retried, same as a pi.exec killed result).
  const spawnBash = (state: string): Promise<{ code: number }> =>
    new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn("bash", [script, state], { env: scriptEnv(), stdio: "ignore" });
      } catch (err) {
        reject(err);
        return;
      }
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone; the close handler below settles the promise.
        }
      }, EXEC_TIMEOUT_MS);
      timer.unref();
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error("pi_status_update.sh timed out"));
        else resolve({ code: code ?? 1 });
      });
    });

  // Process-exit cleanup runs synchronously: pi exits before a queued async
  // update could run. pi-tui sends clear whenever terminal.stop() runs (Ctrl+Z
  // suspend, external editor, exit), so this is called from the exit hook and
  // not on every clear report. One retry on a resolved nonzero exit, never on
  // timeout/spawn error.
  const runDotsSyncClear = (): void => {
    const attempt = (): { code: number } => {
      const r = spawnSync("bash", [script, "clear"], {
        env: scriptEnv(),
        timeout: EXEC_TIMEOUT_MS,
        stdio: "ignore",
      });
      if (r.error) throw r.error;
      return { code: r.status ?? 1 };
    };
    try {
      if (attempt().code !== 0) attempt();
    } catch {
      // Clear failures never reach pi's shutdown.
    }
  };

  const runDots = (state: string): void => {
    if (!canDrive) return;
    const attempt = () =>
      hasExec ? pi.exec("bash", [script, state], { timeout: EXEC_TIMEOUT_MS }) : spawnBash(state);
    queue = queue.then(() => (retry ? retry.runWithOneRetry(attempt) : attempt())).catch(() => undefined);
  };

  const parser = osc.createOsc7501Parser();
  let sessionId: string | null = null;
  let activeRecord: TapRecord | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let notified = false;

  const handleEvent = (event: StatusEvent): void => {
    // clear arrives on exit but also when the TUI stops for Ctrl+Z or the
    // external editor. Keep the spool and dot until the process exits.
    if (event.state === "clear") return;
    const dot = DOT_OF[event.state];
    if (dot === undefined) return; // future pi state: the tap works, nothing maps it yet
    try {
      spool.writeSpool({ state: event.state, app: event.app, kind: event.kind, msg: event.msg, sessionId });
    } catch {
      // Spool failures never reach pi's rendering.
    }
    if (activeRecord) activeRecord.lastRecord = event;
    runDots(dot);
  };

  const handleChunk = (chunk: unknown): void => {
    let events: StatusEvent[];
    try {
      events = parser.feed(chunk);
    } catch {
      return;
    }
    if (!Array.isArray(events)) return;
    for (const event of events) {
      try {
        if (event && typeof event.state === "string") {
          if (activeRecord) activeRecord.sawReport = true;
          handleEvent(event);
        }
      } catch {
        // One bad event never breaks the rest of the chunk.
      }
    }
  };

  // Fallback for a tap record created before /reload by older code with no
  // in-memory history: a spool record carrying this process's pid proves
  // reports reached the tap (only tap events write).
  const spoolHasThisProcess = (): boolean => {
    try {
      const rec = spool.readSpool();
      return !!rec && rec.pid === process.pid;
    } catch {
      return false;
    }
  };

  const cleanupAtExit = (): void => {
    const rec = activeRecord;
    if (!rec || !rec.sawReport) return; // never reported: do not clear another process's state
    try {
      spool.removeSpool();
    } catch {
      // Spool errors never reach the exit path.
    }
    if (canDrive) {
      try {
        runDotsSyncClear();
      } catch {
        // Never break the exiting render.
      }
    }
  };

  pi.on("session_start", (_event, ctx) => {
    try {
      const sm = (ctx as unknown as { sessionManager?: { getSessionId?: () => unknown } }).sessionManager;
      const id = sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : null;
      if (typeof id === "string" && id !== "") sessionId = id;
    } catch {
      // Keep the fallback below.
    }
    if (!sessionId) sessionId = `pid-${process.pid}`;
    // The last tapped report is rewritten once session_start knows the id,
    // including after /new, /resume and /fork (the shared record survives the
    // extension runtime reload).
    const rec = activeRecord;
    if (rec && rec.lastRecord) {
      try {
        const prior = rec.lastRecord;
        spool.writeSpool({ state: prior.state, app: prior.app, kind: prior.kind, msg: prior.msg, sessionId });
      } catch {
        // Spool errors never reach pi.
      }
    }
    if (missingScript && rec && !rec.warnedMissingScript && ctx.mode === "tui") {
      rec.warnedMissingScript = true;
      try {
        ctx.ui.notify(
          `pi-tmux-status: drive mode is on but the dots script was not found at ${script}. ` +
            "Install tmux/pi_status_update.sh or set PI_TMUX_STATUS_SCRIPT.",
          "warning",
        );
      } catch {
        // Notify failures stay silent.
      }
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    notified = false;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (notified) return;
      if (activeRecord?.sawReport || spoolHasThisProcess()) return;
      notified = true;
      if (ctx.mode !== "tui") return;
      try {
        if (process.env.PI_PROGRAM_STATUS !== "1") {
          ctx.ui.notify(
            "pi sends no OSC 7501 status reports because PI_PROGRAM_STATUS is not 1. " +
              "Fix: add `set-environment -g PI_PROGRAM_STATUS 1` to ~/.tmux.conf and restart pi.",
            "warning",
          );
        } else {
          ctx.ui.notify(
            "pi-tmux-status tap saw no OSC 7501 report 15s after start (pi version changed?). " +
              "Spool and dots stay stale.",
            "warning",
          );
        }
      } catch {
        // Notify failures stay silent.
      }
    }, WATCHDOG_MS);
    watchdogTimer.unref();
  });

  pi.on("session_shutdown", () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  });

  // One wrapper per process, across /reloads and re-activations: the record lives
  // under a Symbol.for key on stdout, so a new activation swaps the handler and
  // never stacks another wrapper. The wrapper calls the original with identical
  // arguments and returns its result; the tap itself can never throw into pi.
  // Installing the tap in the factory is deliberate: pi sends its startup idle
  // report before session_start, so the tap must be in place first. It is
  // observe-only and starts no timer or other background resource here.
  const existing = stdout[TAP_KEY];
  let record: TapRecord;
  if (existing && stdout.write === existing.wrapper) {
    record = existing;
    record.handle = handleChunk;
    if (typeof record.sawReport !== "boolean") record.sawReport = false;
    if (record.lastRecord === undefined) record.lastRecord = null;
    if (typeof record.warnedMissingScript !== "boolean") record.warnedMissingScript = false;
  } else {
    record = {
      original: stdout.write,
      wrapper: null as unknown as (...args: unknown[]) => unknown,
      handle: handleChunk,
      sawReport: false,
      lastRecord: null,
      exitCleanup: null,
      exitHooked: false,
      warnedMissingScript: false,
    };
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      try {
        record.handle(args[0]);
      } catch {
        // The tap never breaks pi's rendering.
      }
      return record.original.apply(this, args);
    };
    record.wrapper = wrapper;
    stdout[TAP_KEY] = record;
    stdout.write = wrapper;
  }
  activeRecord = record;
  record.exitCleanup = cleanupAtExit;
  if (!record.exitHooked) {
    record.exitHooked = true;
    process.once("exit", () => {
      try {
        record.exitCleanup?.();
      } catch {
        // Never break pi's exit path.
      }
    });
  }
}
