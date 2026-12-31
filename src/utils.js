const crypto = require("crypto");

function nowIso() {
  return new Date().toISOString();
}

function log(...args) {
  console.log(nowIso(), ...args);
}

function warn(...args) {
  console.warn(nowIso(), ...args);
}

function error(...args) {
  console.error(nowIso(), ...args);
}

function normalizeBaseUrl(s) {
  return String(s || "").trim().replace(/\/+$/, "");
}

function validateHttpUrl(raw) {
  const cleaned = normalizeBaseUrl(raw);
  if (!cleaned || /[\x00-\x1F\x7F]/.test(cleaned)) return "";
  try {
    const u = new URL(cleaned);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return cleaned;
  } catch {
    return "";
  }
}

function redactUrlForLog(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "";
      return u.toString().replace(/\/$/, "");
    }
    return s;
  } catch {
    return s.replace(/\/\/[^/\s@]+@/g, "//***@");
  }
}

function constantTimeKeyMatch(provided, expected) {
  if (!expected) return true;
  const a = Buffer.from(String(provided || ""), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function xmlEscape(s) {
  return String(s ?? "")
    // \p{Cs} with the u flag matches only unpaired surrogates
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]|\p{Cs}/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function htmlEscape(s) {
  return xmlEscape(s).replace(/'/g, "&#39;");
}

function safeFromCodePoint(cp, fallback) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
    return fallback;
  }
  return String.fromCodePoint(cp);
}

function decodeEntities(s) {
  return String(s || "").replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|nbsp|apos|quot|lt|gt|amp);/gi,
    (match, dec, hex) => {
      if (dec !== undefined) return safeFromCodePoint(Number(dec), match);
      if (hex !== undefined) return safeFromCodePoint(parseInt(hex, 16), match);
      const lower = match.toLowerCase();
      if (lower === "&nbsp;") return " ";
      if (lower === "&apos;") return "'";
      if (lower === "&quot;") return "\"";
      if (lower === "&lt;") return "<";
      if (lower === "&gt;") return ">";
      if (lower === "&amp;") return "&";
      return match;
    }
  );
}

function stripTags(s, replacement = " ") {
  return decodeEntities(
    String(s || "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, replacement)
      .replace(/\s+/g, " ")
      .trim()
  );
}

function pick(re, s) {
  const m = String(s || "").match(re);
  return m ? m[1] : "";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let tooLarge = false;
    req.on("data", chunk => {
      if (tooLarge) return;
      data += chunk;
      if (data.length > 1024 * 1024) {
        tooLarge = true;
        req.destroy();
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => {
      if (!tooLarge) resolve(data);
    });
    req.on("error", err => {
      if (!tooLarge) reject(err);
    });
  });
}

function boolFromForm(v) {
  return v === "on" || v === "true" || v === "1";
}

function positiveInt(value, fallback, min = 1, max = Infinity) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (Number.isFinite(max) && i > max) return max;
  return i;
}

function send(res, status, type, body, extraHeaders = null) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    ...(extraHeaders || {})
  });
  res.end(body);
}

function formatFetchError(prefix, url, err) {
  const cause = err && err.cause ? err.cause : null;
  const parts = [];

  if (cause && cause.code) parts.push(cause.code);
  if (cause && cause.message && (!cause.code || !cause.message.includes(cause.code))) {
    parts.push(cause.message);
  }
  if (!parts.length && err && err.message) {
    parts.push(err.message);
  }

  const detail = parts.join(" - ") || "unknown network error";
  return new Error(`${prefix} at ${redactUrlForLog(url)}: ${detail}`, { cause: err });
}

function getPublicBaseUrl(req, config, port) {
  if (config && config.publicUrl) {
    return normalizeBaseUrl(config.publicUrl);
  }

  const headers = (req && req.headers) || {};
  const forwardedProto = String(headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  const forwardedHost = String(headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = forwardedHost || headers.host || `localhost:${port}`;

  return `${proto}://${host}`;
}

module.exports = {
  nowIso,
  log,
  warn,
  error,
  normalizeBaseUrl,
  validateHttpUrl,
  redactUrlForLog,
  constantTimeKeyMatch,
  xmlEscape,
  htmlEscape,
  safeFromCodePoint,
  decodeEntities,
  stripTags,
  pick,
  readBody,
  boolFromForm,
  positiveInt,
  send,
  formatFetchError,
  getPublicBaseUrl
};
