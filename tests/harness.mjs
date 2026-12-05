// Test suite for the spotify-loon-plugin scripts.
// Runs each script in a fresh VM context with fake Loon globals, asserts on the output
// with an independent protobuf reader (so a bug in the script cannot hide itself).
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const REPO = process.env.SPOT_REPO || path.resolve(import.meta.dirname, "..");
const SCRIPTS = path.join(REPO, "Scripts/Spotify");

// ============================================================
// protobuf primitives (write for fixtures, read for assertions)
// ============================================================
function varint(n) {
  const out = [];
  while (n >= 0x80) { out.push((n % 0x80) | 0x80); n = Math.floor(n / 0x80); }
  out.push(n);
  return Buffer.from(out);
}
const cat = (...a) => Buffer.concat(a);
const ld = (no, payload) => cat(varint(no * 8 + 2), varint(payload.length), payload);
const vint = (no, v) => cat(varint(no * 8), varint(v));
const str = (s) => Buffer.from(s, "utf8");
const txt = (u8) => (u8 == null ? "" : Buffer.from(u8).toString("utf8"));

function readVarint(b, p) {
  let v = 0, s = 0;
  for (;;) {
    if (p >= b.length) throw new Error("truncated varint");
    const x = b[p++];
    v += (x & 0x7f) * 2 ** s;
    if ((x & 0x80) === 0) return { v, p };
    s += 7;
  }
}
function fields(b) {
  const out = [];
  let p = 0;
  while (p < b.length) {
    const st = p;
    const k = readVarint(b, p); p = k.p;
    const no = Math.floor(k.v / 8), w = k.v % 8;
    let ps = -1, pe = -1;
    if (w === 0) p = readVarint(b, p).p;
    else if (w === 1) p += 8;
    else if (w === 5) p += 4;
    else if (w === 2) { const l = readVarint(b, p); ps = l.p; pe = l.p + l.v; p = pe; }
    else throw new Error("bad wire " + w);
    if (p > b.length) throw new Error("truncated field");
    out.push({ no, w, raw: b.subarray(st, p), payload: ps >= 0 ? b.subarray(ps, pe) : null });
  }
  return out;
}
function allFields(b, depth = 0, acc = []) {
  let fs2;
  try { fs2 = fields(b); } catch { return acc; }
  for (const f of fs2) {
    if (f.no === 1000) { acc.push(1000); continue; }
    acc.push(`${depth}:${f.no}`);
    if (f.w === 2 && depth < 4) allFields(f.payload, depth + 1, acc);
  }
  return acc;
}

// ============================================================
// harness
// ============================================================
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); }
}

function run(scriptName, { url, method = "GET", body, bodyBytes, status = 200, quanx = false }) {
  const src = fs.readFileSync(path.join(SCRIPTS, scriptName), "utf8");
  let result = null;
  const sandbox = {
    console: { log() {} },
    $request: { url, method },
    $response: { status, statusCode: status, body, bodyBytes },
    $done: (v) => { result = v; },
    $notification: { post() {} },
    Uint8Array, ArrayBuffer, DataView, Set, Map, Math, Date, JSON, String, Number,
    Error, Object, Array, Promise, RegExp, parseInt, parseFloat, isNaN,
  };
  if (quanx) sandbox.$task = {};
  const ctx = vm.createContext(sandbox);
  vm.runInContext(src, ctx, { filename: scriptName });
  return result;
}

// ============================================================
// spot-ad-strip.js — unified dispatcher
// ============================================================
const HOME = "https://spclient.wg.spotify.com/casita/v3/home/";
const SCROLL = "https://spclient.wg.spotify.com/scrollsita/v1/scroll/spotify";
const SEARCH = "https://spclient.wg.spotify.com/browsita/v2/browse";
const OTHER = "https://spclient.wg.spotify.com/other/v1/thing";

console.log("\n[ad-strip] home");
{
  const section = (header, content) => ld(1, cat(ld(1, str(header)), content));
  const body = ld(1, cat(
    section("spotify:section:1|shuffle", ld(3, str("ok"))),
    section("spotify:section:2|brand-ad", ld(20, str("ad"))),
    section("spotify:section:3|hpto", ld(3, str("x"))),
    section("spotify:section:4|recently-played", ld(3, str("ok"))),
    section("spotify:section:5|legacy-ad", ld(21, str("ad"))),
  ));
  const out = run("spot-ad-strip.js", { url: HOME, body });
  let kept = [];
  try { kept = fields(fields(out.body)[0].payload).map((f) => txt(fields(f.payload)[0].payload)); } catch {}
  check("drops brand-ad / hpto / field-21 sections", out && out.body && kept.length === 2, `kept=${kept.length}`);
  check("keeps shuffle + recently-played", kept.some((s) => s.includes("shuffle")) && kept.some((s) => s.includes("recently-played")));
  check("output re-parses as valid protobuf", out && out.body && fields(out.body).length === 1);
}
{
  const section = (h) => ld(1, cat(ld(1, str(h)), ld(3, str("ok"))));
  const out = run("spot-ad-strip.js", { url: HOME, body: ld(1, section("spotify:section:1|shuffle")) });
  check("clean home feed passes through untouched", !!out && out.body === undefined);
}
{
  const section = (h, c) => ld(1, cat(ld(1, str(h)), c));
  const body = ld(1, cat(
    section("spotify:section:1|khám-phá", ld(3, str("ok"))),
    section("spotify:section:2|quảng-cáo-brand-ad", ld(3, str("ad"))),
  ));
  const out = run("spot-ad-strip.js", { url: HOME, body });
  const kept = out?.body ? fields(fields(out.body)[0].payload).map((f) => txt(fields(f.payload)[0].payload)) : [];
  check("UTF-8 multibyte section headers decode & strip ad accurately", kept.length === 1 && kept[0] === "spotify:section:1|khám-phá");
}

console.log("\n[ad-strip] scroll");
{
  const body = cat(
    ld(1, ld(1, ld(30, str("ad-one")))),
    ld(1, ld(1, ld(30, str("ad-two")))),
    ld(2, ld(5, str("content"))),
  );
  const out = run("spot-ad-strip.js", { url: SCROLL, body });
  const marks = out && out.body ? allFields(out.body) : [];
  check("hides BOTH nested ad blocks", marks.filter((m) => m === 1000).length === 2, `marks=${JSON.stringify(marks)}`);
  check("content section survives", marks.includes("0:2"));
  check("output re-parses as valid protobuf", out && out.body && fields(out.body).length > 0);
}
{
  const out = run("spot-ad-strip.js", { url: SCROLL, body: ld(1, ld(1, ld(5, str("clean")))) });
  check("clean scroll passes through untouched", !!out && out.body === undefined);
}

console.log("\n[ad-strip] search");
{
  const big = Buffer.alloc(13000, 0x41);
  const small = Buffer.alloc(500, 0x42);
  const body = cat(ld(9, str("header")), ld(1, cat(ld(6, small), ld(6, big), ld(6, big))));
  const out = run("spot-ad-strip.js", { url: SEARCH, body });
  const marks = out && out.body ? allFields(out.body) : [];
  check("hides all oversized field-6 blocks", marks.filter((m) => m === 1000).length === 2);
  check("keeps small field-6 content untouched", marks.includes("1:6"));
  check("output re-parses as valid protobuf", out && out.body && fields(out.body).length > 0);
}
{
  const out = run("spot-ad-strip.js", { url: SEARCH, body: ld(9, str("header")) });
  check("clean search passes through untouched", !!out && out.body === undefined);
}

console.log("\n[ad-strip] safety");
{
  const out = run("spot-ad-strip.js", { url: OTHER, body: ld(1, ld(30, str("not mine"))) });
  check("unknown path passes through untouched", !!out && out.body === undefined);
}
{
  const out = run("spot-ad-strip.js", { url: HOME, body: Buffer.from([0xff, 0xff, 0xff, 0xff]) });
  check("garbage body does not crash", !!out && out.body === undefined);
}
{
  // A string body (shouldn't happen with binary-body-mode, but must not throw)
  const out = run("spot-ad-strip.js", { url: HOME, body: "abc" });
  check("string body does not crash", !!out && out.body === undefined);
}
{
  const out = run("spot-ad-strip.js", { url: SCROLL, status: 304, body: ld(1, ld(30, str("ad"))) });
  check("non-200 status passes through untouched", !!out && out.body === undefined);
}
{
  const out = run("spot-ad-strip.js", { url: SCROLL, body: Buffer.alloc(0) });
  check("empty body passes through untouched", !!out && out.body === undefined);
}
{
  // Nested binary blob containing zero-tag (0x00) alongside a valid ad field
  const body = cat(ld(1, Buffer.from([0x00, 0xff, 0x7f])), ld(2, ld(30, str("ad"))));
  const out = run("spot-ad-strip.js", { url: SCROLL, body });
  const marks = out?.body ? allFields(out.body) : [];
  check("zero-tag binary blob skipped without crashing while ad still hidden", marks.includes(1000));
}
{
  const payload = ld(1, ld(30, str("ad-qx")));
  const ab = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
  const out = run("spot-ad-strip.js", { url: SCROLL, bodyBytes: ab, quanx: true });
  check("Quantumult X mode returns ArrayBuffer in bodyBytes", out?.bodyBytes instanceof ArrayBuffer && allFields(new Uint8Array(out.bodyBytes)).includes(1000));
}

// ============================================================
// spot-proto-ev3.js — premium attribute patching
// ============================================================
// UcsResponseWrapper { success = 1 { accountAttributesSuccess = 1 { accountAttributes = 3 } ,
//                                       resolveSuccess = 2 { configuration = 1 } } }
// assignedValue { 1 { 1: scope, 2: name }, 2: metadata, 3|4|5 { 1: value } }
function assignedValue(scope, name, kind, value) {
  const id = cat(ld(1, str(scope)), ld(2, str(name)));
  if (kind === "bool") return cat(ld(1, id), ld(3, value ? ld(1, vint(1, 1)) : Buffer.alloc(0)));
  if (kind === "enum") return cat(ld(1, id), ld(5, ld(1, str(value))));
  return cat(ld(1, id), ld(4, ld(1, vint(1, value))));
}
function attribute(key, kind, value) {
  const inner = kind === "bool" ? vint(2, value ? 1 : 0) : ld(4, str(value));
  return ld(1, cat(ld(1, str(key)), ld(2, inner)));
}
function attributeMap(obj) {
  return cat(...Object.entries(obj).map(([k, [kind, v]]) => attribute(k, kind, v)));
}
// UcsResponseWrapper { success = 1 { 1 { 1: configuration }  ← ev3 unwraps two levels
//                                   configuration = { 3: assignedValue* }
//                                   accountAttributes = 3 { 1: {1: key, 2: value} }* } }
function customRequest({ attributes, values }) {
  const configuration = cat(...values.map((v) => ld(3, v)));
  const success = cat(
    ld(1, ld(1, configuration)),
    ld(3, attributeMap(attributes)),
  );
  return ld(1, success);
}

function readAttributes(bytes) {
  const out = new Map();
  for (const f of fields(bytes)) {
    if (f.no !== 1 || f.w !== 2) continue;
    let key = null, raw = null;
    for (const g of fields(f.payload)) {
      if (g.no === 1 && g.w === 2) key = txt(g.payload);
      if (g.no === 2 && g.w === 2) raw = g.payload;
    }
    if (key == null) continue;
    const inner = fields(raw);
    const boolF = inner.find((g) => g.no === 2 && g.w === 0);
    const strF = inner.find((g) => g.no === 4 && g.w === 2);
    out.set(key, boolF ? { kind: "bool", value: boolF.raw[boolF.raw.length - 1] !== 0 } : strF ? { kind: "str", value: txt(strF.payload) } : { kind: "other" });
  }
  return out;
}

const CUSTOMIZE = "https://spclient.wg.spotify.com/user-customization-service/v1/customize";

console.log("\n[proto] ev3 customize");
{
  const body = customRequest({
    attributes: {
      type: ["str", "free"],
      ads: ["bool", true],
      name: ["str", "Free"],
      "ad-use-adlogic": ["bool", true],
      "is-premium-eligible": ["bool", true],
      shuffle: ["bool", true],
    },
    values: [
      assignedValue("ios-feature-queue", "enable_common_capping", "bool", true),
      assignedValue("ios-feature-settings", "crossfade_enabled", "bool", false),
      assignedValue("ios-feature-settings", "some_untouched_flag", "bool", true),
    ],
  });
  const out = run("spot-proto-ev3.js", { url: CUSTOMIZE, method: "POST", body });
  check("script produced a body", out && out.body && out.body.length > 0);
  let attrs = new Map(), values = [];
  try {
    const success = fields(out.body)[0].payload;
    // configuration = success.1.1 ; accountAttributes = success.3
    const lvl1 = fields(success).find((f) => f.no === 1);
    const cfg = fields(lvl1.payload).find((f) => f.no === 1);
    values = fields(cfg.payload).filter((f) => f.no === 3).map((f) => {
      // assignedValue { 1 { 1: scope, 2: name } }
      const lvl1 = fields(f.payload).find((g) => g.no === 1);
      return txt(fields(lvl1.payload).find((g) => g.no === 2).payload);
    });
    const attrNode = fields(success).find((f) => f.no === 3);
    attrs = readAttributes(attrNode.payload);
  } catch (e) { console.log("    parse error: " + e.stack); }

  check("type becomes premium", attrs.get("type")?.value === "premium", attrs.get("type")?.value);
  check("ads becomes false", attrs.get("ads")?.value === false);
  check("name becomes Spotify Premium", attrs.get("name")?.value === "Spotify Premium");
  check("catalogue becomes premium", attrs.get("catalogue")?.value === "premium");
  check("product-expiry is a date", /^\d{4}-\d{2}-\d{2}T/.test(attrs.get("product-expiry")?.value || ""), attrs.get("product-expiry")?.value);
  check("ad-use-adlogic is removed", !attrs.has("ad-use-adlogic"));
  check("is-premium-eligible is removed", !attrs.has("is-premium-eligible"));
  check("shuffle is removed", !attrs.has("shuffle"));
  check("capping rule removes enable_common_capping", !values.includes("enable_common_capping"), JSON.stringify(values.slice(0, 5)));
  // With a snapshot, the whole server assignment list is replaced by the snapshot (only
  // the keys in LIVE_ASSIGNMENT_KEYS are carried over), so the patched result is large.
  check("snapshot replaces server assignments", values.length > 100, `count=${values.length}`);
  check("crossfade rule applied from snapshot", values.includes("crossfade_enabled"));
}

console.log("\n[proto] ev3 configuration endpoint (remote-config-resolver)");
{
  // The configuration response is a oneof wrapper: field 1 carries the configuration.
  const configuration = cat(...[
    assignedValue("ios-feature-queue", "enable_common_capping", "bool", true),
    assignedValue("ios-feature-remoteconfiguration", "keep_me", "bool", true),
  ].map((v) => ld(3, v)));
  const body = ld(1, configuration);
  const url = "https://spclient.wg.spotify.com/remote-config-resolver/v1/configuration?reason=test";
  const out = run("spot-proto-ev3.js", { url, method: "POST", body });
  check("configuration endpoint produces a body", out && out.body && out.body.length > 0);
  let names = [];
  try {
    const cfg = fields(out.body).find((f) => f.no === 1);
    names = fields(cfg.payload).filter((f) => f.no === 3).map((f) => {
      const id = fields(f.payload).find((g) => g.no === 1);
      return txt(fields(id.payload).find((g) => g.no === 2).payload);
    });
  } catch (e) { console.log("    parse error: " + e.message); }
  check("capping rule applied on configuration endpoint", !names.includes("enable_common_capping"));
  check("configuration endpoint keeps snapshot values", names.length > 100, `count=${names.length}`);
}
{
  // A body that is not a configuration/attributes message must pass through untouched.
  const body = cat(ld(1, str("definitely not config")), ld(2, vint(1, 7)));
  const url = "https://spclient.wg.spotify.com/remote-config-resolver/v1/configuration";
  const out = run("spot-proto-ev3.js", { url, method: "GET", body });
  check("unknown layout passes through untouched", !!out && out.body === undefined);
}

console.log("\n[proto] ev3 safety");
{
  const out = run("spot-proto-ev3.js", { url: CUSTOMIZE, method: "POST", body: Buffer.from([0xff, 0xff]) });
  check("garbage body does not crash", !!out);
}
{
  const out = run("spot-proto-ev3.js", { url: "https://spclient.wg.spotify.com/unknown", method: "POST", body: Buffer.alloc(10) });
  check("unknown path passes through", !!out && out.body === undefined);
}
{
  const out = run("spot-proto-ev3.js", { url: CUSTOMIZE, method: "POST", body: Buffer.alloc(0) });
  check("empty body passes through", !!out && out.body === undefined);
}
{
  const out = run("spot-proto-ev3.js", { url: CUSTOMIZE, method: "POST", status: 304, body: Buffer.from("x") });
  check("non-200 response passes through", !!out && out.body === undefined);
}

// ============================================================
// spot-gabo.js — canned empty response
// ============================================================
console.log("\n[gabo] spot-gabo.js");
{
  const out = run("spot-gabo.js", { url: "https://spclient.wg.spotify.com/gabo-receiver-service/v3/events", method: "POST", body: Buffer.from("{}") });
  check("returns a response object", !!out && !!out.response);
  check("status 200 with empty body", out?.response?.status === 200 && out.response.body === "");
  check("content-length header is 0", out?.response?.headers?.["content-length"] === "0");
  check("date header is a valid HTTP date", !Number.isNaN(Date.parse(out?.response?.headers?.date || "")));
  check("omits alt-svc so client does not retry blocked QUIC", !("alt-svc" in (out?.response?.headers || {})));
}

// ============================================================
// Spotify.plugin — static consistency checks
// ============================================================
console.log("\n[plugin] Spotify.plugin");
{
  const plugin = fs.readFileSync(path.join(REPO, "Spotify.plugin"), "utf8");
  const lines = plugin.split(/\r?\n/);
  const scripts = lines.filter((l) => /^\S.* = type=(http-request|http-response)/.test(l));

  check("no unreplaced template placeholders", !/\{\{\{.*\}\}\}/.test(plugin));
  check("plugin has a version tag", /^#!version=/m.test(plugin));

  // every script-path must point at a file that exists in the repo
  for (const line of scripts) {
    const name = line.slice(0, line.indexOf(" = type="));
    const m = /script-path=https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/refs\/heads\/[^/]+\/([^,]+)/.exec(line);
    const rel = m ? decodeURIComponent(m[1]) : null;
    const exists = rel ? fs.existsSync(path.join(REPO, rel)) : false;
    check(`${name}: script-path file exists (${rel || "unparsed"})`, exists);
  }

  // no two scripts may claim the same URL shape for the same phase
  const seen = new Map();
  for (const line of scripts) {
    const phase = /type=(http-request|http-response)/.exec(line)[1];
    const pattern = /pattern=([^,]+)/.exec(line)?.[1];
    const key = `${phase} ${pattern}`;
    check(`${line.slice(0, line.indexOf(" ="))}: pattern is unique`, !seen.has(key), `duplicate of ${seen.get(key)}`);
    seen.set(key, line.slice(0, line.indexOf(" =")));
  }

  // every pattern must be a valid regex
  for (const line of scripts) {
    const pattern = /pattern=([^,]+)/.exec(line)?.[1];
    let ok = false;
    try { new RegExp(pattern); ok = true; } catch {}
    check(`${line.slice(0, line.indexOf(" ="))}: pattern compiles`, ok, pattern);
  }

  // untracked / deleted scripts must not be referenced
  check("references spot-ad-strip.js", /spot-ad-strip\.js/.test(plugin));
  check("no longer references the three old ad scripts", !/spot-No(Home|Scroll|Search)Ad\.js/.test(plugin));
  check("strips both if-none-match and if-modified-since", /header-del 'if-none-match'/.test(plugin) && /header-del 'if-modified-since'/.test(plugin));
  check("all spclient regexes use bounded non-capturing host group", !/\.\*-spclient/.test(plugin));
}

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"}: ${pass} passed, ${fail} failed`);
if (fail) { console.log("failed:\n  " + failures.join("\n  ")); process.exit(1); }
