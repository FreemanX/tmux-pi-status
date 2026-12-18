/**
 * Regression tests for tmux/pi_status_update.sh (failure cases F1-F11) and
 * the one-retry helper (R1-R5).
 *
 * The TRACKED script runs against a PRIVATE tmux server (tmux -L) with
 * PI_TMUX_STATUS_DIR in a temp dir, so the live server and live state are
 * untouched. Fake pi processes are a Node child whose process title is "pi"
 * (the script keys liveness on the comm name). Assertions read observable state
 * only: state files and the window @pi_emojis option. Waits poll for
 * observable state with a deadline, never fixed sleeps.
 *
 * Run: node pi-status-script.test.mjs
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "..", "tmux", "pi_status_update.sh");

// Dot bytes as escapes so this file stays ASCII-only.
const GREEN = "\u{1F7E2}";   // ready
const WORKING = "\u{1F7E1}"; // working
const WHITE = "\u{26AA}";    // waiting
const PI_COMMS = ["pi"];

let pass = 0, fail = 0;
const failures = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; failures.push(`  ${label}\n     -> got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
};
const ok = (label, cond) => {
  if (cond) pass++;
  else { fail++; failures.push(`  ${label}\n     -> condition was false`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, fn, deadlineMs = 10000, intervalMs = 150) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined && v !== false) return v;
    if (Date.now() >= end) throw new Error(`timeout waiting for: ${label}`);
    await sleep(intervalMs);
  }
}

// ---- fixture: private tmux server + temp state dir + fake pi ----

const TMP = mkdtempSync(join(tmpdir(), "dots-test-")); // removed in teardown()
const STATUS = join(TMP, "status");
const FAKE_PI_JS = join(TMP, "fake-pi.mjs");
const SOCK = `dots-test-${process.pid}`;
const children = [];
const track = (proc) => { children.push(proc); return proc; };

function tmux(...args) {
  // SHELL=/bin/sh: panes of the private server run a plain sh, not the user's
  // login shell (its rc files would write into TMPDIR and make the run depend on them).
  const r = spawnSync("tmux", ["-L", SOCK, ...args], { encoding: "utf8", env: { ...process.env, SHELL: "/bin/sh" } });
  return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

let SOCK_PATH = "";
let BASE_ENV = {};
function runScript(args, extraEnv = {}) {
  const env = { ...BASE_ENV, ...extraEnv };
  for (const k of Object.keys(extraEnv)) if (extraEnv[k] === undefined) delete env[k];
  const t0 = Date.now();
  const r = spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
  return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim(), ms: Date.now() - t0 };
}

function newWindow(name) {
  const r = tmux("new-window", "-a", "-t", "t", "-n", name, "-P", "-F", "#{window_id} #{pane_id}");
  assert.equal(r.status, 0, `new-window failed: ${r.err}`);
  const [win, pane] = r.out.split(" ");
  return { win, pane };
}
function splitPane(win, cmd) {
  const args = ["split-window", "-t", win, "-P", "-F", "#{pane_id}"];
  if (cmd) args.push(cmd);
  const r = tmux(...args);
  assert.equal(r.status, 0, `split-window failed: ${r.err}`);
  return r.out;
}
// The fake pi process sets its comm name to pi via Node title. A copied or
// symlinked sleep binary is not portable: Ubuntu 26.04 ships a multicall
// coreutils binary that refuses to run under another name.
function fakePiCommand() {
  return `'${process.execPath}' '${FAKE_PI_JS}'`;
}
function dotsOf(win) {
  return tmux("show-options", "-w", "-t", win, "-v", "@pi_emojis").out;
}
function stateFiles() {
  if (!existsSync(STATUS)) return [];
  return readdirSync(STATUS).filter((f) => f.startsWith("%")).sort();
}
function readState(pane) {
  const parts = readFileSync(join(STATUS, pane), "utf8").trim().split("|");
  return { emoji: parts[0], token: parts[1], owner: parts[2], epoch: parts[3] };
}
function writeState(pane, emoji, token, owner, epoch) {
  writeFileSync(join(STATUS, pane), `${emoji}|${token}|${owner}|${epoch}\n`);
}
function cleanState() {
  for (const f of stateFiles()) rmSync(join(STATUS, f));
}
function panePid(pane) {
  return Number(tmux("display-message", "-t", pane, "-p", "#{pane_pid}").out);
}
function hasCommDescendant(rootPid, comms) {
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,comm="], { encoding: "utf8" });
  const kids = new Map();
  const name = new Map();
  for (const line of r.stdout.split("\n")) {
    // comm is the rest of the line: macOS prints the full exec path, which may hold spaces.
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    name.set(pid, m[3].split("/").pop());
    if (!kids.has(Number(m[2]))) kids.set(Number(m[2]), []);
    kids.get(Number(m[2])).push(pid);
  }
  const seen = new Set([rootPid]);
  const q = [rootPid];
  while (q.length) {
    const p = q.shift();
    if (comms.includes(name.get(p))) return true;
    for (const k of kids.get(p) || []) if (!seen.has(k)) { seen.add(k); q.push(k); }
  }
  return false;
}
async function waitForPi(pane) {
  await waitFor(`pi descendant in ${pane}`, () => hasCommDescendant(panePid(pane), PI_COMMS) || null);
}
function liveSleep(secs = 120) {
  const p = track(spawn("sleep", [String(secs)], { stdio: "ignore" }));
  p.unref();
  return p.pid;
}
function deadPid() {
  for (const p of [99999999, 99999998, 1999999999]) {
    try { process.kill(p, 0); } catch { return p; }
  }
  throw new Error("no dead pid available");
}

async function setup() {
  assert.ok(existsSync(SCRIPT), `tracked script missing: ${SCRIPT}`);
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(STATUS, { recursive: true });
  writeFileSync(FAKE_PI_JS, 'process.title = "pi"; setTimeout(() => {}, 120000);\n');
  // Fresh private server; clear any stale socket under our unique name first.
  spawnSync("tmux", ["-L", SOCK, "kill-server"]);
  // -f /dev/null: the private server must not load ~/.tmux.conf (its hooks
  // would run the LIVE scripts against live state when test panes exit).
  let r = tmux("-f", "/dev/null", "new-session", "-d", "-s", "t", "-x", "200", "-y", "50");
  assert.equal(r.status, 0, `new-session failed: ${r.err}`);
  assert.equal(tmux("show-options", "-g", "-v", "base-index").out, "0", "private server loaded user config");
  SOCK_PATH = tmux("display-message", "-p", "#{socket_path}").out;
  assert.ok(SOCK_PATH, "no socket_path");
  BASE_ENV = { ...process.env };
  delete BASE_ENV.TMUX_PANE;
  delete BASE_ENV.PI_TMUX_STATUS_LOG;
  delete BASE_ENV.PI_TMUX_STATUS_SHAPE;
  BASE_ENV.TMUX = `${SOCK_PATH},1,0`;
  BASE_ENV.PI_TMUX_STATUS_DIR = STATUS;
  BASE_ENV.PI_TMUX_IDLE_AFTER_SECONDS = "0";
  // Sandbox HOME: point HOME at a temp dir whose .tmux/pi_status is our STATUS dir.
  // (The script honors PI_TMUX_STATUS_DIR; the sandbox is harmless.)
  const HOME_DIR = join(TMP, "home");
  mkdirSync(join(HOME_DIR, ".tmux"), { recursive: true });
  symlinkSync(STATUS, join(HOME_DIR, ".tmux", "pi_status"));
  BASE_ENV.HOME = HOME_DIR;
}

async function teardown() {
  for (const p of children) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  spawnSync("tmux", ["-L", SOCK, "kill-server"]);
  rmSync(SOCK_PATH, { force: true });
  rmSync(TMP, { recursive: true, force: true });
}

// ---- F1: live pi pane with dead recorded owner keeps its dot ----

async function tF1() {
  cleanState();
  const { win } = newWindow("F1");
  const piPane = splitPane(win, fakePiCommand());
  await waitForPi(piPane);
  const dead = deadPid();
  writeState(piPane, GREEN, "t-old", String(dead), "1");

  let r = runScript(["--refresh-window", win]);
  eq("F1 refresh exit 0", r.status, 0);
  eq("F1 file kept after aggregate", existsSync(join(STATUS, piPane)), true);
  eq("F1 dot kept after aggregate", dotsOf(win), GREEN);

  r = runScript(["--gc-all", win]);
  eq("F1 scoped gc-all exit 0", r.status, 0);
  eq("F1 file kept after scoped gc-all", existsSync(join(STATUS, piPane)), true);

  r = runScript(["--gc-all"]);
  eq("F1 plain gc-all exit 0", r.status, 0);
  eq("F1 file kept after plain gc-all", existsSync(join(STATUS, piPane)), true);
  eq("F1 dot kept after plain gc-all", dotsOf(win), GREEN);
  tmux("kill-pane", "-t", piPane);
}

// ---- F15: pi installed under a path with a space (macOS ps prints the full exec path) ----
// Catches: the liveness table split on whitespace (awk $3), so "/x/my dir/pi"
// became "/x/my" and a live pi pane lost its dot. Linux ps prints the bare comm,
// so there this case passes on the old script too.

async function tF15() {
  cleanState();
  const spaced = join(TMP, "bin with space");
  mkdirSync(spaced, { recursive: true });
  const { win } = newWindow("F15");
  let piPane;
  if (process.platform === "darwin") {
    // macOS ps comm prints the full executable path; a real binary under a
    // spaced path exercises that parsing.
    symlinkSync("/bin/sleep", join(spaced, "pi"));
    piPane = splitPane(win, `'${spaced}/pi' 120`);
  } else {
    piPane = splitPane(win, fakePiCommand());
  }
  await waitForPi(piPane);
  writeState(piPane, GREEN, "t-old", String(deadPid()), "1");
  const r = runScript(["--refresh-window", win]);
  eq("F15 refresh exit 0", r.status, 0);
  eq("F15 file kept (live pi at a spaced path)", existsSync(join(STATUS, piPane)), true);
  eq("F15 dot kept", dotsOf(win), GREEN);
  tmux("kill-pane", "-t", piPane);
}

// ---- F2: dead pane file removed, live panes stay ----

async function tF2() {
  cleanState();
  const { win } = newWindow("F2");
  const a = splitPane(win);
  const b = splitPane(win);
  const live = liveSleep();
  writeState(a, GREEN, "t-a", String(live), "1");
  writeState(b, WORKING, "t-b", String(live), "1");
  let r = runScript(["--refresh-window", win]);
  eq("F2 refresh exit 0", r.status, 0);
  eq("F2 both dots before kill", dotsOf(win), GREEN + WORKING);
  tmux("kill-pane", "-t", b);
  r = runScript(["--refresh-window", win]);
  eq("F2 dead file removed", existsSync(join(STATUS, b)), false);
  eq("F2 live file kept", existsSync(join(STATUS, a)), true);
  eq("F2 live dot remains", dotsOf(win), GREEN);
}

// ---- F3: late clear from an old incarnation keeps the new file ----

async function tF3() {
  cleanState();
  const { win, pane } = newWindow("F3");
  const other = liveSleep(); // live, but not an ancestor of the script
  writeState(pane, GREEN, "t-new", String(other), "1");
  runScript(["--refresh-window", win]);

  let r = runScript(["clear"], { TMUX_PANE: pane });
  eq("F3 late clear exit 0", r.status, 0);
  eq("F3 newer file survives late clear", existsSync(join(STATUS, pane)), true);
  eq("F3 dot survives late clear", dotsOf(win), GREEN);

  writeState(pane, GREEN, "t-mine", String(process.pid), "1");
  r = runScript(["clear"], { TMUX_PANE: pane });
  eq("F3 owner clear deletes", existsSync(join(STATUS, pane)), false);
  eq("F3 dot cleared by owner", dotsOf(win), "");

  writeState(pane, GREEN, "t-dead", String(deadPid()), "1");
  r = runScript(["clear"], { TMUX_PANE: pane });
  eq("F3 dead-owner clear deletes", existsSync(join(STATUS, pane)), false);
}

// ---- F4: tmux query failure keeps state ----

async function tF4() {
  cleanState();
  const { win, pane } = newWindow("F4");
  const live = liveSleep();
  writeState(pane, GREEN, "t1", String(live), "1");
  runScript(["--refresh-window", win]);
  const beforeFiles = stateFiles();
  const beforeDots = dotsOf(win);
  assert.equal(beforeDots, GREEN, "F4 setup: dot missing");

  const dead = { TMUX: join(TMP, "dead-sock") + ",1,0" };
  let r = runScript(["--refresh-window", win], dead);
  ok("F4 refresh on dead socket exits nonzero", r.status !== 0);
  eq("F4 files untouched by failed refresh", stateFiles(), beforeFiles);
  eq("F4 dots untouched by failed refresh", dotsOf(win), beforeDots);

  // Re-setup: the failed refresh above may already have wiped state (that is
  // the bug); the write sub-case needs its own intact precondition.
  writeState(pane, GREEN, "t1", String(live), "1");
  runScript(["--refresh-window", win]);
  assert.equal(dotsOf(win), GREEN, "F4 re-setup: dot missing");
  r = runScript(["working"], { ...dead, TMUX_PANE: pane });
  ok("F4 write on dead socket exits nonzero", r.status !== 0);
  eq("F4 files untouched by failed write", stateFiles(), beforeFiles);
  eq("F4 dots untouched by failed write", dotsOf(win), beforeDots);
}

// ---- F5: held lock -> nonzero in ~4s, dots unchanged ----

async function tF5() {
  cleanState();
  const { win, pane } = newWindow("F5");
  const live = liveSleep();
  writeState(pane, GREEN, "t1", String(live), "1");
  runScript(["--refresh-window", win]);
  const before = readFileSync(join(STATUS, pane), "utf8");
  const holder = track(spawn("sleep", ["7"], { stdio: "ignore" }));
  holder.unref();
  mkdirSync(join(STATUS, ".lock.d"));
  writeFileSync(join(STATUS, ".lock.d", "owner"), String(holder.pid));
  await waitFor("lock held", () => {
    try { mkdirSync(join(STATUS, ".lock.d")); return null; } catch { return true; }
  }, 5000);
  const r = runScript(["working"], { TMUX_PANE: pane });
  try { holder.kill("SIGKILL"); } catch { /* done */ }
  try { rmSync(join(STATUS, ".lock.d"), { recursive: true, force: true }); } catch { /* done */ }
  ok("F5 contended write exits nonzero", r.status !== 0);
  ok(`F5 no hang (${r.ms}ms < 9000)`, r.ms < 9000);
  ok(`F5 waited for lock (~4s, got ${r.ms}ms)`, r.ms >= 3500);
  eq("F5 file unchanged under contention", readFileSync(join(STATUS, pane), "utf8"), before);
  eq("F5 dots unchanged under contention", dotsOf(win), GREEN);
}

// ---- F6: idle dead-owner delete re-aggregates ----

async function tF6() {
  cleanState();
  const { win } = newWindow("F6");
  const a = splitPane(win);
  const b = splitPane(win);
  writeState(a, GREEN, "tokA", String(deadPid()), "1");
  writeState(b, GREEN, "tokB", String(liveSleep()), "1");
  // Set the option directly: a refresh would delete A's dead-owner file
  // before the idle path under test even runs (Q3 shape).
  tmux("set-option", "-w", "-t", win, "@pi_emojis", GREEN + GREEN);
  assert.equal(dotsOf(win), GREEN + GREEN, "F6 setup: two dots missing");

  const r = runScript(["--idle-if-token", a, "tokA"]);
  eq("F6 idle exit 0", r.status, 0);
  eq("F6 dead-owner file deleted", existsSync(join(STATUS, a)), false);
  eq("F6 window re-aggregated", dotsOf(win), GREEN);
}

// ---- F7: unresolvable pane exits nonzero, writes nothing ----

async function tF7() {
  cleanState();
  const { win } = newWindow("F7");
  const before = stateFiles();

  // No TMUX_PANE and no pane ancestor in this server.
  const r = runScript(["ready"], { TMUX_PANE: undefined });
  ok("F7a unresolvable exits nonzero", r.status !== 0);
  ok("F7a unresolvable says why", r.err.length > 0);
  eq("F7a nothing written", stateFiles(), before);

  // Ancestry finds only the invoker's own pane but the caller is not pi.
  const flag = join(TMP, "f7b.flag");
  rmSync(flag, { force: true });
  const cmd = `env -u TMUX_PANE TMUX=${SOCK_PATH},1,0 PI_TMUX_STATUS_DIR=${STATUS} ` +
    `PI_TMUX_IDLE_AFTER_SECONDS=0 HOME=${BASE_ENV.HOME} bash ${SCRIPT} ready; echo "rc=$?" > ${flag}`;
  const shellPane = splitPane(win, cmd);
  const content = await waitFor("F7b pane ran", () => existsSync(flag) ? readFileSync(flag, "utf8") : null);
  const rc = Number((content.match(/rc=(\d+)/) || [])[1]);
  ok("F7b non-pi invoker exits nonzero", rc !== 0);
  eq("F7b nothing written for invoker pane", existsSync(join(STATUS, shellPane)), false);
}

// ---- F8: two pi panes aggregate in stable pane order ----

async function tF8() {
  cleanState();
  const { win } = newWindow("F8");
  const p1 = splitPane(win, fakePiCommand());
  const p2 = splitPane(win, fakePiCommand());
  await waitForPi(p1);
  await waitForPi(p2);

  // Write in reverse pane order; the window option must follow pane order.
  let r = runScript(["ready"], { TMUX_PANE: p2 });
  eq("F8 second write exit 0", r.status, 0);
  r = runScript(["working"], { TMUX_PANE: p1 });
  eq("F8 first write exit 0", r.status, 0);
  eq("F8 both dots in pane order", dotsOf(win), WORKING + GREEN);
  tmux("kill-pane", "-t", p1);
  tmux("kill-pane", "-t", p2);
}

// ---- F9: idle downgrade with token guard ----

async function tF9() {
  cleanState();
  const { win, pane } = newWindow("F9");

  // Direct calls: wrong token is a no-op, right token downgrades.
  runScript(["ready"], { TMUX_PANE: pane });
  const before = readFileSync(join(STATUS, pane), "utf8");
  let r = runScript(["--idle-if-token", pane, "bogus-token"]);
  eq("F9 wrong token no-op", readFileSync(join(STATUS, pane), "utf8"), before);
  const token = readState(pane).token;
  r = runScript(["--idle-if-token", pane, token]);
  eq("F9 right token downgrades", readState(pane).emoji, WHITE);
  eq("F9 downgrade re-aggregates", dotsOf(win), WHITE);

  // Scheduled sleeper fires with a tiny threshold.
  r = runScript(["ready"], { TMUX_PANE: pane, PI_TMUX_IDLE_AFTER_SECONDS: "1" });
  eq("F9 scheduled ready exit 0", r.status, 0);
  await waitFor("F9 sleeper downgrade", () =>
    existsSync(join(STATUS, pane)) && readState(pane).emoji === WHITE || null, 12000);
  await waitFor("F9 dots downgraded", () => dotsOf(win) === WHITE ? true : null, 12000);
  eq("F9 scheduled downgrade re-aggregates", dotsOf(win), WHITE);
}

// ---- F10: invocation through a symlink ----

async function tF10() {
  cleanState();
  const { win, pane } = newWindow("F10");
  const link = join(TMP, "script-link.sh");
  rmSync(link, { force: true });
  symlinkSync(SCRIPT, link);
  const via = (args, extraEnv = {}) => {
    const env = { ...BASE_ENV, ...extraEnv };
    const r = spawnSync("bash", [link, ...args], { env, encoding: "utf8" });
    return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
  };

  let r = via(["ready"], { TMUX_PANE: pane });
  eq("F10 state via symlink exit 0", r.status, 0);
  eq("F10 dot via symlink", dotsOf(win), GREEN);
  r = via(["--refresh-window", win]);
  eq("F10 refresh via symlink exit 0", r.status, 0);
  r = via(["--gc-all"]);
  eq("F10 gc-all via symlink exit 0", r.status, 0);

  // The idle sleeper re-invokes the script; it must resolve through the link.
  r = via(["ready"], { TMUX_PANE: pane, PI_TMUX_IDLE_AFTER_SECONDS: "1" });
  eq("F10 scheduled ready via symlink exit 0", r.status, 0);
  await waitFor("F10 sleeper via symlink", () =>
    existsSync(join(STATUS, pane)) && readState(pane).emoji === WHITE || null, 12000);
  await waitFor("F10 dots downgraded", () => dotsOf(win) === WHITE ? true : null, 12000);
  eq("F10 symlink downgrade re-aggregates", dotsOf(win), WHITE);
}

// ---- F11: transition log ----

async function tF11() {
  cleanState();
  const { pane } = newWindow("F11");
  const log = join(TMP, "transitions.log");
  rmSync(log, { force: true });

  runScript(["ready"], { TMUX_PANE: pane, PI_TMUX_STATUS_LOG: log });
  runScript(["working"], { TMUX_PANE: pane, PI_TMUX_STATUS_LOG: log });
  eq("F11 log written", existsSync(log), true);
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  eq("F11 one line per change", lines.length, 2);
  const fields = lines.map((l) => l.split(" "));
  ok("F11 line 1 shape (epoch pane state)", fields.length > 0 && fields[0][0].match(/^\d+$/) && fields[0][1] === pane && fields[0][2] === "ready");
  ok("F11 line 2 shape (epoch pane state)", fields.length > 1 && fields[1][0].match(/^\d+$/) && fields[1][1] === pane && fields[1][2] === "working");

  rmSync(log, { force: true });
  runScript(["ready"], { TMUX_PANE: pane });
  eq("F11 no log file when unset", existsSync(log), false);
}

// ---- R: one-retry helper (tmux-status-retry.mjs, used by pi-tmux-status.ts) ----

async function tRetry() {
  let runWithOneRetry = null;
  try {
    ({ runWithOneRetry } = await import("./tmux-status-retry.mjs"));
  } catch {
    for (const id of ["R1", "R2", "R3", "R4", "R5"]) {
      fail++;
      failures.push(`  ${id}\n     -> tmux-status-retry.mjs missing`);
    }
    return;
  }
  const script = (outcomes) => {
    let calls = 0;
    const fn = () => {
      const o = outcomes[Math.min(calls, outcomes.length - 1)];
      calls++;
      if (o instanceof Error) return Promise.reject(o);
      return Promise.resolve(o);
    };
    return { fn, calls: () => calls };
  };

  let s = script([{ code: 1 }, { code: 0 }]);
  let res = await runWithOneRetry(s.fn);
  eq("R1 nonzero retried once", s.calls(), 2);
  eq("R1 returns retry result", res.code, 0);

  s = script([{ code: 0 }]);
  res = await runWithOneRetry(s.fn);
  eq("R2 success not retried", s.calls(), 1);

  s = script([Object.assign(new Error("exec timeout"), { code: "ETIMEOUT" })]);
  let rejected = null;
  try { await runWithOneRetry(s.fn); } catch (e) { rejected = e; }
  eq("R3 exec timeout not retried", s.calls(), 1);
  ok("R3 timeout error propagates", !!rejected);

  s = script([{ code: 1 }, { code: 1 }]);
  await runWithOneRetry(s.fn);
  eq("R4 only one retry", s.calls(), 2);

  s = script([{ code: 1 }, new Error("exec timeout")]);
  rejected = null;
  try { await runWithOneRetry(s.fn); } catch (e) { rejected = e; }
  eq("R5 retry attempted", s.calls(), 2);
  ok("R5 retry failure propagates", !!rejected);

  // pi.exec resolves a timeout as { code: 143, killed: true }, not a rejection.
  s = script([{ code: 143, killed: true }, { code: 0 }]);
  res = await runWithOneRetry(s.fn);
  eq("R6 killed result not retried", s.calls(), 1);
  eq("R6 returns killed result", res.code, 143);
}

// ---- F12: a clear from a non-owner never deletes the dot of a pane that still runs pi ----

async function tF12() {
  cleanState();
  const { win } = newWindow("F12");
  const piPane = splitPane(win, fakePiCommand());
  await waitForPi(piPane);
  // The recorded owner is dead (owner churn / state restored from a stale copy) but pi is live in the pane.
  writeState(piPane, GREEN, "t-stale-owner", String(deadPid()), "1");
  runScript(["--refresh-window", win]);
  eq("F12 dot present before the clear", dotsOf(win), GREEN);
  const r = runScript(["clear"], { TMUX_PANE: piPane });
  eq("F12 clear exits 0", r.status, 0);
  eq("F12 file kept: pi is still live in the pane", existsSync(join(STATUS, piPane)), true);
  eq("F12 dot kept", dotsOf(win), GREEN);
  // The same clear in a pane WITHOUT pi (dead owner) still deletes (F3 shape, shell pane).
  const shell = splitPane(win);
  writeState(shell, GREEN, "t-dead", String(deadPid()), "1");
  const r2 = runScript(["clear"], { TMUX_PANE: shell });
  eq("F12 no pi in the pane: clear deletes", existsSync(join(STATUS, shell)), false);
  eq("F12 no pi: exit 0", r2.status, 0);
}

// ---- F13: argument and pane-resolution hardening ----

async function tF13() {
  cleanState();
  const { pane } = newWindow("F13");
  // no argument is a usage error, not an implicit clear
  writeState(pane, GREEN, "t-keep", String(process.pid), "1");
  let r = runScript([], { TMUX_PANE: pane });
  ok("F13 no argument fails", r.status !== 0);
  ok("F13 no argument says usage", /usage|state/i.test(r.err || ""));
  eq("F13 no argument touches nothing", existsSync(join(STATUS, pane)), true);
  // TMUX_PANE set but not a pane of this server: fail, never fall back to the caller's ancestry pane
  r = runScript(["ready"], { TMUX_PANE: "%999999" });
  ok("F13 set-but-unknown TMUX_PANE fails", r.status !== 0);
  ok("F13 distinct message (not 'is unset')", /%999999/.test(r.err || "") && !/is unset/.test(r.err || ""));
  eq("F13 set-but-unknown writes nothing", stateFiles().filter((f) => f === "%999999").length, 0);
}

// ---- F14: dead-owner lock left by a killed holder is stolen ----

async function tF14() {
  cleanState();
  const { win, pane } = newWindow("F14");
  const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  const slowDir = join(TMP, "slow-bin");
  mkdirSync(slowDir, { recursive: true });
  writeFileSync(join(slowDir, "tmux"), `#!/bin/sh\nsleep 1\nexec "${realTmux}" "$@"\n`);
  spawnSync("chmod", ["+x", join(slowDir, "tmux")]);
  const env = { ...BASE_ENV, PATH: slowDir + ":" + process.env.PATH, TMUX_PANE: pane };
  const child = spawn("bash", [SCRIPT, "working"], { env });
  children.push(child);
  try {
    const owner = await waitFor("lock owner file", () => {
      try { const v = readFileSync(join(STATUS, ".lock.d", "owner"), "utf8"); return v ? v : null; } catch { return null; }
    }, 10000);
    eq("F14 owner file holds the holder pid", owner, String(child.pid));
  } finally {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    await new Promise((r) => child.on("exit", r));
  }
  const t0 = Date.now();
  const r = runScript(["working"], { TMUX_PANE: pane });
  eq("F14 second run steals the dead-owner lock", r.status, 0);
  ok(`F14 steal is fast (${Date.now() - t0}ms < 3500)`, Date.now() - t0 < 3500);
  eq("F14 dots after steal", dotsOf(win), WORKING);
  eq("F14 lock dir released", existsSync(join(STATUS, ".lock.d")), false);
}

// ---- F16: an old ownerless lock dir (holder died between mkdir and owner write) is stolen ----

async function tF16() {
  cleanState();
  const { win, pane } = newWindow("F16");
  const lock = join(STATUS, ".lock.d");
  mkdirSync(lock);
  const old = new Date(Date.now() - 10000);
  utimesSync(lock, old, old);
  const t0 = Date.now();
  const r = runScript(["working"], { TMUX_PANE: pane });
  eq("F16 stale ownerless lock stolen", r.status, 0);
  ok(`F16 steal is fast (${Date.now() - t0}ms < 3500)`, Date.now() - t0 < 3500);
  eq("F16 dots after steal", dotsOf(win), WORKING);
  eq("F16 lock dir released", existsSync(lock), false);
}

// ---- F17: default status dir is keyed by tmux server (pane ids repeat across servers) ----

async function tF17() {
  cleanState();
  const { win, pane } = newWindow("F17");
  const home = join(TMP, "home-per-server");
  mkdirSync(home, { recursive: true });
  const r = runScript(["working"], { HOME: home, TMUX_PANE: pane, PI_TMUX_STATUS_DIR: undefined });
  eq("F17 per-server default write exits 0", r.status, 0);
  const parts = BASE_ENV.TMUX.split(",");
  const sockName = parts[0].split("/").pop().replace(/[^A-Za-z0-9._+-]/g, "_");
  const dir = join(home, ".tmux", "pi_status", `${sockName}-${parts[1]}`);
  eq("F17 state file in per-server dir", existsSync(join(dir, pane)), true);
  eq("F17 dot set from per-server state", dotsOf(win), WORKING);
  eq("F17 no flat pane file", existsSync(join(home, ".tmux", "pi_status", pane)), false);
}

// ---- main ----

async function run(label, fn) {
  try { await fn(); }
  catch (e) { fail++; failures.push(`  ${label}\n     -> threw: ${(e && e.message) || e}`); }
}

try {
  await setup();
  await run("F1", tF1);
  await run("F2", tF2);
  await run("F3", tF3);
  await run("F4", tF4);
  await run("F5", tF5);
  await run("F6", tF6);
  await run("F7", tF7);
  await run("F8", tF8);
  await run("F9", tF9);
  await run("F10", tF10);
  await run("F11", tF11);
  await run("F12", tF12);
  await run("F13", tF13);
  await run("F14", tF14);
  await run("F15", tF15);
  await run("F16", tF16);
  await run("F17", tF17);
  await run("R", tRetry);
} finally {
  await teardown();
}
eq("teardown removed socket", existsSync(SOCK_PATH), false);

assert.ok(pass > 0);
console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
