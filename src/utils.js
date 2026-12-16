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

function xmlEscape(s) {
  return String(s ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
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
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (match, dec) => safeFromCodePoint(Number(dec), match))
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => safeFromCodePoint(parseInt(hex, 16), match))
    .replace(/&apos;/gi, "'")
    .replace(/&quot;/gi, "\"")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripTags(s) {
  return decodeEntities(
    String(s || "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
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

function positiveInt(value, fallback, min = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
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
  return new Error(`${prefix} at ${url}: ${detail}`, { cause: err });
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
