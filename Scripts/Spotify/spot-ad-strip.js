// Unified ad stripper for the Spotify browse endpoints.
//
// Three response shapes need three different strategies, dispatched on the request URL:
//
//   casita/v*/home/*              -> the section list is rebuilt without ad sections
//   scrollsita/v*/scroll/spotify  -> field 30 (the ad block) is renumbered to 1000
//   browsita/v*/browse            -> field 6, when larger than MIN_AD_SIZE, is the
//                                    sponsored block and is renumbered to 1000
//
// Renumbering to an unknown field makes the client skip the message while keeping every
// enclosing length valid, so the rest of the response stays intact. Ad sections in the
// home feed are identified by name (e.g. "brand-ad", the video HPTO shown under the
// shortcuts) or by their content field (20: brand ad, 21: legacy home ad); the whole
// section is dropped and the wrapper re-encoded. Anything unexpected passes through
// unchanged, as does any response for an unknown path or non-200 status.

const AD_NAME = /\|(?:hpto|brand-ad|[^|\s]*-ad)$/i;
const AD_FIELDS = new Set([20, 21]);
const SCROLL_AD_FIELD = 30;
const SEARCH_AD_FIELD = 6;
const MIN_AD_SIZE = 12000;
const UNKNOWN_FIELD = 1000;
const MAX_DEPTH = 3;

const UTF8_DECODER =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: false }) : null;

// Non-throwing protobuf varint reader (bounded to 10 bytes / 64-bit).
function readVarint(buf, pos) {
  let value = 0;
  let shift = 0;
  while (pos < buf.length && shift <= 63) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value, pos };
    shift += 7;
  }
  return null;
}

function varintLen(value) {
  let n = 1;
  while (value >= 0x80) {
    value = Math.floor(value / 0x80);
    n++;
  }
  return n;
}

function putVarint(out, off, value) {
  while (value >= 0x80) {
    out[off++] = (value % 0x80) | 0x80;
    value = Math.floor(value / 0x80);
  }
  out[off++] = value;
  return off;
}

function concat(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].length;
  }
  return out;
}

// Parses one protobuf message into field byte offsets; returns null if not a valid message.
function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const key = readVarint(buf, pos);
    if (key === null) return null;
    const no = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (no < 1) return null;
    pos = key.pos;
    let payloadStart = -1;
    let payloadEnd = -1;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (v === null) return null;
      pos = v.pos;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (len === null) return null;
      payloadStart = len.pos;
      payloadEnd = len.pos + len.value;
      pos = payloadEnd;
    } else {
      return null;
    }
    if (pos > buf.length) return null;
    fields.push({ no, wire, start, end: pos, payloadStart, payloadEnd });
  }
  return fields;
}

function wrap(no, payload) {
  const tag = no * 8 + 2;
  const len = payload.length;
  const out = new Uint8Array(varintLen(tag) + varintLen(len) + len);
  let off = putVarint(out, 0, tag);
  off = putVarint(out, off, len);
  out.set(payload, off);
  return out;
}

// ---------------------------------------------------------------------------
// scrollsita / browsita: rename every offending field to an unknown one
// ---------------------------------------------------------------------------

// Returns true when the buffer is valid UTF-8 with no control characters other than tab/newline.
// Human-readable strings (track titles, curator names, URIs) look like this; protobuf messages do
// not, because their field tags are bytes below 0x20. Recursion stops on text so a string that
// happens to parse as a message is never reshaped.
function looksLikeText(buf) {
  let i = 0;
  while (i < buf.length) {
    const b0 = buf[i];
    if (b0 < 0x80) {
      if (b0 < 0x20 && b0 !== 0x09 && b0 !== 0x0a) return false;
      if (b0 === 0x7f) return false;
      i++;
      continue;
    }
    let n;
    if (b0 >= 0xc2 && b0 <= 0xdf) n = 1;
    else if (b0 >= 0xe0 && b0 <= 0xef) n = 2;
    else if (b0 >= 0xf0 && b0 <= 0xf4) n = 3;
    else return false;
    if (i + n >= buf.length) return false;
    for (let k = 1; k <= n; k++) if ((buf[i + k] & 0xc0) !== 0x80) return false;
    i += n + 1;
  }
  return true;
}

// Returns the rebuilt message with every matching field renamed, or null if none matched.
// Recursion never descends into a text payload: a display string that happens to parse as a message
// is left alone. The match itself stays shape-based, because a field-30 block and a decoded string
// payload are the same bytes — the block is only recognizable by its position and field number.
function renameFields(buf, depth, matches, minInnerSize, tagByte, stats) {
  if (buf.length <= minInnerSize || buf.indexOf(tagByte) === -1) return null;
  const fields = parseFields(buf);
  if (fields === null) return null;
  let changed = false;
  let parts = null;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.wire !== 2) {
      if (changed) parts.push(buf.subarray(f.start, f.end));
      continue;
    }
    const payloadLen = f.payloadEnd - f.payloadStart;
    const payload = buf.subarray(f.payloadStart, f.payloadEnd);
    let replacement = null;
    if (matches(f.no, payload)) {
      replacement = wrap(UNKNOWN_FIELD, payload);
      stats.removed++;
    } else if (depth < MAX_DEPTH && payloadLen > minInnerSize && !looksLikeText(payload)) {
      const inner = renameFields(payload, depth + 1, matches, minInnerSize, tagByte, stats);
      if (inner !== null) replacement = wrap(f.no, inner);
    }
    if (replacement !== null) {
      if (!changed) {
        changed = true;
        parts = [];
        for (let j = 0; j < i; j++) {
          parts.push(buf.subarray(fields[j].start, fields[j].end));
        }
      }
      parts.push(replacement);
    } else if (changed) {
      parts.push(buf.subarray(f.start, f.end));
    }
  }
  return changed ? concat(parts) : null;
}

// ---------------------------------------------------------------------------
// casita: drop ad sections from the home feed
// ---------------------------------------------------------------------------

function readUtf8(buf) {
  if (UTF8_DECODER) return UTF8_DECODER.decode(buf);
  let out = "";
  for (let i = 0; i < buf.length; ) {
    const b0 = buf[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if (b0 < 0xe0 && i < buf.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (buf[i++] & 0x3f));
    } else if (b0 < 0xf0 && i + 1 < buf.length) {
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((buf[i++] & 0x3f) << 6) | (buf[i++] & 0x3f)
      );
    } else if (i + 2 < buf.length) {
      const cp =
        (((b0 & 0x07) << 18) |
          ((buf[i++] & 0x3f) << 12) |
          ((buf[i++] & 0x3f) << 6) |
          (buf[i++] & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

// Reads the header name and the content field number of a section message.
function describeSection(section) {
  let r = readVarint(section, 0);
  if (r === null || r.value !== 0x0a) return null; // header must be field 1, length-delimited
  r = readVarint(section, r.pos);
  if (r === null) return null;
  const headerEnd = r.pos + r.value;
  if (headerEnd > section.length) return null;
  const name = readUtf8(section.subarray(r.pos, headerEnd));
  let contentField = -1;
  if (headerEnd < section.length) {
    const key = readVarint(section, headerEnd);
    if (key === null) return null;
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
  if (r === null || r.value !== 0x0a) return null;
  r = readVarint(body, r.pos);
  if (r === null) return null;
  const listStart = r.pos;
  const listEnd = listStart + r.value;
  if (listEnd > body.length) return null;

  const kept = [];
  let newListLen = 0;
  let pos = listStart;
  while (pos < listEnd) {
    const itemStart = pos;
    const key = readVarint(body, pos);
    if (key === null || key.value % 8 !== 2) return null;
    const len = readVarint(body, key.pos);
    if (len === null) return null;
    const dataStart = len.pos;
    const itemEnd = dataStart + len.value;
    if (itemEnd > listEnd) return null;
    const info = key.value === 0x0a ? describeSection(body.subarray(dataStart, itemEnd)) : null;
    if (isAd(info)) {
      stats.removed++;
      const label = info.name.slice(info.name.indexOf("|") + 1);
      console.log(`Spotify home: removed section ${label}`);
    } else {
      const item = body.subarray(itemStart, itemEnd);
      kept.push(item);
      newListLen += item.length;
    }
    pos = itemEnd;
  }
  if (stats.removed === 0) return null;

  const prefixLen = 1 + varintLen(newListLen);
  const tail = body.subarray(listEnd);
  const out = new Uint8Array(prefixLen + newListLen + tail.length);
  out[0] = 0x0a;
  let off = putVarint(out, 1, newListLen);
  for (let i = 0; i < kept.length; i++) {
    out.set(kept[i], off);
    off += kept[i].length;
  }
  out.set(tail, off);
  return out;
}

// ---------------------------------------------------------------------------
// runtime helpers & dispatch
// ---------------------------------------------------------------------------

function extractBytes(res) {
  if (!res) return null;
  const raw = typeof $task !== "undefined" && res.bodyBytes !== undefined ? res.bodyBytes : res.body;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function finishBody(out) {
  if (typeof $task !== "undefined") {
    $done({ bodyBytes: out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) });
  } else {
    $done({ body: out });
  }
}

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
    // Field 30 wire 2 starts with varint byte 0xf2 ((30 * 8 + 2) & 0x7f | 0x80) and needs >= 2 bytes.
    run: (bytes, stats) => renameFields(bytes, 0, (no) => no === SCROLL_AD_FIELD, 1, 0xf2, stats),
  },
  {
    name: "search",
    pattern: /\/browsita\/v\d+\/browse/,
    label: "sponsored block",
    // Field 6 wire 2 starts with tag byte 0x32 (6 * 8 + 2) and requires payload > MIN_AD_SIZE.
    run: (bytes, stats) =>
      renameFields(
        bytes,
        0,
        (no, payload) => no === SEARCH_AD_FIELD && payload.length > MIN_AD_SIZE,
        MIN_AD_SIZE,
        0x32,
        stats
      ),
  },
];

try {
  const status =
    $response && ($response.status !== undefined ? $response.status : $response.statusCode);
  if (status !== undefined && status !== 200) {
    $done({});
  } else {
    const url = String(($request && $request.url) || "");
    const strategy = STRATEGIES.find((s) => s.pattern.test(url));
    const bytes = strategy ? extractBytes($response) : null;
    if (!strategy || !bytes || bytes.length === 0) {
      $done({});
    } else {
      const stats = { removed: 0 };
      const out = strategy.run(bytes, stats);
      if (out) {
        console.log(`Spotify ${strategy.name}: ${stats.removed} ${strategy.label}(s) removed`);
        finishBody(out);
      } else {
        $done({});
      }
    }
  }
} catch (e) {
  console.log(`Spotify ads: response left unchanged (${e})`);
  $done({});
}
