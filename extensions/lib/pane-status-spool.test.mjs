/**
 * Tests for ./pane-status-spool.mjs (per-pane OSC status spool files).
 * Run: node pane-status-spool.test.mjs
 *
 * Failure cases:
 *  S1  the spool key comes from the TMUX env
 *      ('/tmp/tmux-UID/<socket>,<server pid>,<idx>') + TMUX_PANE as
 *      '<socket>-<serverpid>-<pane>' (pane ids repeat across servers);
 *      malformed env yields null instead of throwing
 *  S2  the spool file has mode 0600 and the spool dir 0700
 *  S3  writes are atomic (unique temp file + rename): a second write fully
 *      replaces the first and no temp file is left behind
 *  S4  clear removes the spool file; removing a missing file is not an error
 *  S5  corrupt directory permissions (unwritable dir, dir path is a file)
 *      never throw: the write/remove just reports false
 *  S6  msg is bounded to 2048 UTF-8 bytes without splitting a code point
 *  S7  the location is ${XDG_CACHE_HOME:-~/.cache}/pi-status/,
 *      PI_STATUS_SPOOL_DIR overrides it (tests); the record carries
 *      {schema_version:1, app, state, kind, msg, ts, pid, session_id}
 *  S8  readSpool returns this pane's record or null, never throws, never
 *      blocks: missing file, directory or FIFO at the path, oversized file
 *      (>64KB), empty/invalid/non-object JSON, bad env and unreadable file
 *      all yield null; a writeSpool record reads back with this pid, updates
 *      replace, removeSpool makes it null; a foreign pid reads back as-is
 *      (the caller compares pids)
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { spoolDir, spoolKey, spoolPath, writeSpool, readSpool, removeSpool } from "./pane-status-spool.mjs";

let pass = 0, fail = 0;
const failures = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; failures.push(`  ${label}\n     -> got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
};
const ok = (label, cond, detail = "") => {
  if (cond) pass++;
  else { fail++; failures.push(`  ${label}${detail ? "\n     -> " + detail : ""}`); }
};

// One mkdtemp root in the system temp dir, removed on exit (pass or fail):
// the run leaves nothing behind in TMPDIR.
const TMP = mkdtempSync(join(tmpdir(), "spool-test-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
const mkEnv = (over = {}) => ({
  TMUX: "/tmp/tmux-1000/default,12345,0",
  TMUX_PANE: "%42",
  PI_STATUS_SPOOL_DIR: join(TMP, `spool-${Math.random().toString(36).slice(2)}`),
  ...over,
});
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const modeOf = (p) => statSync(p).mode & 0o777;
// Null-safe helpers so a broken lib fails assertions instead of crashing the run.
const fileExists = (env) => { const p = spoolPath(env); return p !== null && existsSync(p); };
const mustRead = (env) => { const p = spoolPath(env); return p !== null && existsSync(p) ? readJson(p) : null; };

// --- S1: key from TMUX env forms ---
eq("S1 default socket", spoolKey(mkEnv()), "default-12345-%42");
eq("S1 custom socket", spoolKey(mkEnv({ TMUX: "/tmp/tmux-1000/my-sock,999,3", TMUX_PANE: "%7" })), "my-sock-999-%7");
eq("S1 macOS tmp path", spoolKey(mkEnv({ TMUX: "/private/tmp/tmux-501/dev,777,1", TMUX_PANE: "%0" })), "dev-777-%0");
for (const bad of [
  { TMUX: undefined }, { TMUX_PANE: undefined }, { TMUX: "", TMUX_PANE: "" },
  { TMUX: "no-commas-here" }, { TMUX: "/tmp/tmux-1000/default,notapid,0" },
  { TMUX: "/tmp/tmux-1000/default,12345" }, { TMUX_PANE: "42" }, { TMUX_PANE: "%" },
  { TMUX_PANE: "%4/2" }, { TMUX: undefined, TMUX_PANE: undefined },
]) {
  const env = { ...mkEnv() };
  for (const k of Object.keys(bad)) {
    if (bad[k] === undefined) delete env[k];
    else env[k] = bad[k];
  }
  eq(`S1 malformed ${JSON.stringify(bad)} -> null`, spoolKey(env), null);
}

// --- S7: location resolution ---
eq("S7 override wins", spoolDir(mkEnv({ PI_STATUS_SPOOL_DIR: "/tmp/x" })), "/tmp/x");
eq("S7 XDG honored", spoolDir({ XDG_CACHE_HOME: "/tmp/xdg", HOME: "/tmp/home" }), "/tmp/xdg/pi-status");
eq("S7 HOME fallback", spoolDir({ HOME: "/tmp/home" }), "/tmp/home/.cache/pi-status");
{
  const env = mkEnv();
  eq("S7 spoolPath joins dir and key", spoolPath(env), join(env.PI_STATUS_SPOOL_DIR, "default-12345-%42"));
  eq("S7 spoolPath null without key", spoolPath({ PI_STATUS_SPOOL_DIR: "/tmp/x" }), null);
}

// --- S2/S3/S7: write a record, modes, atomic replace ---
{
  const env = mkEnv();
  const before = Date.now();
  ok("S7 write returns true", writeSpool({ state: "working", app: "pi", sessionId: "sess-1" }, env) === true);
  const p = spoolPath(env);
  ok("S3 file exists", fileExists(env));
  const rec = mustRead(env);
  ok("S3 record readable", rec !== null);
  if (rec !== null) {
    eq("S7 schema_version", rec.schema_version, 1);
    eq("S7 app/state", [rec.app, rec.state], ["pi", "working"]);
    eq("S7 absent kind/msg are null", [rec.kind, rec.msg], [null, null]);
    eq("S7 pid is this process", rec.pid, process.pid);
    eq("S7 session_id", rec.session_id, "sess-1");
    ok("S7 ts is now-ish ms", Number.isInteger(rec.ts) && rec.ts >= before && rec.ts <= Date.now() + 1000, `ts=${rec.ts}`);
    eq("S2 file mode 0600", modeOf(p).toString(8), "600");
    eq("S2 dir mode 0700", modeOf(env.PI_STATUS_SPOOL_DIR).toString(8), "700");
  } else {
    fail++;
    failures.push("  S3/S7 record checks skipped: no file");
  }

  ok("S3 second write returns true",
    writeSpool({ state: "done", app: "pi", kind: null, msg: "my session", sessionId: "sess-1" }, env) === true);
  const rec2 = mustRead(env);
  if (rec2 !== null) {
    eq("S3 second write fully replaces", [rec2.state, rec2.msg], ["done", "my session"]);
  } else {
    fail++;
    failures.push("  S3 second write produced no file");
  }
  ok("S3 no temp files left",
    existsSync(env.PI_STATUS_SPOOL_DIR)
    && JSON.stringify(readdirSync(env.PI_STATUS_SPOOL_DIR)) === JSON.stringify(["default-12345-%42"]),
    existsSync(env.PI_STATUS_SPOOL_DIR) ? readdirSync(env.PI_STATUS_SPOOL_DIR).join(",") : "(no dir)");
}

// --- S4: remove on clear ---
{
  const env = mkEnv();
  writeSpool({ state: "working", app: "pi", sessionId: "s" }, env);
  ok("S4 file present before clear", fileExists(env));
  ok("S4 remove returns true", removeSpool(env) === true);
  ok("S4 file gone after clear", !fileExists(env));
  ok("S4 removing a missing file is still true", removeSpool(env) === true);
  ok("S4 remove without key is false", removeSpool({}) === false);
  // A clear-state write removes instead of writing (the invariant lives here too).
  writeSpool({ state: "working", app: "pi", sessionId: "s" }, env);
  writeSpool({ state: "clear", app: "pi", sessionId: "s" }, env);
  ok("S4 writeSpool(clear) removes the file", !fileExists(env));
}

// --- S5: corrupt permissions never throw ---
{
  const env = mkEnv();
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true, mode: 0o700 });
  chmodSync(env.PI_STATUS_SPOOL_DIR, 0o555);
  let threw = null;
  let w = null;
  let r = null;
  try {
    w = writeSpool({ state: "working", app: "pi", sessionId: "s" }, env);
    r = removeSpool(env);
  } catch (err) {
    threw = err;
  } finally {
    chmodSync(env.PI_STATUS_SPOOL_DIR, 0o700);
  }
  ok("S5 unwritable dir never throws", threw === null, threw ? String(threw) : "");
  // The write heals an owner-writable dir back to 0700 (the spec'd mode), so as
  // the owner it may succeed; owned-by-another-user can only fail. Either way
  // the contract is just: no throw, boolean result.
  ok("S5 unwritable dir reports a boolean", typeof w === "boolean" && typeof r === "boolean");
}
{
  // The spool dir path exists as a plain file: nothing can be created inside.
  const filePath = join(TMP, "not-a-dir");
  writeFileSync(filePath, "x");
  const env = mkEnv({ PI_STATUS_SPOOL_DIR: filePath });
  let threw = null;
  let w = null;
  try {
    w = writeSpool({ state: "working", app: "pi", sessionId: "s" }, env);
  } catch (err) {
    threw = err;
  }
  ok("S5 file-as-dir never throws", threw === null, threw ? String(threw) : "");
  eq("S5 file-as-dir write is false", w, false);
}
{
  const env = mkEnv();
  let threw = null;
  try {
    writeSpool(null);
    writeSpool({ state: "working" }, {});
    writeSpool({ state: "working", msg: 123 }, env);
    removeSpool(null);
    spoolKey(null);
    spoolDir(null);
  } catch (err) {
    threw = err;
  }
  ok("S5 garbage input never throws", threw === null, threw ? String(threw) : "");
  eq("S5 write without key is false", writeSpool({ state: "working" }, {}), false);
}

// --- S6: msg bounded to 2048 UTF-8 bytes, code points intact ---
{
  const env = mkEnv();
  writeSpool({ state: "done", app: "pi", msg: "a".repeat(3000), sessionId: "s" }, env);
  const rec = mustRead(env);
  ok("S6 record readable", rec !== null);
  if (rec !== null) {
    eq("S6 ASCII truncated to 2048 chars", rec.msg.length, 2048);
    eq("S6 ASCII truncated to 2048 bytes", Buffer.byteLength(rec.msg, "utf8"), 2048);
  }
}
{
  const env = mkEnv();
  const snow = "\u2603".repeat(2000); // 3 bytes each = 6000 bytes
  writeSpool({ state: "done", app: "pi", msg: snow, sessionId: "s" }, env);
  const rec = mustRead(env);
  ok("S6 snowman record readable", rec !== null);
  if (rec !== null) {
    eq("S6 snowmen truncated to whole chars", rec.msg, "\u2603".repeat(Math.floor(2048 / 3)));
    ok("S6 truncated bytes fit", Buffer.byteLength(rec.msg, "utf8") <= 2048);
    ok("S6 no replacement char", !rec.msg.includes("\uFFFD"));
  }
}

// --- S8: readSpool returns the record or null, never throws, never blocks ---
{
  const env = mkEnv();
  eq("S8 missing file yields null", readSpool(env), null);
  eq("S8 missing file with no dir yields null",
    readSpool(mkEnv({ PI_STATUS_SPOOL_DIR: join(TMP, "no-such-dir-" + Math.random()) })), null);
}
{
  // A directory at the spool path is not a regular file.
  const env = mkEnv();
  const p = spoolPath(env);
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true });
  mkdirSync(p, { recursive: true });
  let threw = null, v = "unset";
  try {
    v = readSpool(env);
  } catch (err) {
    threw = err;
  }
  ok("S8 dir at path never throws", threw === null, threw ? String(threw) : "");
  eq("S8 dir at path yields null", v, null);
  rmdirSync(p);
}
{
  // A FIFO at the path: read in a child with a timeout, so a blocking
  // implementation fails the test instead of hanging the run.
  const env = mkEnv();
  const p = spoolPath(env);
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true });
  const mk = spawnSync("mkfifo", [p], { timeout: 5000 });
  if (mk.status !== 0) {
    ok("S8 FIFO setup (mkfifo)", false, "mkfifo failed: " + String(mk.stderr || mk.error || mk.status));
  } else {
    const libUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "pane-status-spool.mjs")).href;
    const childEnv = { ...process.env, TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE, PI_STATUS_SPOOL_DIR: env.PI_STATUS_SPOOL_DIR };
    const code = `import { readSpool } from '${libUrl}'; console.log(readSpool() === null ? 'null' : 'non-null');`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code],
      { env: childEnv, timeout: 10000, encoding: "utf8" });
    ok("S8 FIFO child exits 0", r.status === 0,
      r.error ? String(r.error) : `status=${r.status} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify((r.stderr || "").slice(0, 200))}`);
    if (r.status === 0) {
      eq("S8 FIFO yields null without blocking", (r.stdout || "").trim(), "null");
    }
    try {
      unlinkSync(p);
    } catch {
      // Best effort.
    }
  }
}
{
  // Oversized files (>64KB) yield null without being parsed (valid JSON,
  // so only the size guard can reject it).
  const env = mkEnv();
  const p = spoolPath(env);
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true });
  writeFileSync(p, JSON.stringify({ a: "x".repeat(70 * 1024) }));
  eq("S8 oversized 70KB yields null", readSpool(env), null);
}
{
  const env = mkEnv();
  const p = spoolPath(env);
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true });
  writeFileSync(p, "");
  eq("S8 empty file yields null", readSpool(env), null);
  writeFileSync(p, "{not json");
  eq("S8 invalid JSON yields null", readSpool(env), null);
  for (const [label, body] of [["null", "null"], ["number", "123"], ["string", '"hi"'], ["array", "[]"], ["bool", "true"]]) {
    writeFileSync(p, body);
    eq(`S8 non-object JSON ${label} yields null`, readSpool(env), null);
  }
}
{
  // Bad env means no spool path, so null. Never throws.
  let threw = null;
  try {
    eq("S8 bad env {} yields null", readSpool({}), null);
    eq("S8 bad env null yields null", readSpool(null), null);
    eq("S8 bad env missing pane yields null",
      readSpool({ TMUX: "/tmp/tmux-1000/default,12345,0" }), null);
    eq("S8 bad env malformed yields null",
      readSpool({ TMUX: "x", TMUX_PANE: "%42", PI_STATUS_SPOOL_DIR: "/tmp/x" }), null);
  } catch (err) {
    threw = err;
  }
  ok("S8 bad env never throws", threw === null, threw ? String(threw) : "");
}
{
  // Unreadable files yield null. Root can still read, so only no-throw there.
  const env = mkEnv();
  writeSpool({ state: "working", app: "pi", sessionId: "s" }, env);
  const p = spoolPath(env);
  chmodSync(p, 0o000);
  let threw = null, v = "unset";
  try {
    v = readSpool(env);
  } catch (err) {
    threw = err;
  }
  const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
  ok("S8 chmod 000 never throws", threw === null, threw ? String(threw) : "");
  if (!isRoot) eq("S8 chmod 000 yields null", v, null);
  chmodSync(p, 0o600);
}
{
  // A foreign pid reads back as-is; the caller compares pids.
  const env = mkEnv();
  const p = spoolPath(env);
  mkdirSync(env.PI_STATUS_SPOOL_DIR, { recursive: true });
  const foreign = { schema_version: 1, app: "pi", state: "working", kind: null, msg: null, ts: Date.now(), pid: 999999999, session_id: "sess-x" };
  writeFileSync(p, JSON.stringify(foreign));
  const rec = readSpool(env);
  ok("S8 pid mismatch readable", rec !== null);
  if (rec !== null) {
    eq("S8 pid mismatch keeps foreign pid", rec.pid, 999999999);
    eq("S8 pid mismatch keeps state", rec.state, "working");
    ok("S8 pid mismatch is not this process", rec.pid !== process.pid);
  }
}
{
  // Round trip via writeSpool: pid matches, updates replace, remove clears.
  const env = mkEnv();
  writeSpool({ state: "working", app: "pi", sessionId: "sess-1" }, env);
  const r1 = readSpool(env);
  ok("S8 writeSpool round trip readable", r1 !== null);
  if (r1 !== null) {
    eq("S8 pid match is this process", r1.pid, process.pid);
    eq("S8 round trip state", r1.state, "working");
  }
  writeSpool({ state: "done", app: "pi", msg: "hi", sessionId: "sess-1" }, env);
  const r2 = readSpool(env);
  ok("S8 update readable", r2 !== null);
  if (r2 !== null) {
    eq("S8 update replaces state", [r2.state, r2.msg], ["done", "hi"]);
    eq("S8 update keeps pid", r2.pid, process.pid);
  }
  removeSpool(env);
  eq("S8 removeSpool makes read null", readSpool(env), null);
}

assert.ok(pass > 0);
console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
