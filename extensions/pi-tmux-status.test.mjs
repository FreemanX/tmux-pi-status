/**
 * Tests for ./pi-tmux-status.ts (extension tap, spool rewrite, clear handling, script fallback).
 * Run: node pi-tmux-status.test.mjs
 *
 * Each case runs in a child node process with a sandbox HOME/TMPDIR/spool and a fake pi API.
 * Cases:
 *  P1 bundled script fallback, session start + reload session id rewrite, clear ignored, exit cleanup
 *  P2 exit cleanup runs clear synchronously and removes the spool (no pi.exec: child_process fallback)
 *  P3 drive mode with a missing script notifies once in the TUI
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const EXTENSION_URL = pathToFileURL(join(HERE, "pi-tmux-status.ts")).href;
const BUNDLED_SCRIPT = join(ROOT, "tmux", "pi_status_update.sh");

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

const DRIVER = `
import { readFileSync, writeFileSync } from "node:fs";
const { default: ext } = await import(process.env.EXTENSION_URL);
const mode = process.argv[2];
const out = process.argv[3];
const tick = () => new Promise((r) => setTimeout(r, 80));
function makePi(sessionId, withExec) {
  const handlers = new Map();
  const calls = { exec: [], notify: [] };
  const pi = {
    on(name, fn) { handlers.set(name, fn); },
  };
  if (withExec) {
    pi.exec = (command, args, options) => {
      calls.exec.push({ command, args, options });
      return Promise.resolve({ code: 0 });
    };
  }
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: { notify(message, level) { calls.notify.push({ message, level }); } },
    sessionManager: { getSessionId() { return sessionId; } },
  };
  return { pi, calls, handlers, start() { handlers.get("session_start")?.({}, ctx); } };
}
const report = (state, rest = "") => process.stdout.write("\\x1b]7501;state=" + state + rest + "\\x1b\\\\");
const result = {};
if (mode === "fallback") {
  const a = makePi("sess-1", true);
  await ext(a.pi);
  report("idle", ":app=pi");
  a.start();
  await tick();
  result.afterStart = readFileSync(process.env.SPOOL_FILE, "utf8");
  result.exec1 = a.calls.exec;
  const b = makePi("sess-2", true);
  await ext(b.pi);
  b.start();
  await tick();
  result.afterReload = readFileSync(process.env.SPOOL_FILE, "utf8");
  result.exec2 = b.calls.exec;
  report("clear");
  await tick();
  result.afterClear = readFileSync(process.env.SPOOL_FILE, "utf8");
  result.exec3 = b.calls.exec;
  writeFileSync(out, JSON.stringify(result));
} else if (mode === "exit") {
  const a = makePi("sess-exit", false);
  await ext(a.pi);
  a.start();
  report("idle", ":app=pi");
  await tick();
  result.beforeExit = readFileSync(process.env.SPOOL_FILE, "utf8");
  report("clear");
  await tick();
  result.afterClear = readFileSync(process.env.SPOOL_FILE, "utf8");
  writeFileSync(out, JSON.stringify(result));
} else if (mode === "missing") {
  const a = makePi("sess-missing", true);
  await ext(a.pi);
  a.start();
  await tick();
  result.notify = a.calls.notify;
  writeFileSync(out, JSON.stringify(result));
}
`;

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "pi-tmux-status-test-"));
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  const spool = join(dir, "spool");
  const state = join(dir, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(spool, { recursive: true });
  mkdirSync(state, { recursive: true });
  const driver = join(dir, "driver.mjs");
  writeFileSync(driver, DRIVER);
  const resultPath = join(dir, "result.json");
  const fakeScript = join(dir, "fake_script.sh");
  const fakeLog = join(dir, "fake.log");
  writeFileSync(fakeScript, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${fakeLog}"\nexit 0\n`);
  chmodSync(fakeScript, 0o755);
  return { dir, home, tmp, spool, state, driver, resultPath, fakeScript, fakeLog };
}

function runDriver(sb, mode, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: sb.home,
    TMPDIR: sb.tmp,
    TMUX: "/tmp/tmux-999/default,4242,0",
    TMUX_PANE: "%7",
    PI_OSC_STATUS: "drive",
    PI_STATUS_SPOOL_DIR: sb.spool,
    PI_TMUX_STATUS_DIR: sb.state,
    EXTENSION_URL,
    SPOOL_FILE: join(sb.spool, "default-4242-%7"),
    ...extraEnv,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const r = spawnSync(process.execPath, [sb.driver, mode, sb.resultPath], { env, encoding: "utf8" });
  if (r.status !== 0) {
    failures.push(`  driver ${mode} failed rc=${r.status}\n     stderr: ${r.stderr}\n     stdout: ${r.stdout}`);
    fail++;
    return null;
  }
  return JSON.parse(readFileSync(sb.resultPath, "utf8"));
}

// Pre-create a staging dir of the right content hash with a truncated module:
// load-lib must detect the mismatch and replace it (not import the broken file).
function seedTruncatedStaging(sb) {
  const libDir = join(HERE, "lib");
  const modules = readdirSync(libDir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs")).sort();
  const hash = createHash("sha1");
  for (const f of modules) hash.update(f).update(readFileSync(join(libDir, f)));
  const root = join(sb.tmp, `pi-ext-lib-${process.getuid()}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const dir = join(root, hash.digest("hex").slice(0, 12));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "osc7501.mjs"), "export const broken =");
  return dir;
}

function tP1() {
  const sb = makeSandbox();
  try {
    const staged = seedTruncatedStaging(sb);
    const res = runDriver(sb, "fallback", { PI_TMUX_STATUS_SCRIPT: undefined });
    if (!res) return;
    const start = JSON.parse(res.afterStart);
    eq("P1 startup spool state", start.state, "idle");
    eq("P1 session_start rewrite id", start.session_id, "sess-1");
    eq("P1 bundled script fallback used", res.exec1.map((c) => [c.command, c.args]), [["bash", [BUNDLED_SCRIPT, "ready"]]]);
    const reloaded = JSON.parse(res.afterReload);
    eq("P1 reload rewrites session id without new report", [reloaded.state, reloaded.session_id], ["idle", "sess-2"]);
    eq("P1 reload does not re-run dots", res.exec2, []);
    const afterClear = JSON.parse(res.afterClear);
    eq("P1 temporary clear keeps spool", [afterClear.state, afterClear.session_id], ["idle", "sess-2"]);
    eq("P1 temporary clear does not run dots", res.exec3, []);
    eq("P1 exit removes spool", existsSync(join(sb.spool, "default-4242-%7")), false);
    eq("P1 truncated staged module replaced",
      readFileSync(join(staged, "osc7501.mjs")).equals(readFileSync(join(HERE, "lib", "osc7501.mjs"))), true);
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

function tP2() {
  const sb = makeSandbox();
  try {
    const res = runDriver(sb, "exit", { PI_TMUX_STATUS_SCRIPT: sb.fakeScript });
    if (!res) return;
    eq("P2 spool exists before exit", JSON.parse(res.beforeExit).state, "idle");
    eq("P2 clear report ignored before exit", JSON.parse(res.afterClear).state, "idle");
    eq("P2 exit removes spool", existsSync(join(sb.spool, "default-4242-%7")), false);
    const lines = existsSync(sb.fakeLog) ? readFileSync(sb.fakeLog, "utf8").trim().split("\n") : [];
    eq("P2 fallback ran ready async and clear synchronously at exit", lines, ["ready", "clear"]);
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

function tP3() {
  const sb = makeSandbox();
  try {
    const missing = join(sb.dir, "missing-script.sh");
    const res = runDriver(sb, "missing", { PI_TMUX_STATUS_SCRIPT: missing });
    if (!res) return;
    eq("P3 one warning", res.notify.length, 1);
    ok("P3 warning is about the missing script", res.notify[0] && /not found/.test(res.notify[0].message), JSON.stringify(res.notify));
    eq("P3 warning level", res.notify[0] && res.notify[0].level, "warning");
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

for (const [label, fn] of [["P1", tP1], ["P2", tP2], ["P3", tP3]]) {
  try { fn(); }
  catch (e) { fail++; failures.push(`  ${label}\n     -> threw: ${(e && e.message) || e}`); }
}

assert.ok(pass > 0);
console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
