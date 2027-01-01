// youtube-feed-adblock.js — original script for Shadowrocket http-response.
// Removes in-feed / interface ad items from youtubei responses.
// JSON: recursive removal of ad keys and ad renderer items.
// Protobuf (binary): schema-less wire-format pruning — a repeated
// length-delimited field (list item) whose subtree contains a strong
// ad marker string is dropped. Fail-open: any error returns the
// original body unchanged, so playback/feed can never break.
(function () {
  "use strict";

  var AD_KEYS = {
    adPlacements: 1, adSlots: 1, adPlacementRenderer: 1,
    playerAds: 1, adBreakHeartbeatParams: 1
  };
  var AD_ITEM_KEYS = [
    "adSlotRenderer", "promotedVideoRenderer", "promotedSparklesWebRenderer",
    "promotedSparklesTextSearchRenderer", "compactPromotedVideoRenderer",
    "searchPyvRenderer", "promotedVideoInlineMutedRenderer",
    "inFeedAdLayoutRenderer", "adPlacementRenderer", "bannerPromoRenderer"
  ];

  function isAdItem(obj) {
    if (!obj || typeof obj !== "object") return false;
    for (var i = 0; i < AD_ITEM_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(obj, AD_ITEM_KEYS[i])) return true;
    }
    // wrapper (e.g. richItemRenderer) whose content is an ad item
    for (var k in obj) {
      var v = obj[k];
      if (v && typeof v === "object" && v.content && isAdItem(v.content)) return true;
    }
    return false;
  }

  function cleanJson(node) {
    if (Array.isArray(node)) {
      var out = [];
      for (var i = 0; i < node.length; i++) {
        if (isAdItem(node[i])) continue;
        out.push(cleanJson(node[i]));
      }
      return out;
    }
    if (node && typeof node === "object") {
      var res = {};
      for (var k in node) {
        if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
        if (AD_KEYS[k]) continue;
        if (isAdItem(node[k])) continue;
        res[k] = cleanJson(node[k]);
      }
      return res;
    }
    return node;
  }

  // ---- schema-less protobuf pruning ----
  var MARKERS = [
    "pagead", "doubleclick", "adPlacement", "promotedVideo",
    "instreamAd", "adBreak", "ytInitialPlayerResponse"
  ];
  // strong markers only (last one excluded at runtime, kept out below)
  MARKERS = MARKERS.slice(0, 6);

  function readVarint(buf, pos) {
    var result = 0, shift = 0, start = pos;
    while (pos < buf.length) {
      var b = buf[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if (!(b & 0x80)) return { value: result, next: pos };
      shift += 7;
      if (shift > 63) throw new Error("varint too long");
    }
    throw new Error("truncated varint at " + start);
  }

  // Parse one message level into fields; throws on malformed input.
  function parseFields(buf) {
    var fields = [], pos = 0;
    while (pos < buf.length) {
      var start = pos;
      var tag = readVarint(buf, pos); pos = tag.next;
      var fieldNo = Math.floor(tag.value / 8), wire = tag.value % 8;
      if (fieldNo === 0) throw new Error("field 0");
      if (wire === 0) { var v = readVarint(buf, pos); pos = v.next; }
      else if (wire === 1) { pos += 8; }
      else if (wire === 5) { pos += 4; }
      else if (wire === 2) {
        var len = readVarint(buf, pos); pos = len.next;
        if (pos + len.value > buf.length) throw new Error("length overflow");
        fields.push({ no: fieldNo, wire: wire, start: start, end: pos + len.value,
                      payloadStart: pos, payloadEnd: pos + len.value });
        pos += len.value;
        continue;
      } else { throw new Error("bad wire type " + wire); }
      if (pos > buf.length) throw new Error("overflow");
      fields.push({ no: fieldNo, wire: wire, start: start, end: pos });
    }
    if (pos !== buf.length) throw new Error("trailing bytes");
    return fields;
  }

  function containsMarker(buf, start, end) {
    // ASCII substring scan
    for (var m = 0; m < MARKERS.length; m++) {
      var pat = MARKERS[m], n = pat.length;
      outer:
      for (var i = start; i + n <= end; i++) {
        for (var j = 0; j < n; j++) {
          if (buf[i + j] !== pat.charCodeAt(j)) continue outer;
        }
        return true;
      }
    }
    return false;
  }

  var MAX_DEPTH = 12;
  // Returns Uint8Array (possibly same content). Throws on malformed.
  function pruneMessage(buf, depth) {
    var fields = parseFields(buf);
    // count repeated length-delimited fields (list items)
    var counts = {};
    fields.forEach(function (f) {
      if (f.wire === 2) counts[f.no] = (counts[f.no] || 0) + 1;
    });
    var chunks = [], changed = false;
    fields.forEach(function (f) {
      if (f.wire === 2 && counts[f.no] > 1 &&
          containsMarker(buf, f.payloadStart, f.payloadEnd)) {
        changed = true; // drop this list item entirely
        return;
      }
      if (f.wire === 2 && depth < MAX_DEPTH && f.payloadEnd > f.payloadStart) {
        // try recurse into submessage; if it parses cleanly as a
        // message and changed, re-encode with new length
        try {
          var sub = buf.subarray(f.payloadStart, f.payloadEnd);
          var pruned = pruneMessage(sub, depth + 1);
          if (pruned.length !== sub.length) {
            changed = true;
            chunks.push(encodeTagLength(f.no, pruned.length));
            chunks.push(pruned);
            return;
          }
        } catch (e) { /* not a submessage (string/bytes): keep as-is */ }
      }
      chunks.push(buf.subarray(f.start, f.end));
    });
    if (!changed) return buf;
    var total = 0;
    chunks.forEach(function (c) { total += c.length; });
    var out = new Uint8Array(total), off = 0;
    chunks.forEach(function (c) { out.set(c, off); off += c.length; });
    return out;
  }

  function encodeVarint(v) {
    var bytes = [];
    do {
      var b = v % 128; v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      bytes.push(b);
    } while (v > 0);
    return new Uint8Array(bytes);
  }
  function encodeTagLength(fieldNo, len) {
    var tag = encodeVarint(fieldNo * 8 + 2), l = encodeVarint(len);
    var out = new Uint8Array(tag.length + l.length);
    out.set(tag, 0); out.set(l, tag.length);
    return out;
  }

  function toBytes(body) {
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    return null;
  }

  function main() {
    var body = $response.body;
    try {
      var bytes = toBytes(body);
      if (bytes) {
        // JSON delivered as bytes?
        var first = bytes.length ? String.fromCharCode(bytes[0]) : "";
        if (first === "{" || first === "[") {
          var text = "";
          for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
          var cleaned = cleanJson(JSON.parse(decodeURIComponent(escape(text))));
          $done({ body: JSON.stringify(cleaned) });
          return;
        }
        var pruned = pruneMessage(bytes, 0);
        parseFields(pruned); // validate before handing back
        $done({ body: pruned });
        return;
      }
      if (typeof body === "string" && body) {
        var t = body.replace(/^\s+/, "");
        if (t[0] === "{" || t[0] === "[") {
          $done({ body: JSON.stringify(cleanJson(JSON.parse(body))) });
          return;
        }
      }
      $done({});
    } catch (e) {
      $done({}); // fail-open: original response untouched
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { cleanJson: cleanJson, pruneMessage: pruneMessage,
                       parseFields: parseFields };
  } else {
    main();
  }
})();
