const crypto = require("crypto");
const { getConfig } = require("./config");
const { log, warn, normalizeBaseUrl, decodeEntities, pick, send, formatFetchError } = require("./utils");
const { magnetCache, searchTokenCache, setLimitedCache, getCache } = require("./cache");
const {
  getEffectiveBaseUrl,
  touchLastUsed,
  withFsLock,
  cookiesToHeader,
  getUserAgent,
  fetchPageWithFailover
} = require("./flaresolverr");

function parseMagnetJson(text) {
  const body = pick(/<pre>([\s\S]*?)<\/pre>/, text) || text;
  return JSON.parse(body);
}

function base32ToHex(b32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(b32 || "").toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  let hex = "";

  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) return "";
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((value >>> bits) & 0xff).toString(16).padStart(2, "0");
    }
  }

  return hex.length === 40 ? hex : "";
}

function extractInfoHashFromMagnet(magnetUri) {
  const raw = String(magnetUri || "");
  const hexMatch = raw.match(/xt=urn:btih:([a-f0-9]{40})(?:&|$)/i);
  if (hexMatch) return hexMatch[1].toLowerCase();

  const b32Match = raw.match(/xt=urn:btih:([A-Z2-7]{32})(?:&|$)/i);
  if (b32Match) return base32ToHex(b32Match[1]);

  return "";
}

function extractSearchPageTokens(page) {
  const html = String(page || "");
  const searchPageToken = pick(/window\.searchPageToken\s*=\s*['"]([^'"]+)['"]/, html);
  const csrf = pick(/window\.csrfToken\s*=\s*['"]([^'"]+)['"]/, html)
    || pick(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i, html)
    || pick(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']csrf-token["']/i, html);
  return { searchPageToken, csrf };
}

function extractDetailTokens(page) {
  const html = String(page || "");
  const pageToken = pick(/window\.pageToken\s*=\s*['"]([^'"]+)['"]/, html);
  const csrf = pick(/window\.csrfToken\s*=\s*['"]([^'"]+)['"]/, html)
    || pick(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i, html)
    || pick(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']csrf-token["']/i, html);
  const rawInline = pick(/href=["'](magnet:\?xt=urn:btih:[^"'\s<>]+)["']/i, html);
  const inlineMagnet = rawInline ? decodeEntities(rawInline) : "";

  return { pageToken, csrf, inlineMagnet };
}

function normalizeMagnet(value) {
  if (typeof value !== "string") {
    throw new Error("invalid magnet: expected string");
  }

  let magnet = value.replace(/[\x00-\x1F\x7F]/g, "").trim();

  if (!magnet.startsWith("magnet:?")) {
    throw new Error("invalid magnet URI: missing magnet:? prefix");
  }

  magnet = magnet.replace(/[^\x21-\x7E]/gu, (ch) => (ch === " " ? "%20" : encodeURIComponent(ch)));

  return magnet;
}

function extractAjaxMagnet(json) {
  if (!json || typeof json !== "object") {
    throw new Error("magnet failed");
  }

  const rawMagnet = String(json.magnet || json.url || "").trim();
  if (json.success === false || !rawMagnet) {
    throw new Error(json.error || "magnet failed");
  }

  return normalizeMagnet(rawMagnet);
}

async function postMagnetEndpoint({ ajaxPath, baseUrl, id, ts, hmac, csrf, referer, cookies, userAgent }) {
  const config = getConfig();
  const origin = normalizeBaseUrl(baseUrl || getEffectiveBaseUrl(config));
  const ajaxUrl = origin + ajaxPath;
  const timeoutMs = Math.max(Number(config.requestTimeoutMs || 120000), 15000);

  const postData = new URLSearchParams({
    torrent_id: id,
    action: "get_magnet",
    timestamp: ts,
    hmac,
    sessid: csrf
  }).toString();

  const cookieHeader = cookiesToHeader(cookies, ajaxUrl);

  let r;
  try {
    r = await fetch(ajaxUrl, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        "referer": referer,
        "origin": origin,
        "user-agent": userAgent || "Mozilla/5.0",
        "accept": "application/json, text/javascript, */*; q=0.01",
        ...(cookieHeader ? { "cookie": cookieHeader } : {})
      },
      body: postData,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw formatFetchError("Magnet AJAX request failed", ajaxUrl, e);
  }

  if (String(r.headers.get("cf-mitigated") || "").toLowerCase() === "challenge") {
    await r.body?.cancel?.();
    throw new Error(`Magnet AJAX Cloudflare challenge: HTTP ${r.status}`);
  }

  const text = await r.text();

  let json;
  try {
    json = parseMagnetJson(text);
  } catch {
    throw new Error("magnet ajax bad JSON: HTTP " + r.status + " " + text.slice(0, 300));
  }

  if (!r.ok) {
    throw new Error("magnet ajax HTTP " + r.status + ": " + text.slice(0, 300));
  }

  return json;
}

async function postMagnetDirect(opts) {
  return await postMagnetEndpoint({
    ajaxPath: "/ajax/getTorrentMagnet.php",
    ...opts
  });
}

async function tryFastSearchMagnet(id) {
  const baseUrl = getEffectiveBaseUrl();
  const tokenEntry = getCache(searchTokenCache, baseUrl);
  if (!tokenEntry || !tokenEntry.searchPageToken || !tokenEntry.csrf) {
    return null;
  }

  const ts = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto
    .createHash("sha256")
    .update(`${id}|${ts}|${tokenEntry.searchPageToken}`)
    .digest("hex");

  try {
    const json = await postMagnetEndpoint({
      ajaxPath: "/ajax/getSearchMagnet.php",
      baseUrl: tokenEntry.baseUrl || baseUrl,
      id,
      ts,
      hmac,
      csrf: tokenEntry.csrf,
      referer: tokenEntry.referer || (baseUrl + "/browse/"),
      cookies: tokenEntry.cookies,
      userAgent: tokenEntry.userAgent
    });
    const magnet = extractAjaxMagnet(json);
    log("[magnet] fast search-token hit", id);
    return magnet;
  } catch (e) {
    warn("[magnet] fast search-token lookup failed, falling back to detail page:", e.message || e);
    searchTokenCache.delete(baseUrl);
    return null;
  }
}

async function fetchMagnetFromDetail(relPath, id) {
  touchLastUsed();

  const pageRes = await fetchPageWithFailover(relPath);
  const solution = pageRes && pageRes.solution ? pageRes.solution : {};
  const page = pageRes.html || "";
  const activeBase = pageRes.baseUrl || getEffectiveBaseUrl();
  const referer = pageRes.url || (activeBase + relPath);

  const { pageToken, csrf, inlineMagnet } = extractDetailTokens(page);

  if (!pageToken || !csrf) {
    if (inlineMagnet) {
      return normalizeMagnet(inlineMagnet);
    }
    throw new Error("token parse failed");
  }

  const ts = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto
    .createHash("sha256")
    .update(`${id}|${ts}|${pageToken}`)
    .digest("hex");

  const json = await postMagnetDirect({
    baseUrl: activeBase,
    id,
    ts,
    hmac,
    csrf,
    referer,
    cookies: solution.cookies,
    userAgent: getUserAgent(solution)
  });

  return extractAjaxMagnet(json);
}

async function fetchMagnet(relPath, id) {
  const fastMagnet = await tryFastSearchMagnet(id);
  if (fastMagnet) {
    return fastMagnet;
  }

  return await fetchMagnetFromDetail(relPath, id);
}

async function resolveMagnetCached(id, relPath) {
  const config = getConfig();
  const cached = getCache(magnetCache, id);
  if (cached) {
    log("[cache] magnet hit", id);
    try {
      return normalizeMagnet(cached);
    } catch (e) {
      warn("[cache] invalid cached magnet, purging:", e.message || e);
      magnetCache.delete(id);
    }
  }

  return await withFsLock(async () => {
    const cachedAgain = getCache(magnetCache, id);
    if (cachedAgain) {
      log("[cache] magnet hit after wait", id);
      return normalizeMagnet(cachedAgain);
    }

    log("[magnet] resolving", id);

    const raw = await fetchMagnet(relPath, id);
    const m = normalizeMagnet(raw);

    setLimitedCache(
      magnetCache,
      id,
      m,
      Number(config.maxMagnetCacheItems || 1000),
      Number(config.magnetTtlMinutes || 1440) * 60 * 1000
    );

    log("[cache] magnet stored", id);

    return m;
  });
}

function isValidDownloadPath(relPath) {
  if (!relPath || !relPath.startsWith("/") || relPath.startsWith("//") || !relPath.endsWith("/")) {
    return false;
  }
  if (/[\x00-\x1F\x7F\\?#]/.test(relPath)) return false;
  if (/%(?:2e|2f|5c|00)/i.test(relPath)) return false;
  const segments = relPath.split("/").filter(Boolean);
  if (!segments.length) return false;
  if (segments.some(seg => seg === "." || seg === ".." || seg.includes(".."))) return false;
  return true;
}

async function handleDownload(req, res, u) {
  const id = u.searchParams.get("id") || "";
  const relPath = u.searchParams.get("path") || "";

  if (!/^\d+$/.test(id) || !isValidDownloadPath(relPath)) {
    return send(res, 400, "text/plain; charset=utf-8", "bad download parameters");
  }

  try {
    const magnet = await resolveMagnetCached(id, relPath);
    res.writeHead(302, {
      Location: magnet,
      "cache-control": "private, max-age=86400"
    });
    return res.end();
  } catch (err) {
    warn("[download] failed to resolve or normalize magnet for", id, ":", err.message || err);
    return send(res, 502, "text/plain; charset=utf-8", "failed to resolve upstream magnet");
  }
}

module.exports = {
  parseMagnetJson,
  extractInfoHashFromMagnet,
  extractSearchPageTokens,
  extractDetailTokens,
  extractAjaxMagnet,
  normalizeMagnet,
  postMagnetEndpoint,
  postMagnetDirect,
  tryFastSearchMagnet,
  fetchMagnetFromDetail,
  fetchMagnet,
  resolveMagnetCached,
  handleDownload
};
