/**
 * Tests for ./osc7501.mjs (incremental OSC 7501 program status parser).
 * Run: node osc7501.test.mjs
 *
 * Failure cases (pi 1.1.0 wire format, verified by capture):
 *  F1  a report split across two chunks at EVERY byte boundary still parses,
 *      for every sample (idle, working, done+msg, blocked+kind+msg, error+msg,
 *      clear), as strings and as Buffers
 *  F2  BEL terminator works exactly like ST (ESC backslash)
 *  F3  the startup query (payload starting with '?') is ignored, never an event
 *  F4  an unknown app (allowlist: pi) is ignored
 *  F5  a payload without state= (or with an empty state) is ignored
 *  F6  bad base64 in msg: the msg is dropped but the state is kept
 *  F7  an oversized msg (2048 decoded bytes, pi's own max) is accepted
 *  F8  an oversized flood without a terminator is abandoned (resync) and the
 *      buffer stays bounded: the parser recovers for the next report
 *  F8b the same with a runaway that stays parseable (only the cap can abandon it)
 *  F9  interleaved other OSC (OSC 8 hyperlinks) and 7501 in one chunk: only
 *      the 7501 reports come out
 *  F10 a 7501 report inside a larger render chunk (escape codes, UTF-8 text)
 *      is found; several reports in one chunk come out in order
 *  F11 Buffer and Uint8Array input work like string input, including splits
 *      across a string chunk and a Buffer chunk
 *  F12 multi-byte UTF-8 in msg decodes back to the exact title
 *  F13 a repeated identical event (state, kind, msg) is suppressed; a repeat
 *      after a different event fires again
 *  F14 clear without app is accepted; clear with app=pi too; any other state
 *      without app is ignored
 *  F15 feed never throws: null, undefined, numbers, objects, lone ESC bytes,
 *      stray terminators, and unterminated tails yield [] instead of throwing
 */
import { strict as assert } from "node:assert";
import { createOsc7501Parser } from "./osc7501.mjs";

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

const ESC = "\x1b";
const ST = "\x1b\\";
const BEL = "\x07";
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const rep = (state, rest = "", term = ST) => `${ESC}]7501;state=${state}${rest}${term}`;

const TITLE_ASK = "Allow this?";
const TITLE_PICK = "Pick one: caf\u00e9 \u2603"; // multi-byte UTF-8 on purpose
const SAMPLES = [
  { name: "idle", bytes: rep("idle", ":app=pi"), want: { state: "idle", app: "pi" } },
  { name: "working", bytes: rep("working", ":app=pi"), want: { state: "working", app: "pi" } },
  {
    name: "done+msg", bytes: rep("done", `:app=pi:msg=${b64("my session")}`),
    want: { state: "done", app: "pi", msg: "my session" },
  },
  {
    name: "blocked+kind+msg",
    bytes: rep("blocked", `:app=pi:kind=permission:msg=${b64(TITLE_ASK)}`),
    want: { state: "blocked", app: "pi", kind: "permission", msg: TITLE_ASK },
  },
  {
    name: "error+msg", bytes: rep("error", `:app=pi:msg=${b64("Compaction failed: boom")}`),
    want: { state: "error", app: "pi", msg: "Compaction failed: boom" },
  },
  { name: "clear", bytes: rep("clear"), want: { state: "clear" } },
];

const feedAll = (p, chunks) => chunks.flatMap((c) => p.feed(c));

// --- F1: split at every byte boundary, strings and Buffers ---
for (const s of SAMPLES) {
  for (let i = 1; i < s.bytes.length; i++) {
    const p = createOsc7501Parser();
    const got = feedAll(p, [s.bytes.slice(0, i), s.bytes.slice(i)]);
    eq(`F1 ${s.name} string split at ${i}`, got, [s.want]);
  }
  const buf = Buffer.from(s.bytes, "latin1");
  for (let i = 1; i < buf.length; i++) {
    const p = createOsc7501Parser();
    const got = feedAll(p, [buf.subarray(0, i), buf.subarray(i)]);
    eq(`F1 ${s.name} Buffer split at ${i}`, got, [s.want]);
  }
}

// --- F2: BEL terminator ---
for (const s of SAMPLES) {
  const p = createOsc7501Parser();
  const bel = s.bytes.endsWith(ST) ? s.bytes.slice(0, -ST.length) + BEL : s.bytes;
  eq(`F2 ${s.name} BEL`, p.feed(bel), [s.want]);
}

// --- F3: query echo ignored ---
for (const q of [`${ESC}]7501;?${ST}`, `${ESC}]7501;?${BEL}`, `${ESC}]7501;?anything${ST}`]) {
  eq(`F3 query ${JSON.stringify(q)}`, createOsc7501Parser().feed(q), []);
}
eq("F3 query then report", feedAll(createOsc7501Parser(), [`${ESC}]7501;?${ST}`, rep("idle", ":app=pi")]),
  [{ state: "idle", app: "pi" }]);

// --- F4: unknown app ignored ---
for (const app of ["other", "claude", "codex", "PI", ""]) {
  eq(`F4 app=${JSON.stringify(app)}`, createOsc7501Parser().feed(rep("working", `:app=${app}`)), []);
}

// --- F5: missing or empty state ignored ---
for (const payload of ["app=pi", "kind=permission", "foo=bar", "", "state=", "State=idle:app=pi"]) {
  eq(`F5 payload ${JSON.stringify(payload)}`, createOsc7501Parser().feed(`${ESC}]7501;${payload}${ST}`), []);
}
eq("F5 unknown keys are tolerated", createOsc7501Parser().feed(`${ESC}]7501;state=idle:app=pi:foo=bar${ST}`),
  [{ state: "idle", app: "pi" }]);

// --- F6: bad base64 drops msg, keeps state ---
for (const bad of ["!!!", "abc", "====", "a b", "QQ==QQ=="]) {
  eq(`F6 bad msg ${JSON.stringify(bad)}`,
    createOsc7501Parser().feed(rep("blocked", `:app=pi:kind=permission:msg=${bad}`)),
    [{ state: "blocked", app: "pi", kind: "permission" }]);
}

// --- F7: oversized msg (2048 decoded bytes) accepted ---
{
  const big = "x".repeat(2048);
  const p = createOsc7501Parser();
  const got = p.feed(rep("done", `:app=pi:msg=${b64(big)}`));
  eq("F7 2048-byte msg emits one event", got.length, 1);
  eq("F7 2048-byte msg round-trips", got[0] && got[0].msg, big);
  const bigger = "y".repeat(3000);
  const got2 = createOsc7501Parser().feed(rep("done", `:app=pi:msg=${b64(bigger)}`));
  eq("F7 3000-byte msg still emits (spool truncates later)", got2.length, 1);
}

// --- F8b: a runaway report that STAYS PARSEABLE is abandoned by the buffer cap, not by the allowlist ---
// (filler as ignored keys keeps state=working:app=pi valid; without the 4096-byte cap a late terminator
// would revive a stale 'working' event)
{
  const p = createOsc7501Parser();
  eq("F8b parseable runaway yields nothing", p.feed(`${ESC}]7501;state=working:app=pi` + ":z=pad".repeat(1500)), []);
  eq("F8b late terminator does not revive the runaway", p.feed(ST), []);
  eq("F8b next fresh report parses", p.feed(rep("done", ":app=pi")), [{ state: "done", app: "pi" }]);
}

// --- F8: flood without terminator is abandoned, parser recovers ---
{
  const p = createOsc7501Parser();
  eq("F8 plain garbage yields nothing", p.feed("x".repeat(20000)), []);
  eq("F8 parser still works after garbage", p.feed(rep("working", ":app=pi")), [{ state: "working", app: "pi" }]);
}
{
  // An unterminated report that overflows the buffer is abandoned: its late
  // terminator must NOT complete it, but the next fresh report parses.
  const p = createOsc7501Parser();
  eq("F8 runaway start yields nothing", p.feed(`${ESC}]7501;state=working:app=pi` + "x".repeat(6000)), []);
  eq("F8 late terminator does not revive it", p.feed(ST), []);
  eq("F8 next report parses", p.feed(rep("done", ":app=pi")), [{ state: "done", app: "pi" }]);
}
{
  // A new report starting before the old one terminated resyncs to the new one.
  const p = createOsc7501Parser();
  eq("F8 resync to newer start",
    p.feed(`${ESC}]7501;state=working:app=pi` + rep("idle", ":app=pi")),
    [{ state: "idle", app: "pi" }]);
}

// --- F16: complete report followed by more than the cap in one chunk ---
{
  const p = createOsc7501Parser();
  eq("F16 report + 5000 trailing bytes emits the report",
    p.feed(rep("working", ":app=pi") + "x".repeat(5000)),
    [{ state: "working", app: "pi" }]);
  eq("F16 next report after trailing garbage parses", p.feed(rep("done", ":app=pi")), [{ state: "done", app: "pi" }]);
  const p2 = createOsc7501Parser();
  eq("F16 5000 leading bytes + report emits the report",
    p2.feed("x".repeat(5000) + rep("idle", ":app=pi")),
    [{ state: "idle", app: "pi" }]);
}

// --- F9: interleaved OSC 8 hyperlinks ---
{
  const link = (url, text) => `${ESC}]8;;${url}${ST}${text}${ESC}]8;;${ST}`;
  const p = createOsc7501Parser();
  eq("F9 link + report + link",
    p.feed(link("https://example.com/a?b=7501", "here") + rep("working", ":app=pi") + link("https://x.test", "there")),
    [{ state: "working", app: "pi" }]);
  eq("F9 BEL-terminated link does not confuse", createOsc7501Parser().feed(`${ESC}]8;;https://e.com${BEL}t${ESC}]8;;${BEL}`), []);
}

// --- F10: inside a larger render chunk, in order ---
{
  const chunk = `some ${ESC}[1mrender${ESC}[0m text \u2026 ` + rep("working", ":app=pi")
    + ` middle ${ESC}[31mred${ESC}[0m ` + rep("done", ":app=pi") + " trailing \u2026";
  eq("F10 two reports in a render chunk",
    createOsc7501Parser().feed(chunk),
    [{ state: "working", app: "pi" }, { state: "done", app: "pi" }]);
}

// --- F11: Buffer and Uint8Array input ---
{
  const seq = rep("blocked", `:app=pi:kind=question:msg=${b64(TITLE_PICK)}`);
  const want = [{ state: "blocked", app: "pi", kind: "question", msg: TITLE_PICK }];
  eq("F11 Buffer", createOsc7501Parser().feed(Buffer.from(seq, "latin1")), want);
  eq("F11 Uint8Array", createOsc7501Parser().feed(new Uint8Array(Buffer.from(seq, "latin1"))), want);
  const p = createOsc7501Parser();
  const mid = Math.floor(seq.length / 2);
  eq("F11 string then Buffer split",
    feedAll(p, [seq.slice(0, mid), Buffer.from(seq.slice(mid), "latin1")]), want);
}

// --- F12: multi-byte UTF-8 msg ---
eq("F12 UTF-8 title round-trips",
  createOsc7501Parser().feed(rep("blocked", `:app=pi:kind=question:msg=${b64(TITLE_PICK)}`)),
  [{ state: "blocked", app: "pi", kind: "question", msg: TITLE_PICK }]);

// --- F13: dedupe consecutive identical ---
{
  const p = createOsc7501Parser();
  const w = rep("working", ":app=pi");
  const d = rep("done", ":app=pi");
  eq("F13 first working fires", p.feed(w), [{ state: "working", app: "pi" }]);
  eq("F13 repeat working suppressed", p.feed(w), []);
  eq("F13 still suppressed after ignored input", p.feed(`${ESC}]7501;?${ST}` + w), []);
  eq("F13 done fires", p.feed(d), [{ state: "done", app: "pi" }]);
  eq("F13 working fires again after done", p.feed(w), [{ state: "working", app: "pi" }]);
  const bm = (m) => rep("blocked", `:app=pi:kind=permission:msg=${b64(m)}`);
  eq("F13 same state new msg fires", p.feed(bm("one")), [{ state: "blocked", app: "pi", kind: "permission", msg: "one" }]);
  eq("F13 same state+msg suppressed", p.feed(bm("one")), []);
  eq("F13 same state other msg fires", p.feed(bm("two")), [{ state: "blocked", app: "pi", kind: "permission", msg: "two" }]);
  const c = rep("clear");
  eq("F13 clear fires", p.feed(c), [{ state: "clear" }]);
  eq("F13 repeat clear suppressed", p.feed(c), []);
}

// --- F14: clear without app; other states need app=pi ---
eq("F14 clear without app", createOsc7501Parser().feed(rep("clear")), [{ state: "clear" }]);
eq("F14 clear with app=pi", createOsc7501Parser().feed(rep("clear", ":app=pi")), [{ state: "clear", app: "pi" }]);
for (const s of ["working", "blocked", "done", "error", "idle"]) {
  eq(`F14 ${s} without app ignored`, createOsc7501Parser().feed(rep(s)), []);
}

// --- F15: never throws ---
for (const bad of [null, undefined, 123, {}, [], true]) {
  let threw = null;
  let got = null;
  try {
    got = createOsc7501Parser().feed(bad);
  } catch (err) {
    threw = err;
  }
  ok(`F15 feed(${String(bad)}) never throws`, threw === null, threw ? String(threw) : "");
  eq(`F15 feed(${String(bad)}) yields []`, got, []);
}
for (const s of ["", ESC, `${ESC}]`, `${ESC}]7501`, `${ESC}]7501;state=working`, ST, BEL, "\x1b\\x", "\x00\x01\x02"]) {
  let threw = null;
  let got = null;
  try {
    got = createOsc7501Parser().feed(s);
  } catch (err) {
    threw = err;
  }
  ok(`F15 garbage ${JSON.stringify(s)} never throws`, threw === null, threw ? String(threw) : "");
  eq(`F15 garbage ${JSON.stringify(s)} yields []`, got, []);
}

assert.ok(pass > 0);
console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
