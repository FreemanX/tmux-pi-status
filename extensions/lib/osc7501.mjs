/**
 * Incremental parser for OSC 7501 program status reports (pi 1.1.0 wire format).
 *
 * pi reports on stdout as ESC ] 7501 ; state=<s>[:app=pi][:kind=<k>][:msg=<base64>] ST,
 * pairs joined by ':', state in working|blocked|done|error|idle|clear ('clear' has no
 * app; msg is standard-alphabet base64 UTF-8 and may be absent). At startup with no
 * PI_PROGRAM_STATUS env pi sends one query (payload '?') instead of reports.
 *
 * feed() accepts a string or a Buffer/Uint8Array (scanned as latin1 so byte
 * indices line up; msg still decodes as UTF-8 from its base64) and returns the
 * complete events found in that chunk: [{state, app, kind, msg}] with absent
 * fields left undefined. Both ST (ESC backslash) and BEL terminators end a
 * report. The query, payloads without state=, and unknown apps (allowlist: pi)
 * are ignored; bad base64 drops the msg but keeps the state; consecutive
 * identical (state, kind, msg) events are deduped. A partial report stays
 * buffered across chunks; complete reports are extracted first, then only the
 * unterminated remainder is capped (~4096 bytes) and resynced on overflow, so
 * an unterminated flood can neither grow memory nor wedge the parser.
 * Chunks without any marker take a fast path when the buffer is empty, keeping
 * only a trailing split-marker prefix. feed() never throws: garbage in yields
 * [] out.
 */

const START = "\x1b]7501;";
const ST = "\x1b\\";
const BEL = "\x07";
const CAP = 4096; // max buffered partial-report bytes before resync
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeMsg(raw) {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  if (raw.length % 4 !== 0 || !B64_RE.test(raw)) return undefined;
  try {
    return Buffer.from(raw, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function parsePayload(payload) {
  if (payload.length === 0 || payload[0] === "?") return null; // startup query echo
  let state;
  let app;
  let kind;
  let msgRaw;
  let hasMsg = false;
  for (const part of payload.split(":")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    // First occurrence wins; unknown keys are ignored.
    if (key === "state" && state === undefined) state = value;
    else if (key === "app" && app === undefined) app = value;
    else if (key === "kind" && kind === undefined) kind = value;
    else if (key === "msg" && !hasMsg) { msgRaw = value; hasMsg = true; }
  }
  if (!state) return null; // missing or empty state
  if (app === undefined) {
    if (state !== "clear") return null; // only clear has no app
  } else if (app !== "pi") {
    return null; // app allowlist: pi
  }
  const event = { state };
  if (app !== undefined) event.app = app;
  if (kind !== undefined && kind !== "") event.kind = kind;
  if (hasMsg) {
    const msg = decodeMsg(msgRaw);
    if (msg !== undefined) event.msg = msg; // bad base64: msg dropped, state kept
  }
  return event;
}

export function createOsc7501Parser() {
  let buf = "";
  let lastKey = null; // JSON key of the last emitted event, for dedupe

  // Longest suffix of s that is a proper prefix of START: the only bytes worth
  // keeping when no complete marker is present (the marker may split across chunks).
  const markerTail = (s) => {
    const max = Math.min(START.length - 1, s.length);
    for (let n = max; n >= 1; n--) {
      if (START.startsWith(s.slice(-n))) return s.slice(-n);
    }
    return "";
  };

  const feed = (chunk) => {
    try {
      let text;
      if (typeof chunk === "string") text = chunk;
      else if (Buffer.isBuffer(chunk)) text = chunk.toString("latin1");
      else if (chunk instanceof Uint8Array) text = Buffer.from(chunk).toString("latin1");
      else return [];
      if (buf.length === 0 && !text.includes(START)) {
        buf = markerTail(text); // fast path, keep only a split-marker tail
        return [];
      }
      buf += text;
      const events = [];
      for (;;) {
        let start = buf.indexOf(START);
        if (start === -1) {
          buf = markerTail(buf);
          return events;
        }
        if (start > 0) {
          buf = buf.slice(start);
          start = 0;
        }
        const bel = buf.indexOf(BEL, START.length);
        const st = buf.indexOf(ST, START.length);
        let end = -1;
        let termLen = 0;
        if (bel !== -1 && (st === -1 || bel < st)) {
          end = bel;
          termLen = 1;
        } else if (st !== -1) {
          end = st;
          termLen = ST.length;
        }
        if (end === -1) {
          const newer = buf.indexOf(START, START.length);
          if (newer !== -1) {
            buf = buf.slice(newer); // older start never terminated: resync to the newer one
            continue;
          }
          if (buf.length > CAP) buf = markerTail(buf); // one runaway report: abandon it
          return events;
        }
        const newer = buf.indexOf(START, START.length);
        if (newer !== -1 && newer < end) {
          buf = buf.slice(newer); // older start never terminated: resync to the newer one
          continue;
        }
        const event = parsePayload(buf.slice(START.length, end));
        buf = buf.slice(end + termLen);
        if (event !== null) {
          const key = JSON.stringify([event.state, event.kind, event.msg]);
          if (key !== lastKey) {
            lastKey = key;
            events.push(event);
          }
        }
      }
    } catch {
      return [];
    }
  };

  return { feed };
}
