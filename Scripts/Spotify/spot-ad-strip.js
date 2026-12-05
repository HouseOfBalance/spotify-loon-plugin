// Unified ad stripper for the Spotify browse endpoints.
//
// Three response shapes need three different strategies, dispatched on the request URL:
//
//   casita/v*/home/*              → the section list is rebuilt without ad sections
//   scrollsita/v*/scroll/spotify  → field 30 (the ad block) is renumbered to 1000
//   browsita/v*/browse            → field 6, when larger than MIN_AD_SIZE, is the
//                                   sponsored block and is renumbered to 1000
//
// Renumbering to an unknown field makes the client skip the message while keeping every
// enclosing length valid, so the rest of the response stays intact. Ad sections in the
// home feed are identified by name (e.g. "brand-ad", the video HPTO shown under the
// shortcuts) or by their content field (20: brand ad, 21: legacy home ad); the whole
// section is dropped and the wrapper re-encoded. Anything unexpected passes through
// unchanged, as does any response for an unknown path.

const AD_NAME = /\|(?:hpto|brand-ad|[a-z0-9-]*-ad)$/;
const AD_FIELDS = new Set([20, 21]);
const SCROLL_AD_FIELD = 30;
const SEARCH_AD_FIELD = 6;
const MIN_AD_SIZE = 12000;
const UNKNOWN_FIELD = 1000;
const MAX_DEPTH = 3;

function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value, pos };
    shift += 7;
  }
}

function writeVarint(value) {
  const out = [];
  while (value >= 0x80) {
    out.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  out.push(value);
  return out;
}

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// Parses one protobuf message into its fields (raw bytes of each field are kept).
function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const key = readVarint(buf, pos);
    const no = Math.floor(key.value / 8);
    const wire = key.value % 8;
    pos = key.pos;
    let payloadStart = -1;
    let payloadEnd = -1;
    if (wire === 0) pos = readVarint(buf, pos).pos;
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const len = readVarint(buf, pos);
      payloadStart = len.pos;
      payloadEnd = len.pos + len.value;
      pos = payloadEnd;
    } else throw new Error("unsupported wire type " + wire);
    if (pos > buf.length) throw new Error("truncated field");
    fields.push({ no, wire, raw: buf.subarray(start, pos), payloadStart, payloadEnd });
  }
  return fields;
}

function wrap(no, payload) {
  return concat([Uint8Array.from(writeVarint(no * 8 + 2)), Uint8Array.from(writeVarint(payload.length)), payload]);
}

// ---------------------------------------------------------------------------
// scrollsita / browsita: rename an offending field to an unknown one
// ---------------------------------------------------------------------------

// Returns the rebuilt message with every matching field renamed, or null if none matched.
function renameFields(buf, depth, matches, stats) {
  const fields = parseFields(buf);
  let changed = false;
  const parts = [];
  for (const f of fields) {
    if (f.wire !== 2) {
      parts.push(f.raw);
      continue;
    }
    const payload = buf.subarray(f.payloadStart, f.payloadEnd);
    if (matches(f, payload)) {
      parts.push(wrap(UNKNOWN_FIELD, payload));
      stats.removed++;
      changed = true;
      continue;
    }
    if (depth < MAX_DEPTH) {
      let inner = null;
      try {
        inner = renameFields(payload, depth + 1, matches, stats);
      } catch (e) {
        inner = null; // the payload is not a message (string or bytes)
      }
      if (inner) {
        parts.push(wrap(f.no, inner));
        changed = true;
        continue;
      }
    }
    parts.push(f.raw);
  }
  return changed ? concat(parts) : null;
}

// ---------------------------------------------------------------------------
// casita: drop ad sections from the home feed
// ---------------------------------------------------------------------------

function readString(buf) {
  let out = "";
  for (let i = 0; i < buf.length; i++) out += String.fromCharCode(buf[i]);
  return out;
}

// Reads the header name and the content field number of a section message.
function describeSection(section) {
  let r = readVarint(section, 0);
  if (r.value !== 0x0a) return null; // header must be field 1, length-delimited
  r = readVarint(section, r.pos);
  const headerEnd = r.pos + r.value;
  if (headerEnd > section.length) return null;
  const name = readString(section.subarray(r.pos, headerEnd));
  let contentField = -1;
  if (headerEnd < section.length) {
    const key = readVarint(section, headerEnd);
    contentField = Math.floor(key.value / 8);
  }
  return { name, contentField };
}

function isAd(info) {
  return info !== null && (AD_NAME.test(info.name) || AD_FIELDS.has(info.contentField));
}

function stripHomeSections(body, stats) {
  // Top level: field 1 (key 0x0a) wrapping the section list.
  let r = readVarint(body, 0);
  if (r.value !== 0x0a) return null;
  r = readVarint(body, r.pos);
  const listStart = r.pos;
  const listEnd = listStart + r.value;
  if (listEnd > body.length) return null;

  const kept = [];
  let pos = listStart;
  while (pos < listEnd) {
    const itemStart = pos;
    const key = readVarint(body, pos);
    if ((key.value & 7) !== 2) return null;
    const len = readVarint(body, key.pos);
    const dataStart = len.pos;
    const itemEnd = dataStart + len.value;
    if (itemEnd > listEnd) return null;
    const item = body.subarray(itemStart, itemEnd);
    const info = key.value === 0x0a ? describeSection(body.subarray(dataStart, itemEnd)) : null;
    if (isAd(info)) {
      stats.removed++;
      const label = info.name.slice(info.name.indexOf("|") + 1);
      console.log(`Spotify home: removed section ${label}`);
    } else {
      kept.push(item);
    }
    pos = itemEnd;
  }
  if (stats.removed === 0) return null;

  const newListLen = kept.reduce((n, item) => n + item.length, 0);
  const prefix = [0x0a].concat(writeVarint(newListLen));
  const tail = body.subarray(listEnd);
  const out = new Uint8Array(prefix.length + newListLen + tail.length);
  out.set(prefix, 0);
  let off = prefix.length;
  for (const item of kept) {
    out.set(item, off);
    off += item.length;
  }
  out.set(tail, off);
  return out;
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

const STRATEGIES = [
  {
    name: "home",
    pattern: /\/casita\/v\d+\/home\//,
    label: "ad section",
    run: stripHomeSections,
  },
  {
    name: "scroll",
    pattern: /\/scrollsita\/v\d+\/scroll\/spotify/,
    label: "ad block",
    run: (bytes, stats) => renameFields(bytes, 0, (f) => f.no === SCROLL_AD_FIELD, stats),
  },
  {
    name: "search",
    pattern: /\/browsita\/v\d+\/browse/,
    label: "sponsored block",
    run: (bytes, stats) =>
      renameFields(bytes, 0, (f, payload) => f.no === SEARCH_AD_FIELD && payload.length > MIN_AD_SIZE, stats),
  },
];

try {
  const url = String(($request && $request.url) || "");
  const strategy = STRATEGIES.find((s) => s.pattern.test(url));
  if (!strategy) {
    console.log(`Spotify ads: no strategy for ${url}, pass-through`);
    $done({});
  } else {
    const body = $response.body;
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    const stats = { removed: 0 };
    const out = strategy.run(bytes, stats);
    if (out) {
      console.log(`Spotify ${strategy.name}: ${stats.removed} ${strategy.label}(s) removed`);
      $done({ body: out });
    } else {
      console.log(`Spotify ${strategy.name}: no ${strategy.label} found`);
      $done({});
    }
  }
} catch (e) {
  console.log(`Spotify ads: response left unchanged (${e})`);
  $done({});
}
