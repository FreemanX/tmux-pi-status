/**
 * Per-pane status spool for OSC 7501 program status reports.
 *
 * Each pi pane writes one JSON file named '<socket>-<serverpid>-<pane>' (pane
 * ids repeat across tmux servers, so the key includes the server) under
 * ${XDG_CACHE_HOME:-~/.cache}/pi-status/ (PI_STATUS_SPOOL_DIR overrides, for
 * tests). The record is {schema_version:1, app, state, kind, msg, ts, pid,
 * session_id} with msg decoded and bounded to 2048 UTF-8 bytes. Writes go
 * through a unique temp file + rename (atomic replace; readers never see a
 * partial record); the file is mode 0600 and the dir 0700. Clear removes the
 * file. Consumers must treat a stale ts or a dead pid as unknown, never
 * clear, and sanitize msg before display. Every function never throws: bad
 * env or bad permissions yield null/false instead.
 */

import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MSG_MAX_BYTES = 2048; // pi's own msg cap; longer titles are cut on char boundaries
const READ_MAX_BYTES = 65536; // far above any record we write (msg is capped above)
const SAFE_SOCKET_RE = /[^A-Za-z0-9._+-]/g;

export function spoolDir(env = process.env) {
  try {
    const e = env && typeof env === "object" ? env : {};
    if (typeof e.PI_STATUS_SPOOL_DIR === "string" && e.PI_STATUS_SPOOL_DIR !== "") return e.PI_STATUS_SPOOL_DIR;
    if (typeof e.XDG_CACHE_HOME === "string" && e.XDG_CACHE_HOME !== "") return join(e.XDG_CACHE_HOME, "pi-status");
    if (typeof e.HOME === "string" && e.HOME !== "") return join(e.HOME, ".cache", "pi-status");
    try {
      return join(homedir(), ".cache", "pi-status");
    } catch {
      return "";
    }
  } catch {
    return "";
  }
}

// TMUX looks like '/tmp/tmux-UID/<socket>,<server pid>,<idx>'; TMUX_PANE like '%42'.
export function spoolKey(env = process.env) {
  try {
    const e = env && typeof env === "object" ? env : {};
    const tmux = e.TMUX;
    const pane = e.TMUX_PANE;
    if (typeof tmux !== "string" || typeof pane !== "string") return null;
    if (!/^%\d+$/.test(pane)) return null;
    const parts = tmux.split(",");
    if (parts.length < 3) return null;
    if (!parts[0] || !/^\d+$/.test(parts[1])) return null;
    const socket = parts[0].split("/").pop().replace(SAFE_SOCKET_RE, "_");
    if (!socket) return null;
    return `${socket}-${parts[1]}-${pane}`;
  } catch {
    return null;
  }
}

export function spoolPath(env = process.env) {
  try {
    const dir = spoolDir(env);
    const key = spoolKey(env);
    if (!dir || !key) return null;
    return join(dir, key);
  } catch {
    return null;
  }
}

function truncateUtf8(s, maxBytes) {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let out = "";
  let len = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, "utf8");
    if (len + n > maxBytes) break;
    out += ch;
    len += n;
  }
  return out;
}

let counter = 0;

export function writeSpool(event, env = process.env) {
  try {
    if (!event || typeof event !== "object") return false;
    const { state, app, kind, msg, sessionId } = event;
    if (typeof state !== "string" || state === "") return false;
    if (state === "clear") return removeSpool(env); // clear removes, never writes
    const dir = spoolDir(env);
    const key = spoolKey(env);
    if (!dir || !key) return false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    try {
      chmodSync(dir, 0o700); // mkdir mode only applies to created dirs; enforce
    } catch {
      // Best effort: the dir is usable even when we cannot chmod it.
    }
    const record = {
      schema_version: 1,
      app: typeof app === "string" && app !== "" ? app : "pi",
      state,
      kind: typeof kind === "string" && kind !== "" ? kind : null,
      msg: typeof msg === "string" ? truncateUtf8(msg, MSG_MAX_BYTES) : null,
      ts: Date.now(),
      pid: process.pid,
      session_id: typeof sessionId === "string" ? sessionId : null,
    };
    const tmp = join(dir, `.${key}.${process.pid}.${counter++}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
    } catch {
      return false;
    }
    try {
      chmodSync(tmp, 0o600); // the open() mode is umask-filtered; enforce
    } catch {
      // Best effort.
    }
    try {
      renameSync(tmp, join(dir, key));
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        // Best effort.
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Reads this pane's spool record: the parsed object, or null when the file
// is missing, unreadable, not a bounded regular file, or not a JSON object.
// Never throws and never blocks (O_NONBLOCK): a FIFO or device at the path
// just yields null.
export function readSpool(env = process.env) {
  try {
    const path = spoolPath(env);
    if (path === null) return null;
    let fd = -1;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
      return null; // missing file, permissions, ...
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > READ_MAX_BYTES) return null;
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) {
        const n = readSync(fd, buf, off, st.size - off, null);
        if (n <= 0) break;
        off += n;
      }
      if (off !== st.size) return null;
      const rec = JSON.parse(buf.toString("utf8"));
      return rec !== null && typeof rec === "object" && !Array.isArray(rec) ? rec : null;
    } catch {
      return null; // fstat/read failure or invalid JSON
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Best effort.
      }
    }
  } catch {
    return null;
  }
}

export function removeSpool(env = process.env) {
  try {
    const path = spoolPath(env);
    if (path === null) return false;
    try {
      unlinkSync(path);
    } catch (err) {
      if (err && err.code === "ENOENT") return true; // already gone is not an error
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
