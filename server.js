const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || "8998");
const APP_VERSION = "1.0.8";
const CONFIG_DIR = process.env.CONFIG_DIR || "/config";
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

const DEFAULT_CONFIG = {
  baseUrl: "https://extranet.torrentbay.st",
  publicUrl: "",
  flaresolverrUrl: "http://flaresolverr:8191/v1",
  sessionName: "extto_persistent",
  apiKey: "",
  withAdult: true,
  warmEnabled: true,
  warmQuery: "warm",
  warmIntervalMinutes: 10,
  coldThresholdSeconds: 30,
  requestTimeoutMs: 120000,
  idleTimeoutMinutes: 360,
  searchTtlSeconds: 180,
  magnetTtlMinutes: 1440,
  maxSearchCacheItems: 100,
  maxMagnetCacheItems: 1000,
  stripSeasonFromSearch: true,
  enableImdbSearch: true
};

let config = { ...DEFAULT_CONFIG };

let sessionReady = false;
let sessionPending = 0;
let sessionBusy = false;
let fsPending = 0;
let fsBusy = false;
let lastUsed = Date.now();
let lastWarm = null;
let currentWarm = null;
let warmPromise = null;
let warmIntervalHandle = null;
let timersStarted = false;

const searchCache = new Map();
const magnetCache = new Map();
const imdbTitleCache = new Map();

let sessionQueue = Promise.resolve();
let fsQueue = Promise.resolve();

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

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function randomApiKey() {
  return crypto.randomBytes(18).toString("hex");
}

function applyEnvOverrides(cfg, env = process.env) {
  const next = { ...cfg };
  if (!env) return next;

  if (typeof env.FLARESOLVERR_URL === "string" && env.FLARESOLVERR_URL.trim()) {
    next.flaresolverrUrl = env.FLARESOLVERR_URL.trim();
  }
  if (typeof env.BASE_URL === "string" && env.BASE_URL.trim()) {
    next.baseUrl = normalizeBaseUrl(env.BASE_URL.trim());
  }
  if (typeof env.PUBLIC_URL === "string" && env.PUBLIC_URL.trim()) {
    next.publicUrl = normalizeBaseUrl(env.PUBLIC_URL.trim());
  }
  if (typeof env.SESSION_NAME === "string" && env.SESSION_NAME.trim()) {
    next.sessionName = env.SESSION_NAME.trim();
  }
  if (typeof env.API_KEY === "string" && env.API_KEY.trim()) {
    next.apiKey = env.API_KEY.trim();
  }

  return next;
}

function loadConfig() {
  ensureConfigDir();

  if (!fs.existsSync(CONFIG_FILE)) {
    const initial = applyEnvOverrides({ ...DEFAULT_CONFIG, apiKey: randomApiKey() });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }

  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw);
    let merged = { ...DEFAULT_CONFIG, ...parsed };

    if (!merged.apiKey) {
      merged.apiKey = randomApiKey();
    }

    const withEnv = applyEnvOverrides(merged);
    if (JSON.stringify(withEnv) !== JSON.stringify(parsed)) {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(withEnv, null, 2));
    }

    return withEnv;
  } catch (e) {
    error("[config] failed to read config, using defaults:", e.message || e);
    return applyEnvOverrides({ ...DEFAULT_CONFIG, apiKey: randomApiKey() });
  }
}

function saveConfig(next) {
  const prev = config;
  ensureConfigDir();
  config = { ...config, ...next };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

  const baseChanged = normalizeBaseUrl(prev.baseUrl) !== normalizeBaseUrl(config.baseUrl);
  const publicChanged = normalizeBaseUrl(prev.publicUrl) !== normalizeBaseUrl(config.publicUrl);

  if (
    baseChanged ||
    prev.flaresolverrUrl !== config.flaresolverrUrl ||
    prev.sessionName !== config.sessionName
  ) {
    sessionReady = false;
  }

  if (baseChanged || publicChanged) {
    searchCache.clear();
  }

  if (
    timersStarted &&
    (Number(prev.warmIntervalMinutes) !== Number(config.warmIntervalMinutes) ||
      Boolean(prev.warmEnabled) !== Boolean(config.warmEnabled))
  ) {
    rescheduleWarmTimer();
  }
}

function normalizeBaseUrl(s) {
  return String(s || "").replace(/\/+$/, "");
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
  return decodeEntities(String(s || "").replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function pick(re, s) {
  const m = String(s || "").match(re);
  return m ? m[1] : "";
}

function withSessionLock(fn) {
  sessionPending++;
  sessionBusy = true;

  const run = sessionQueue.then(fn, fn).finally(() => {
    sessionPending = Math.max(0, sessionPending - 1);
    sessionBusy = sessionPending > 0;
  });

  sessionQueue = run.catch(() => {});

  return run;
}

function withFsLock(fn) {
  fsPending++;
  fsBusy = true;

  const run = fsQueue.then(fn, fn).finally(() => {
    fsPending = Math.max(0, fsPending - 1);
    fsBusy = fsPending > 0;
  });

  fsQueue = run.catch(() => {});

  return run;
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

async function fsCall(payload) {
  const url = config.flaresolverrUrl;
  const timeoutMs = Math.max(Number(config.requestTimeoutMs || 120000) + 15000, 30000);

  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw formatFetchError("FlareSolverr unreachable", url, e);
  }

  const text = await r.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("FlareSolverr bad JSON response: " + text.slice(0, 300));
  }

  if (!r.ok) {
    throw new Error("FlareSolverr HTTP " + r.status + ": " + text.slice(0, 300));
  }

  if (json.status && json.status !== "ok") {
    throw new Error("FlareSolverr status " + json.status + ": " + (json.message || ""));
  }

  return json;
}

async function destroySessionUnlocked() {
  try {
    await fsCall({
      cmd: "sessions.destroy",
      session: config.sessionName
    });
  } catch (e) {
    warn("[session] destroy ignored:", e.message || e);
  }

  sessionReady = false;
}

async function createSessionUnlocked() {
  await fsCall({
    cmd: "sessions.create",
    session: config.sessionName
  });

  sessionReady = true;
  lastUsed = Date.now();

  log("[session] created", config.sessionName);
}

async function ensureSessionUnlocked() {
  if (sessionReady) return;

  await destroySessionUnlocked();
  await createSessionUnlocked();
}

async function ensureSession() {
  return await withSessionLock(async () => {
    await ensureSessionUnlocked();
  });
}

async function resetSession() {
  return await withSessionLock(async () => {
    log("[session] reset");
    await destroySessionUnlocked();
    await createSessionUnlocked();
  });
}

function cookiesToHeader(cookies) {
  if (!Array.isArray(cookies)) return "";

  return cookies
    .filter(c => c && c.name && typeof c.value !== "undefined")
    .map(c => `${c.name}=${c.value}`)
    .join("; ");
}

function getUserAgent(solution) {
  return (
    solution &&
    (
      solution.userAgent ||
      solution.user_agent ||
      solution.headers?.["user-agent"] ||
      solution.headers?.["User-Agent"]
    )
  ) || "Mozilla/5.0";
}

async function fetchHtmlViaFlaresolverr(targetUrl) {
  await ensureSession();

  lastUsed = Date.now();

  let pageRes;

  try {
    pageRes = await fsCall({
      cmd: "request.get",
      url: targetUrl,
      session: config.sessionName,
      maxTimeout: Number(config.requestTimeoutMs || 120000)
    });
    if (!pageRes || !pageRes.solution || !pageRes.solution.response) {
      throw new Error("empty html response");
    }
  } catch (e) {
    warn("[retry] request.get failed, resetting session:", e.message || e);

    await resetSession();

    pageRes = await fsCall({
      cmd: "request.get",
      url: targetUrl,
      session: config.sessionName,
      maxTimeout: Number(config.requestTimeoutMs || 120000)
    });
  }

  const html = pageRes && pageRes.solution ? pageRes.solution.response : "";

  if (!html) {
    throw new Error("empty html response");
  }

  return {
    html,
    solution: pageRes.solution || {}
  };
}

function setLimitedCache(map, key, value, maxItems, ttlMs) {
  const now = Date.now();

  if (!map.has(key) && map.size >= maxItems) {
    for (const [k, v] of map.entries()) {
      if (now > v.expiresAt) {
        map.delete(k);
      }
    }
  }

  if (!map.has(key) && map.size >= maxItems) {
    let oldestKey = null;
    let oldestTime = Infinity;

    for (const [k, v] of map.entries()) {
      const t = v.lastHitAt || v.createdAt || 0;
      if (t < oldestTime) {
        oldestTime = t;
        oldestKey = k;
      }
    }

    if (oldestKey) {
      map.delete(oldestKey);
    }
  }

  map.set(key, {
    value,
    createdAt: now,
    lastHitAt: now,
    expiresAt: now + ttlMs,
    hits: 0
  });
}

function getCache(map, key) {
  const item = map.get(key);
  if (!item) return null;

  if (Date.now() > item.expiresAt) {
    map.delete(key);
    return null;
  }

  item.hits++;
  item.lastHitAt = Date.now();

  return item.value;
}

function clearExpiredCache() {
  const now = Date.now();
  let removedSearches = 0;
  let removedMagnets = 0;
  let removedImdbTitles = 0;

  for (const [key, value] of searchCache.entries()) {
    if (now > value.expiresAt) {
      searchCache.delete(key);
      removedSearches++;
    }
  }

  for (const [key, value] of magnetCache.entries()) {
    if (now > value.expiresAt) {
      magnetCache.delete(key);
      removedMagnets++;
    }
  }

  for (const [key, value] of imdbTitleCache.entries()) {
    if (now > value.expiresAt) {
      imdbTitleCache.delete(key);
      removedImdbTitles++;
    }
  }

  return { removedSearches, removedMagnets, removedImdbTitles };
}

function padNumberText(value, width) {
  const n = String(value || "").replace(/\D+/g, "");
  if (!n) return "";
  return n.padStart(width, "0");
}

function buildTvToken(params) {
  const rawSeason = String(params.get("season") || "").trim();
  const rawEp = String(params.get("ep") || params.get("episode") || "").trim();

  if (/^(?:19|20)\d{2}$/.test(rawSeason)) {
    const dailyMatch = rawEp.match(/^(\d{1,2})[/. -](\d{1,2})$/);
    if (dailyMatch) {
      const mm = String(dailyMatch[1]).padStart(2, "0");
      const dd = String(dailyMatch[2]).padStart(2, "0");
      return `${rawSeason}.${mm}.${dd}`;
    }
    if (!rawEp) {
      return rawSeason;
    }
  }

  const season = padNumberText(rawSeason, 2);
  const ep = padNumberText(rawEp, 2);

  if (season && ep) {
    return `S${season}E${ep}`;
  }

  if (season) {
    return `S${season}`;
  }

  return "";
}

function normalizeSearchQueryText(q) {
  return String(q || "")
    // Sonarr/Prowlarr can send "Title : S02". EXT searches work better without the colon.
    .replace(/\s*:\s*/g, " ")
    // "Season 2 Episode 4" / "Season 2 Ep 4" / "Season 2 E4" -> "S02E04"
    .replace(/\bSeason\s*(\d{1,2})\s*(?:Episode|Ep|E)\s*(\d{1,3})\b/gi, (_, s, e) => {
      return `S${String(s).padStart(2, "0")}E${String(e).padStart(2, "0")}`;
    })
    // "Season 2" -> "S02"
    .replace(/\bSeason\s*(\d{1,2})\b/gi, (_, s) => {
      return `S${String(s).padStart(2, "0")}`;
    })
    // "S 2 E 4" / "S2E4" / "S02E4" -> "S02E04"
    .replace(/\bS\s*(\d{1,2})\s*E\s*(\d{1,3})\b/gi, (_, s, e) => {
      return `S${String(s).padStart(2, "0")}E${String(e).padStart(2, "0")}`;
    })
    // "S 2" / "S2" -> "S02"
    .replace(/\bS\s*(\d{1,2})\b/gi, (_, s) => {
      return `S${String(s).padStart(2, "0")}`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function queryHasTvToken(q) {
  return /\b(?:S\d{2}(?:E\d{2,3})?|(?:19|20)\d{2}\.\d{2}\.\d{2})\b/i.test(String(q || ""));
}

function queryHasEpisodeToken(q) {
  return /\b(?:S\d{2}E\d{2,3}|(?:19|20)\d{2}\.\d{2}\.\d{2})\b/i.test(String(q || ""));
}

function normalizeImdbId(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  const m = raw.match(/^(?:tt)?(\d{1,10})$/i);
  if (!m) return "";

  const digits = m[1];
  if (!/[1-9]/.test(digits)) return "";

  return `tt${digits.padStart(7, "0")}`;
}

const SORT_FIELD_ALIASES = {
  age: "age",
  created: "age",
  date: "age",
  time: "age",
  seed: "seed",
  seeds: "seed",
  seeders: "seed",
  leech: "leech",
  leechs: "leech",
  leechers: "leech",
  peers: "leech",
  size: "size",
  files: "files",
  comments: "comments"
};

function extractBrowseFilters(params) {
  if (!params || typeof params.get !== "function") {
    return {
      userNick: "",
      sort: "",
      order: "",
      age: "",
      extCat: "",
      subCat: "",
      page: "",
      withAdult: "",
      hasFilters: false
    };
  }

  const rawUserNick = String(params.get("user_nick") ?? params.get("uploader") ?? "")
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim()
    .slice(0, 64);
  const userNick = /^[\w.-]+$/.test(rawUserNick) ? rawUserNick : "";

  const rawSort = String(params.get("sort") || "").trim().toLowerCase();
  const sort = SORT_FIELD_ALIASES[rawSort] || "";

  const rawOrder = String(params.get("order") || "").trim().toLowerCase();
  const order = rawOrder === "asc" || rawOrder === "desc" ? rawOrder : "";

  const rawAge = String(params.get("age") ?? "").trim();
  const age = /^[0-4]$/.test(rawAge) ? rawAge : "";

  const rawExtCat = String(params.get("ext_cat") ?? params.get("site_cat") ?? "").trim();
  const rawCat = String(params.get("cat") ?? "").trim();
  let extCat = "";
  if (/^(?:[1-8]|10)$/.test(rawExtCat)) {
    extCat = rawExtCat;
  } else if (/^(?:[1-8]|10)$/.test(rawCat)) {
    extCat = rawCat;
  }

  const rawSubCat = String(params.get("sub_cat") ?? "").trim();
  const subCat = /^\d{1,3}$/.test(rawSubCat) && Number(rawSubCat) > 0 ? String(Number(rawSubCat)) : "";

  const rawPage = String(params.get("page") ?? "").trim();
  const page = /^\d{1,3}$/.test(rawPage) && Number(rawPage) >= 1 && Number(rawPage) <= 100 ? String(Number(rawPage)) : "";

  const rawWithAdult = String(params.get("with_adult") ?? "").trim().toLowerCase();
  let withAdult = "";
  if (rawWithAdult === "1" || rawWithAdult === "true") {
    withAdult = "1";
  } else if (rawWithAdult === "0" || rawWithAdult === "false") {
    withAdult = "0";
  }

  const hasFilters = Boolean(userNick || sort || order || age || extCat || subCat || page);

  return {
    userNick,
    sort,
    order,
    age,
    extCat,
    subCat,
    page,
    withAdult,
    hasFilters
  };
}

function inferExtCatFromTorznabCat(catParam = "", searchType = "") {
  const rawCats = String(catParam || "")
    .split(",")
    .map(c => Number(c.trim()))
    .filter(n => Number.isFinite(n) && n > 0);

  const allowMovies = rawCats.some(c => c >= 2000 && c < 3000);
  const allowAnime = rawCats.some(c => c === 5070);
  const allowTv = rawCats.some(c => c >= 5000 && c < 6000 && c !== 5070);
  const t = String(searchType || "").toLowerCase();

  if (allowMovies && !allowTv && !allowAnime) return "1";
  if (allowTv && !allowMovies && !allowAnime) return "2";
  if (allowAnime && !allowMovies && !allowTv) return "7";

  if (!rawCats.length) {
    if (t === "movie") return "1";
    if (t === "tvsearch") return "2";
  }

  return "";
}

function extractSearchInputs(params) {
  const imdbEnabled = config.enableImdbSearch !== false;
  const anyImdbParam = String(params.get("imdbid") ?? params.get("imdb_id") ?? "").trim();
  const rawImdbParam = imdbEnabled ? anyImdbParam : "";
  let rawQ = String(params.get("q") || params.get("search") || "").trim();
  let extractedImdb = "";

  if (rawQ) {
    const braceMatch = rawQ.match(/\{ImdbId:\s*([^}]*)\}/i);
    if (braceMatch) {
      if (imdbEnabled) {
        extractedImdb = normalizeImdbId(braceMatch[1]);
      }
      rawQ = rawQ.replace(braceMatch[0], " ").replace(/\s+/g, " ").trim();
    } else if (imdbEnabled) {
      const ttMatch = rawQ.match(/\b(tt\d{5,10})\b/i);
      if (ttMatch) {
        extractedImdb = normalizeImdbId(ttMatch[1]);
        rawQ = rawQ.replace(ttMatch[0], " ").replace(/\s+/g, " ").trim();
      }
    }
  }

  const imdbId = imdbEnabled
    ? (rawImdbParam ? normalizeImdbId(rawImdbParam) : extractedImdb)
    : "";

  const filters = extractBrowseFilters(params);

  const hasOtherExternalId = ["tmdbid", "tvdbid", "tvmazeid", "rid", "traktid", "doubanid"].some(
    k => String(params.get(k) || "").trim().length > 0
  );
  const hasDisabledImdbOnly = !imdbEnabled && Boolean(anyImdbParam);
  const unsupportedIdOnly = !rawQ && !imdbId && !filters.hasFilters && (hasOtherExternalId || hasDisabledImdbOnly);

  const tvToken = unsupportedIdOnly ? "" : buildTvToken(params);
  const isRssSync = !rawQ && !imdbId && !tvToken && !unsupportedIdOnly && !filters.hasFilters;

  if (isRssSync) {
    const inferredExtCat = inferExtCatFromTorznabCat(params.get("cat") || "", params.get("t") || "");
    filters.extCat = inferredExtCat;
    filters.age = inferredExtCat ? "" : "0";
    filters.sort = "age";
    filters.order = "desc";
    filters.hasFilters = true;
    filters.isRssSync = true;
  }

  let q = rawQ;

  const normalizeTv = config.stripSeasonFromSearch !== false;
  q = normalizeTv ? normalizeSearchQueryText(q) : String(q).replace(/\s+/g, " ").trim();

  // Prowlarr tvsearch may pass season/ep separately instead of embedding them in q.
  // Keep the season/episode token and normalize it into: "Title S02" or "Title S02E04".
  if (tvToken) {
    if (!queryHasTvToken(q)) {
      const combined = `${q} ${tvToken}`.replace(/\s+/g, " ").trim();
      q = normalizeTv ? normalizeSearchQueryText(combined) : combined;
    } else if (/^S\d{2}E\d{2,3}$/i.test(tvToken) && !queryHasEpisodeToken(q)) {
      const seasonPrefix = tvToken.slice(0, 3);
      const seasonOnlyRe = new RegExp(`\\b${seasonPrefix}\\b`, "i");
      if (seasonOnlyRe.test(q)) {
        q = q.replace(seasonOnlyRe, tvToken);
      } else {
        const combined = `${q} ${tvToken}`.replace(/\s+/g, " ").trim();
        q = normalizeTv ? normalizeSearchQueryText(combined) : combined;
      }
    }
  }

  if (normalizeTv) {
    q = normalizeSearchQueryText(q);
  }

  const titleOnlyQ = normalizeSearchQueryText(rawQ)
    .replace(/\b(?:S\d{2}(?:E\d{2,3})?|(?:19|20)\d{2}\.\d{2}\.\d{2})\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  return {
    q,
    rawQ,
    titleOnlyQ,
    imdbId,
    rawImdbParam,
    unsupportedIdOnly,
    isRssSync,
    filters
  };
}

function buildSearchQuery(params) {
  const { q, imdbId, filters } = extractSearchInputs(params);

  log("[query]", "built", JSON.stringify({
    t: params.get("t") || "",
    q,
    imdbId,
    season: params.get("season") || "",
    ep: params.get("ep") || params.get("episode") || "",
    ...(filters.hasFilters ? { filters } : {})
  }));

  return q;
}

function buildBrowsePath(q, imdbId = "", filters = null) {
  const withAdult = filters && filters.withAdult
    ? filters.withAdult
    : (config.withAdult ? "1" : "0");
  const normalizedImdb = normalizeImdbId(imdbId);
  const queryText = String(q || "").trim();
  const parts = [];

  if (queryText) {
    parts.push(`q=${encodeURIComponent(queryText).replace(/%20/g, "+")}`);
  }

  if (normalizedImdb) {
    parts.push(`imdb_id=${encodeURIComponent(normalizedImdb)}`);
  }

  if (filters) {
    if (filters.userNick) {
      parts.push(`user_nick=${encodeURIComponent(filters.userNick)}`);
    }
    if (filters.extCat) {
      parts.push(`cat=${encodeURIComponent(filters.extCat)}`);
    }
    if (filters.subCat) {
      parts.push(`sub_cat=${encodeURIComponent(filters.subCat)}`);
    }
    if (filters.age) {
      parts.push(`age=${encodeURIComponent(filters.age)}`);
    }
    if (filters.sort) {
      parts.push(`sort=${encodeURIComponent(filters.sort)}`);
    }
    if (filters.order) {
      parts.push(`order=${encodeURIComponent(filters.order)}`);
    }
    if (filters.page) {
      parts.push(`page=${encodeURIComponent(filters.page)}`);
    }
  }

  if (!parts.length) {
    const fallback = config.warmQuery || "warm";
    parts.push(`q=${encodeURIComponent(fallback).replace(/%20/g, "+")}`);
  }

  parts.push(`with_adult=${withAdult}`);

  return `/browse/?${parts.join("&")}`;
}

async function fetchBrowse(q, imdbId = "", filters = null) {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const searchPath = buildBrowsePath(q, imdbId, filters);
  const targetUrl = baseUrl + searchPath;
  const cacheKey = targetUrl;
  const cached = getCache(searchCache, cacheKey);

  if (cached) {
    log("[cache] search hit", cacheKey);
    return cached;
  }

  return await withFsLock(async () => {
    const cachedAgain = getCache(searchCache, cacheKey);
    if (cachedAgain) {
      log("[cache] search hit after wait", cacheKey);
      return cachedAgain;
    }

    log("[flaresolverr] browse fetch", targetUrl);

    const r = await fetchHtmlViaFlaresolverr(targetUrl);
    const html = r.html;

    setLimitedCache(
      searchCache,
      cacheKey,
      html,
      Number(config.maxSearchCacheItems || 100),
      Number(config.searchTtlSeconds || 180) * 1000
    );

    log("[cache] search stored", cacheKey);

    return html;
  });
}

function getRows(html) {
  const m = String(html || "").match(/<table[^>]*class=["'][^"']*search-table[^"']*["'][^>]*>[\s\S]*?<\/table>/i);
  const table = m ? m[0] : html;

  const rows = [];
  const re = /<tr\b[^>]*>[\s\S]*?<\/tr>/gi;
  let row;

  while ((row = re.exec(table))) {
    rows.push(row[0]);
  }

  return rows;
}

function getTds(row) {
  const out = [];
  const re = /<td\b[^>]*>[\s\S]*?<\/td>/gi;
  let m;

  while ((m = re.exec(row))) {
    out.push(m[0]);
  }

  return out;
}

function normalizeTitle(s) {
  const placeholders = [];
  const protect = (match) => {
    const token = `__DOT_TOKEN_${placeholders.length}__`;
    placeholders.push(match);
    return token;
  };

  let out = stripTags(s)
    .replace(/_/g, " ")
    // Preserve YYYY.MM.DD daily episode dates
    .replace(/\b(?:19|20)\d{2}\.\d{2}\.\d{2}\b/g, protect)
    // Preserve H.264 / H.265 video codec tokens
    .replace(/\bH\.26[45]\b/gi, protect)
    // Preserve audio channel tokens such as 5.1, 7.1, 2.0 (including DDP5.1, AAC2.0, DD+5.1)
    .replace(/(?:[A-Za-z+]|\b)[1257]\.[01]\b/g, protect)
    .replace(/\./g, " ");

  out = out.replace(/__DOT_TOKEN_(\d+)__/g, (_, idx) => placeholders[Number(idx)]);

  return out.replace(/\s+/g, " ").trim();
}

function parseSizeToBytes(s) {
  const raw = String(s || "").trim();
  const m = raw.match(/([\d.,]+)\s*(B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)/i);
  if (!m) return 0;

  let numStr = m[1];
  if (numStr.includes(",") && numStr.includes(".")) {
    numStr = numStr.replace(/,/g, "");
  } else if (numStr.includes(",")) {
    numStr = numStr.replace(/,/g, ".");
  }

  const n = Number(numStr);
  if (!Number.isFinite(n) || n < 0) return 0;

  const unit = m[2].toUpperCase();

  const mult =
    unit === "B" ? 1 :
    unit === "KB" || unit === "KIB" ? 1024 :
    unit === "MB" || unit === "MIB" ? 1024 ** 2 :
    unit === "GB" || unit === "GIB" ? 1024 ** 3 :
    unit === "TB" || unit === "TIB" ? 1024 ** 4 :
    1;

  return Math.max(0, Math.floor(n * mult));
}

function parseRelativeAge(lower, nowMs) {
  if (!lower) return null;

  if (lower === "just now" || lower === "now") {
    return { ms: nowMs, isSubDay: true };
  }

  if (lower === "today") {
    return { ms: nowMs, isSubDay: false };
  }

  if (lower === "yesterday") {
    return { ms: nowMs - 86400 * 1000, isSubDay: false };
  }

  const cleaned = lower
    .replace(/\b(?:a|an)\s+(?=(?:years?|yrs?|months?|mos?|weeks?|wks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\b)/gi, "1 ")
    .replace(/\bago\b/gi, "")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const unitRe = /(\d+)\s*(years?|yrs?|y|months?|mos?|mo|weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
  const matches = [...cleaned.matchAll(unitRe)];
  if (!matches.length) return null;

  const remainder = cleaned.replace(unitRe, "").replace(/\b(?:and|&)\b/gi, "").trim();
  if (remainder) return null;

  const d = new Date(nowMs);
  let hasSubDay = false;
  let hasDayOrLonger = false;

  for (const m of matches) {
    const amount = Number(m[1]);
    const unit = m[2].toLowerCase();

    if (unit === "s" || unit.startsWith("sec")) {
      d.setTime(d.getTime() - amount * 1000);
      hasSubDay = true;
    } else if (unit === "m" || unit.startsWith("min")) {
      d.setTime(d.getTime() - amount * 60 * 1000);
      hasSubDay = true;
    } else if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) {
      d.setTime(d.getTime() - amount * 3600 * 1000);
      hasSubDay = true;
    } else if (unit === "d" || unit.startsWith("day")) {
      d.setTime(d.getTime() - amount * 86400 * 1000);
      hasDayOrLonger = true;
    } else if (unit === "w" || unit.startsWith("wk") || unit.startsWith("week")) {
      d.setTime(d.getTime() - amount * 7 * 86400 * 1000);
      hasDayOrLonger = true;
    } else if (unit.startsWith("mo")) {
      d.setUTCMonth(d.getUTCMonth() - amount);
      hasDayOrLonger = true;
    } else if (unit === "y" || unit.startsWith("yr") || unit.startsWith("year")) {
      d.setUTCFullYear(d.getUTCFullYear() - amount);
      hasDayOrLonger = true;
    }
  }

  return { ms: d.getTime(), isSubDay: hasSubDay && !hasDayOrLonger };
}

function parseAbsoluteCalendarDate(raw, nowMs) {
  const text = stripTags(raw).trim();
  if (!text || !/\b(?:19|20)\d{2}\b/.test(text)) return null;

  let ms = NaN;
  const dmyMatch = text.match(/^(\d{1,2})[./-](\d{1,2})[./-]((?:19|20)\d{2})$/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      ms = Date.UTC(year, month - 1, day, 0, 0, 0);
    }
  } else {
    const hasTz = /GMT|UTC|Z$|[+-]\d{2}:?\d{2}/i.test(text);
    const candidate = hasTz ? text : `${text} UTC`;
    const d = new Date(candidate);
    ms = d.getTime();
  }

  if (isNaN(ms)) return null;

  // Clamp minor server-timezone ahead-of-UTC dates so pubDate is never in the future
  if (ms > nowMs) {
    if (ms - nowMs <= 36 * 3600 * 1000) {
      return nowMs;
    }
    return null;
  }

  return ms;
}

function parseDateToRfc822(s, nowMs = Date.now(), explicitTitle = "") {
  const rawHtml = String(s || "");
  let titleAttr = String(explicitTitle || "").trim();

  if (!titleAttr && /title\s*=/i.test(rawHtml)) {
    const titleMatch = rawHtml.match(/<span\b[^>]*\btitle\s*=\s*(["'])(.*?)\1/i)
      || rawHtml.match(/\btitle\s*=\s*(["'])(.*?)\1/i);
    if (titleMatch) {
      titleAttr = decodeEntities(titleMatch[2]).trim();
    }
  }

  const withoutLabelSpan = rawHtml.replace(/<span[^>]*class=["'][^"']*add-block[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, " ");
  const text = stripTags(withoutLabelSpan)
    .replace(/^(?:age|added|date)\s*:?\s*/i, "")
    .trim();
  const lower = text.toLowerCase();

  const rel = parseRelativeAge(lower, nowMs);

  // For sub-day relative ages (seconds/minutes/hours/just now), relative text is more precise than a day-only title attribute
  if (rel && rel.isSubDay) {
    return new Date(rel.ms).toUTCString();
  }

  // For day/week/month/year ages, prefer EXT's exact calendar date from title="dd MMMM yyyy" when available
  if (titleAttr) {
    const absFromTitle = parseAbsoluteCalendarDate(titleAttr, nowMs);
    if (absFromTitle !== null) {
      return new Date(absFromTitle).toUTCString();
    }
  }

  if (rel) {
    return new Date(rel.ms).toUTCString();
  }

  const absFromText = parseAbsoluteCalendarDate(text, nowMs);
  if (absFromText !== null) {
    return new Date(absFromText).toUTCString();
  }

  return new Date(nowMs).toUTCString();
}

function categoryFromRow(row) {
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/movies\//i.test(row)) return 2000;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/anime\//i.test(row)) return 5070;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/tv\//i.test(row)) return 5000;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/music\//i.test(row)) return 3000;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/games\//i.test(row)) return 4050;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/applications\//i.test(row)) return 4000;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/xxx\//i.test(row)) return 6000;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/books\//i.test(row)) return 7020;
  if (/href=["'](?:https?:\/\/[^"'\s/]+)?\/other\//i.test(row)) return 8000;
  return 7000;
}

function extractRowImdbId(row) {
  const m = String(row || "").match(/href=["'][^"']*[?&]imdb_id=(tt\d{5,10})(?:[&#"']|$)/i);
  return m ? normalizeImdbId(m[1]) : "";
}

function attr(tag, name) {
  const re = new RegExp(name + "\\s*=\\s*([\"'])(.*?)\\1", "i");
  const m = String(tag || "").match(re);
  return m ? decodeEntities(m[2]) : "";
}

function toRelativeTorrentPath(href) {
  let rel = String(href || "").trim();
  if (!rel) return "";

  if (/^https?:\/\//i.test(rel)) {
    try {
      rel = new URL(rel).pathname;
    } catch {
      return "";
    }
  } else if (config.baseUrl && rel.startsWith(config.baseUrl)) {
    rel = rel.slice(normalizeBaseUrl(config.baseUrl).length);
  }

  return rel;
}

function findTorrentAnchor(row) {
  const re = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
  let m;

  while ((m = re.exec(row))) {
    const a = m[0];
    const cls = attr(a, "class");
    const href = attr(a, "href");

    if (cls && cls.split(/\s+/).includes("torrent-title-link") && href) {
      const text = a.replace(/<a\b[^>]*>/i, "").replace(/<\/a>/i, "");
      return { href, text };
    }
  }

  // fallback: class yakalanamazsa torrent detay URL'sine benzeyen ilk link
  re.lastIndex = 0;
  while ((m = re.exec(row))) {
    const a = m[0];
    const href = attr(a, "href");
    const rel = toRelativeTorrentPath(href);

    if (rel && /^\/.+-\d+\/?$/.test(rel)) {
      const text = a.replace(/<a\b[^>]*>/i, "").replace(/<\/a>/i, "");
      return { href: rel, text };
    }
  }

  return null;
}

function filterItemsByCategory(items, catParam = "") {
  const rawCats = String(catParam || "")
    .split(",")
    .map(c => Number(c.trim()))
    .filter(n => Number.isFinite(n) && n > 0);

  if (!rawCats.length) {
    return items;
  }

  const allowMovies = rawCats.some(c => c >= 2000 && c < 3000);
  const allowAnime = rawCats.some(c => c === 5070);
  const allowTv = rawCats.some(c => c >= 5000 && c < 6000 && c !== 5070);

  if (!allowMovies && !allowAnime && !allowTv) {
    return items;
  }

  return items.filter(item => {
    if (item.category === 2000) return allowMovies;
    if (item.category === 5070) return allowAnime;
    if (item.category === 5000) return allowTv;
    // Truly unclassified rows (7000) pass through for resolveItemCategories();
    // explicit non-video categories (Games/Apps/Music/Books/XXX/Other) are filtered out.
    return item.category === 7000;
  });
}

function resolveItemCategories(items, catParam = "", searchType = "") {
  const rawCats = String(catParam || "")
    .split(",")
    .map(c => Number(c.trim()))
    .filter(n => Number.isFinite(n) && n > 0);

  const allowMovies = rawCats.some(c => c >= 2000 && c < 3000);
  const allowAnime = rawCats.some(c => c === 5070);
  const allowTv = rawCats.some(c => c >= 5000 && c < 6000 && c !== 5070);
  const t = String(searchType || "").toLowerCase();

  return items.map(item => {
    if (!item || item.category !== 7000) {
      return item;
    }

    const looksLikeTv = /\b(?:S\d{1,2}(?:E\d{1,3})?|Season\s+\d{1,2}|\d{1,2}x\d{2,3}|(?:19|20)\d{2}\.\d{2}\.\d{2})\b/i.test(item.title || "");
    let resolvedCat = 2000;

    if (allowMovies && !allowTv && !allowAnime) {
      resolvedCat = 2000;
    } else if (allowAnime && !allowMovies && !allowTv) {
      resolvedCat = 5070;
    } else if (allowTv && !allowMovies && !allowAnime) {
      resolvedCat = 5000;
    } else if (t === "movie" && !allowTv && !allowAnime) {
      resolvedCat = 2000;
    } else if (t === "tvsearch" && !allowMovies) {
      resolvedCat = allowAnime && !allowTv ? 5070 : 5000;
    } else if (looksLikeTv) {
      resolvedCat = allowTv || !rawCats.length ? 5000 : (allowAnime ? 5070 : 2000);
    } else if (allowMovies || !rawCats.length) {
      resolvedCat = 2000;
    } else if (allowTv) {
      resolvedCat = 5000;
    } else if (allowAnime) {
      resolvedCat = 5070;
    }

    return { ...item, category: resolvedCat };
  });
}

function mergeSearchItems(...lists) {
  const byId = new Map();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      const existing = byId.get(item.id);
      if (!existing) {
        byId.set(item.id, { ...item });
      } else if (!existing.imdbId && item.imdbId) {
        existing.imdbId = item.imdbId;
      }
    }
  }

  return Array.from(byId.values());
}

async function resolveImdbTitle(imdbId) {
  const norm = normalizeImdbId(imdbId);
  if (!norm) return null;

  const cached = getCache(imdbTitleCache, norm);
  if (cached) return cached;

  try {
    const url = `https://v3.sg.media-imdb.com/suggestion/x/${norm}.json`;
    const r = await fetch(url, {
      headers: {
        "accept": "application/json",
        "user-agent": "Mozilla/5.0"
      },
      signal: AbortSignal.timeout(5000)
    });

    if (!r.ok) return null;

    const json = await r.json();
    const list = Array.isArray(json && json.d) ? json.d : [];
    const hit = list.find(x => String(x && x.id || "").toLowerCase() === norm.toLowerCase()) || list[0];

    if (!hit || !hit.l) return null;

    const info = {
      title: String(hit.l).replace(/\s+/g, " ").trim(),
      year: Number(hit.y) || 0
    };

    setLimitedCache(imdbTitleCache, norm, info, 500, 24 * 60 * 60 * 1000);
    log("[imdb] resolved", norm, JSON.stringify(info));
    return info;
  } catch (e) {
    warn("[imdb] title lookup failed for", norm, ":", e.message || e);
    return null;
  }
}

function paginateItems(items, params) {
  if (!params) return items;

  const rawOffset = Number(params.get("offset") || 0);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  const rawLimit = params.has("limit") ? Number(params.get("limit")) : 100;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.min(100, Math.floor(rawLimit)) : 100;

  return items.slice(offset, offset + limit);
}

function extractRowCell(row, tds, label, fallbackIndex) {
  const re = new RegExp(
    `<span[^>]*class=["'][^"']*add-block[^"']*["'][^>]*>\\s*${label}\\s*<\\/span>\\s*<span([^>]*)>([\\s\\S]*?)<\\/span>`,
    "i"
  );
  const m = String(row || "").match(re);
  if (m) {
    return {
      text: stripTags(m[2]),
      title: attr(`<span${m[1]}>`, "title")
    };
  }

  const td = tds[fallbackIndex] || "";
  const titleMatch = td.match(/<span\b[^>]*\btitle\s*=\s*(["'])(.*?)\1/i);
  const withoutLabel = td.replace(/<span[^>]*class=["'][^"']*add-block[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, " ");
  return {
    text: stripTags(withoutLabel),
    title: titleMatch ? decodeEntities(titleMatch[2]).trim() : ""
  };
}

function parseResults(html, req) {
  const rows = getRows(html);
  const items = [];

  for (const row of rows) {
    const found = findTorrentAnchor(row);
    if (!found) continue;

    const category = categoryFromRow(row);

    let relPath = toRelativeTorrentPath(found.href);
    const title = normalizeTitle(found.text);

    if (!title || !relPath) continue;

    if (!relPath.startsWith("/")) continue;

    if (!relPath.endsWith("/")) {
      relPath += "/";
    }

    const id = relPath.replace(/\/$/, "").split("-").pop();
    if (!id || !/^\d+$/.test(id)) continue;

    const tds = getTds(row);

    const sizeCell = extractRowCell(row, tds, "Size", 1);
    const ageCell = extractRowCell(row, tds, "Age", 3);
    const seedersCell = extractRowCell(row, tds, "Seeds", 4);
    const leechersCell = extractRowCell(row, tds, "Leechs", 5);

    const size = parseSizeToBytes(sizeCell.text);
    const seeders = Number(((seedersCell.text || "0").replace(/,/g, "").match(/\d+/) || ["0"])[0]);
    const leechers = Number(((leechersCell.text || "0").replace(/,/g, "").match(/\d+/) || ["0"])[0]);

    const publicBase = getPublicBaseUrl(req);
    const downloadUrl = `${publicBase}/download?id=${encodeURIComponent(id)}&path=${encodeURIComponent(relPath)}`;
    const commentsUrl = normalizeBaseUrl(config.baseUrl) + relPath;
    const rowImdbId = extractRowImdbId(row);

    items.push({
      id,
      title,
      relPath,
      downloadUrl,
      commentsUrl,
      category,
      size,
      seeders,
      leechers,
      imdbId: rowImdbId,
      pubDate: parseDateToRfc822(ageCell.text, Date.now(), ageCell.title)
    });
  }

  log("[parser] rows=", rows.length, "items=", items.length);

  return items;
}

function getPublicBaseUrl(req) {
  if (config.publicUrl) {
    return normalizeBaseUrl(config.publicUrl);
  }

  const headers = (req && req.headers) || {};
  const forwardedProto = String(headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  const forwardedHost = String(headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = forwardedHost || headers.host || `localhost:${PORT}`;

  return `${proto}://${host}`;
}

function torznabCapsXml() {
  const imdbEnabled = config.enableImdbSearch !== false;
  const movieParams = imdbEnabled ? "q,imdbid" : "q";
  const tvParams = imdbEnabled ? "q,season,ep,imdbid" : "q,season,ep";

  return `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="EXT Torznab Proxy" version="${APP_VERSION}" />
  <limits max="100" default="100" />
  <searching>
    <search available="yes" supportedParams="q" />
    <movie-search available="yes" supportedParams="${movieParams}" />
    <tv-search available="yes" supportedParams="${tvParams}" />
  </searching>
  <categories>
    <category id="2000" name="Movies" />
    <category id="5000" name="TV" />
    <category id="5070" name="Anime" />
  </categories>
</caps>`;
}

function torznabErrorXml(code, description) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<error code="${xmlEscape(code)}" description="${xmlEscape(description)}" />`;
}

function torznabResultsXml(items, defaultImdbId = "") {
  const itemXml = items.map(item => {
    const peers = item.seeders + item.leechers;
    const normalizedImdb = normalizeImdbId(item.imdbId || defaultImdbId);
    const imdbDigits = normalizedImdb ? normalizedImdb.slice(2) : "";
    const imdbAttrs = normalizedImdb
      ? `\n      <torznab:attr name="imdb" value="${xmlEscape(imdbDigits)}" />\n      <torznab:attr name="imdbid" value="${xmlEscape(normalizedImdb)}" />`
      : "";

    return `    <item>
      <title>${xmlEscape(item.title)}</title>
      <guid isPermaLink="false">extto-${xmlEscape(item.id)}</guid>
      <link>${xmlEscape(item.downloadUrl)}</link>
      <comments>${xmlEscape(item.commentsUrl)}</comments>
      <pubDate>${xmlEscape(item.pubDate)}</pubDate>
      <category>${xmlEscape(item.category)}</category>
      <size>${xmlEscape(item.size)}</size>
      <enclosure url="${xmlEscape(item.downloadUrl)}" length="${xmlEscape(item.size)}" type="application/x-bittorrent" />
      <torznab:attr name="category" value="${xmlEscape(item.category)}" />
      <torznab:attr name="seeders" value="${xmlEscape(item.seeders)}" />
      <torznab:attr name="peers" value="${xmlEscape(peers)}" />
      <torznab:attr name="grabs" value="0" />
      <torznab:attr name="downloadvolumefactor" value="0" />
      <torznab:attr name="uploadvolumefactor" value="1" />${imdbAttrs}
    </item>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>EXT Torznab Proxy</title>
    <description>EXT results via FlareSolverr Torznab proxy</description>
    <link>${xmlEscape(normalizeBaseUrl(config.baseUrl))}</link>
${itemXml}
  </channel>
</rss>`;
}

function apiKeyOk(params) {
  if (!config.apiKey) return true;
  return params.get("apikey") === config.apiKey;
}

async function handleApi(req, res, u) {
  const t = (u.searchParams.get("t") || "search").toLowerCase();

  if (t === "caps") {
    return send(res, 200, "application/xml; charset=utf-8", torznabCapsXml());
  }

  if (!apiKeyOk(u.searchParams)) {
    return send(res, 403, "application/xml; charset=utf-8", torznabErrorXml(100, "Invalid API key"));
  }

  if (t === "search" || t === "movie" || t === "tvsearch") {
    const imdbEnabled = config.enableImdbSearch !== false;
    const { imdbId, rawImdbParam, titleOnlyQ, unsupportedIdOnly, filters } = extractSearchInputs(u.searchParams);

    if (imdbEnabled && rawImdbParam && !normalizeImdbId(rawImdbParam)) {
      return send(res, 400, "application/xml; charset=utf-8", torznabErrorXml(201, "Incorrect parameter (imdbid)"));
    }

    if (unsupportedIdOnly) {
      return send(res, 200, "application/rss+xml; charset=utf-8", torznabResultsXml([]));
    }

    try {
      const q = buildSearchQuery(u.searchParams);
      const html = await fetchBrowse(q, imdbId, filters);
      let parsed = parseResults(html, req).map(it => (imdbId ? { ...it, imdbId } : it));

      if (imdbId) {
        let seasonPackItems = [];
        if (/^S\d{2}$/i.test(q)) {
          try {
            const htmlImdbAll = await fetchBrowse("", imdbId, filters);
            seasonPackItems = parseResults(htmlImdbAll, req).map(it => ({ ...it, imdbId }));
          } catch (e) {
            warn("[api] secondary imdb pack fetch ignored:", e.message || e);
          }
        }

        let titleItems = [];
        if (!titleOnlyQ) {
          const info = await resolveImdbTitle(imdbId);
          if (info && info.title) {
            const normalizeTv = config.stripSeasonFromSearch !== false;
            let fallbackQ = t === "movie" && info.year
              ? `${info.title} ${info.year}`
              : `${info.title} ${q}`.trim();
            fallbackQ = normalizeTv
              ? normalizeSearchQueryText(fallbackQ)
              : fallbackQ.replace(/\s+/g, " ").trim();

            if (fallbackQ) {
              try {
                const htmlTitle = await fetchBrowse(fallbackQ, "", filters);
                titleItems = parseResults(htmlTitle, req);
              } catch (e) {
                warn("[api] secondary title fetch ignored:", e.message || e);
              }
            }
          }
        }

        parsed = mergeSearchItems(parsed, seasonPackItems, titleItems);
      }

      const catParam = u.searchParams.get("cat") || "";
      const filtered = filterItemsByCategory(parsed, catParam);
      const resolved = resolveItemCategories(filtered, catParam, t);
      const items = paginateItems(resolved, u.searchParams);

      return send(res, 200, "application/rss+xml; charset=utf-8", torznabResultsXml(items));
    } catch (e) {
      error("[api]", e && e.stack ? e.stack : e);
      return send(res, 500, "application/xml; charset=utf-8", torznabErrorXml(900, String(e.message || e)));
    }
  }

  return send(res, 400, "application/xml; charset=utf-8", torznabErrorXml(200, "Unsupported function"));
}

function parseMagnetJson(text) {
  const body = pick(/<pre>([\s\S]*?)<\/pre>/, text) || text;
  return JSON.parse(body);
}

async function postMagnetDirect({ id, ts, hmac, csrf, referer, cookies, userAgent }) {
  const postData = new URLSearchParams({
    torrent_id: id,
    action: "get_magnet",
    timestamp: ts,
    hmac,
    sessid: csrf
  }).toString();

  const ajaxUrl = normalizeBaseUrl(config.baseUrl) + "/ajax/getTorrentMagnet.php";
  const timeoutMs = Math.max(Number(config.requestTimeoutMs || 120000), 15000);

  let r;
  try {
    r = await fetch(ajaxUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        "referer": referer,
        "origin": normalizeBaseUrl(config.baseUrl),
        "user-agent": userAgent,
        "accept": "application/json, text/javascript, */*; q=0.01",
        "cookie": cookiesToHeader(cookies)
      },
      body: postData,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw formatFetchError("Magnet AJAX request failed", ajaxUrl, e);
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

async function fetchMagnetOnce(relPath, id) {
  await ensureSession();

  const url = normalizeBaseUrl(config.baseUrl) + relPath;

  lastUsed = Date.now();

  const pageRes = await fsCall({
    cmd: "request.get",
    url,
    session: config.sessionName,
    maxTimeout: Number(config.requestTimeoutMs || 120000)
  });

  const solution = pageRes && pageRes.solution ? pageRes.solution : {};
  const page = solution.response || "";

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
    id,
    ts,
    hmac,
    csrf,
    referer: url,
    cookies: solution.cookies,
    userAgent: getUserAgent(solution)
  });

  return extractAjaxMagnet(json);
}

function normalizeMagnet(value) {
  if (typeof value !== "string") {
    throw new Error("invalid magnet: expected string");
  }

  // 1. Strip control characters (CR, LF, null byte, del, etc.) and trim outer whitespace
  let magnet = value.replace(/[\x00-\x1F\x7F]/g, "").trim();

  if (!magnet.startsWith("magnet:?")) {
    throw new Error("invalid magnet URI: missing magnet:? prefix");
  }

  // 2. Percent-encode spaces and non-ASCII characters (> 127) for HTTP Location header compliance (RFC 7230 / RFC 3986).
  // Printable ASCII characters (33 to 126, including existing %3A, %2F, +, &, etc.) remain completely untouched.
  magnet = magnet.replace(/[^\x21-\x7E]/g, (ch) => (ch === " " ? "%20" : encodeURIComponent(ch)));

  return magnet;
}

async function fetchMagnet(relPath, id) {
  try {
    return await fetchMagnetOnce(relPath, id);
  } catch (e) {
    warn("[retry] magnet failed, resetting session:", e.message || e);

    await resetSession();

    return await fetchMagnetOnce(relPath, id);
  }
}

async function handleDownload(req, res, u) {
  const id = u.searchParams.get("id") || "";
  const relPath = u.searchParams.get("path") || "";

  if (
    !/^\d+$/.test(id) ||
    !relPath ||
    !relPath.startsWith("/") ||
    relPath.startsWith("//") ||
    relPath.includes("..") ||
    !relPath.endsWith("/")
  ) {
    return send(res, 400, "text/plain; charset=utf-8", "bad download parameters");
  }

  const cached = getCache(magnetCache, id);
  if (cached) {
    log("[cache] magnet hit", id);
    try {
      const loc = normalizeMagnet(cached);
      res.writeHead(302, {
        Location: loc,
        "cache-control": "private, max-age=86400"
      });
      return res.end();
    } catch (e) {
      warn("[cache] invalid cached magnet, purging:", e.message || e);
      magnetCache.delete(id);
    }
  }

  try {
    const magnet = await withFsLock(async () => {
      const cachedAgain = getCache(magnetCache, id);
      if (cachedAgain) {
        log("[cache] magnet hit after wait", id);
        return normalizeMagnet(cachedAgain);
      }

      log("[flaresolverr] magnet fetch", id);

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

    res.writeHead(302, {
      Location: magnet,
      "cache-control": "private, max-age=86400"
    });
    return res.end();
  } catch (err) {
    warn("[download] failed to resolve or normalize magnet for", id, ":", err.message || err);
    return send(res, 502, "text/plain; charset=utf-8", "failed to resolve upstream magnet: " + (err.message || err));
  }
}

async function doWarm() {
  if (warmPromise) {
    return await warmPromise;
  }

  warmPromise = (async () => {
    const start = Date.now();
    const q = config.warmQuery || "warm";

    currentWarm = {
      running: true,
      query: q,
      startedAt: new Date().toISOString()
    };

    try {
      // Warm gerçek siteye gitmeli. Lokal search cache'den dönerse Cloudflare/session sıcak tutulmaz.
      const baseUrl = normalizeBaseUrl(config.baseUrl);
      const warmCacheKey = baseUrl + buildBrowsePath(q);
      searchCache.delete(warmCacheKey);

      await fetchBrowse(q);

      const durationMs = Date.now() - start;
      const duration = Math.round(durationMs / 1000);

      lastWarm = {
        ok: true,
        query: q,
        durationSeconds: duration,
        durationMs,
        cacheBypassed: true,
        state: duration >= Number(config.coldThresholdSeconds || 30) ? "COLD_OR_CHALLENGE" : "WARM",
        at: new Date().toISOString()
      };

      log("[warm]", `query=${q}`, `duration=${duration}s`, `durationMs=${durationMs}`, `state=${lastWarm.state}`, "cacheBypassed=true");

      return lastWarm;
    } catch (e) {
      const durationMs = Date.now() - start;
      const duration = Math.round(durationMs / 1000);

      lastWarm = {
        ok: false,
        query: q,
        durationSeconds: duration,
        durationMs,
        cacheBypassed: true,
        state: "ERROR",
        error: e.message || String(e),
        at: new Date().toISOString()
      };

      warn("[warm] failed", e.message || e);

      return lastWarm;
    } finally {
      currentWarm = null;
      warmPromise = null;
    }
  })();

  return await warmPromise;
}

function runWarmTick(reason) {
  if (!config.warmEnabled) return Promise.resolve();

  log("[warm] scheduled", reason || "timer");

  return doWarm().catch(e => {
    warn("[warm] background failed", e.message || e);
  });
}

function rescheduleWarmTimer() {
  if (warmIntervalHandle) {
    clearInterval(warmIntervalHandle);
    warmIntervalHandle = null;
  }

  if (!config.warmEnabled) {
    return;
  }

  const intervalMs = Math.max(1, Number(config.warmIntervalMinutes || 10)) * 60 * 1000;
  warmIntervalHandle = setInterval(() => {
    runWarmTick("interval").catch(e => {
      warn("[warm] interval failed", e.message || e);
    });
  }, intervalMs);

  if (typeof warmIntervalHandle.unref === "function") {
    warmIntervalHandle.unref();
  }
}

function startWarmTimer() {
  // İlk açılışta 10 dakika bekleme; servis başladıktan kısa süre sonra warm yap.
  const startupTimer = setTimeout(() => {
    runWarmTick("startup").catch(e => {
      warn("[warm] startup failed", e.message || e);
    });
  }, 5000);

  if (typeof startupTimer.unref === "function") {
    startupTimer.unref();
  }

  rescheduleWarmTimer();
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

function formatDurationView(seconds, ms) {
  if (typeof ms === "number" && ms > 0 && seconds < 1) {
    return `${ms}ms`;
  }

  return `${seconds || 0}s`;
}

function getCurrentWarmSeconds() {
  if (!currentWarm || !currentWarm.startedAt) {
    return null;
  }

  return Math.max(0, Math.floor((Date.now() - new Date(currentWarm.startedAt).getTime()) / 1000));
}

function getCurrentWarmState() {
  const runningSeconds = getCurrentWarmSeconds();

  if (runningSeconds === null) {
    return null;
  }

  return runningSeconds >= Number(config.coldThresholdSeconds || 30)
    ? "CHALLENGE"
    : "RUNNING";
}

function getWarmBadgeText() {
  if (!config.warmEnabled) {
    return "Off";
  }

  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE"
      ? `Challenge ${runningSeconds}s`
      : `Running ${runningSeconds}s`;
  }

  return "On";
}

function getWarmAgeView() {
  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE"
      ? `${runningSeconds}s CHALLENGE`
      : `${runningSeconds}s RUNNING`;
  }

  if (!lastWarm || !lastWarm.ok || !lastWarm.at) {
    return "—";
  }

  const ageSeconds = Math.max(0, Math.floor((Date.now() - new Date(lastWarm.at).getTime()) / 1000));
  return `${ageSeconds}s WARM`;
}

function getLastWarmRunView() {
  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE"
      ? `${runningSeconds}s CHALLENGE`
      : `${runningSeconds}s RUNNING`;
  }

  if (!lastWarm) {
    return "—";
  }

  if (!lastWarm.ok) {
    return `${formatDurationView(lastWarm.durationSeconds || 0, lastWarm.durationMs)} ERROR`;
  }

  return `${formatDurationView(lastWarm.durationSeconds || 0, lastWarm.durationMs)} ${lastWarm.state || "UNKNOWN"}`;
}

const SUPPORTED_UI_LANGS = ["en", "tr", "es", "ru", "pt", "fr", "de", "pl"];

const UI_I18N = {
  en: {
    subtitle: "A self-hosted Torznab gateway for EXT results with FlareSolverr session handling, warm checks, cache and magnet resolving.",
    session: "Session",
    warm: "Warm",
    ready: "Ready",
    cold: "Cold",
    on: "On",
    off: "Off",
    busy: "Busy",
    idle: "Idle",
    runningState: "RUNNING",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "COLD/CHALLENGE",
    errorState: "ERROR",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Failed",
    settingsSaved: "Settings saved.",
    quickUrl: "URL",
    quickApiPath: "API Path",
    quickApiKey: "API Key",
    searchCache: "Search Cache",
    magnetCache: "Magnet Cache",
    idleSeconds: "Idle Seconds",
    warmAge: "Warm Age",
    lastWarmRun: "Last Warm / Challenge",
    lastWarm: "Last Warm",
    siteAndFs: "Site and FlareSolverr",
    siteAndFsDesc: "Main site URL, FlareSolverr endpoint, session name and API identity.",
    baseUrl: "Base URL",
    baseUrlHint: "Target EXT site domain used internally by the proxy.",
    publicUrl: "Public URL",
    publicUrlHint: "Address Prowlarr can reach. Leave empty to use browser origin on this page.",
    fsHint: "Usually http://flaresolverr:8191/v1 when both containers share a Docker network.",
    sessionName: "Session Name",
    sessionNameHint: "Persistent FlareSolverr browser session name.",
    flaresolverrUrl: "FlareSolverr URL",
    apiKeyLabel: "API Key",
    apiKeyHint: "Used by Prowlarr Generic Torznab.",
    copyApiKey: "Copy API key",
    generateApiKey: "Generate new API key",
    apiKeyCopied: "API key copied",
    apiKeyCopyFailed: "API key copy failed",
    apiKeyGenerated: "New API key was generated, saved to the config file, and copied to the clipboard. Do not forget to update the API Key field in Prowlarr too.",
    apiKeyRotateTitle: "Generate a new API key?",
    apiKeyRotateConfirm: "A new API key will be written to the config file immediately. After this change, you must update the API Key field in Prowlarr with the new key. Continue?",
    ok: "OK",
    cancel: "Cancel",
    requestTimeout: "Request Timeout (ms)",
    requestTimeoutHint: "Must be higher than Cloudflare challenge duration.",
    withAdult: "Include adult results",
    withAdultHint: "Adds with_adult=1 to browse requests.",
    stripSeason: "Normalize season/episode tokens",
    stripSeasonHint: "Normalizes Season 2 / S2 / S02E4 style searches into S02 or S02E04.",
    enableImdbSearch: "Enable IMDb ID search (imdbid)",
    enableImdbSearchHint: "Advertises imdbid in Torznab caps and enables /browse/?imdb_id=tt... searches for Sonarr and Radarr.",
    warmCache: "Warm and Cache",
    warmCacheDesc: "Keeps the Cloudflare session warm and limits repeated site requests.",
    warmQuery: "Warm Query",
    warmInterval: "Warm Interval (minutes)",
    coldThreshold: "Cold Threshold (seconds)",
    searchTtl: "Search TTL (seconds)",
    magnetTtl: "Magnet TTL (minutes)",
    idleTimeout: "Idle Timeout (minutes)",
    maxSearch: "Max Search Cache Items",
    maxMagnet: "Max Magnet Cache Items",
    warmEnabled: "Enable internal warm timer",
    warmEnabledHint: "The container periodically calls /warm by itself. No external cron is required for this container.",
    manualWarm: "Manual Warm",
    clearCache: "Clear Cache",
    autoRefresh: "Auto refresh",
    secondsShort: "sec",
    running: "Running...",
    warmOk: "Warm completed",
    cacheClearOk: "Cache cleared",
    sessionReset: "Session Reset",
    sessionResetOk: "Session reset completed",
    actionFailed: "Action failed",
    save: "Save Settings",
    rssBuilderTitle: "RSS & Filtered Feed URL Builder (qBittorrent / RSS)",
    rssBuilderDesc: "Build custom Torznab RSS feed URLs filtered by uploader, category, sort order or age without changing your global Prowlarr settings.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Optional EXT uploader nickname (e.g. PSA, QxR, MeGusta).",
    rssKeyword: "Keyword (q)",
    rssKeywordHint: "Optional keyword filter. Leave empty to follow all uploads matching the filters.",
    rssCategory: "Site Category (ext_cat)",
    rssCatAll: "All Categories",
    rssCatMovies: "Movies (1)",
    rssCatTv: "TV (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Music (3)",
    rssCatGames: "Games (4)",
    rssCatApps: "Applications (5)",
    rssCatBooks: "Books (6)",
    rssCatOther: "Other (8)",
    rssSort: "Sort By (sort)",
    rssSortAge: "Upload Date / Age (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Size (size)",
    rssSortFiles: "File Count (files)",
    rssSortComments: "Comments (comments)",
    rssOrder: "Sort Order (order)",
    rssOrderDesc: "Descending (desc)",
    rssOrderAsc: "Ascending (asc)",
    rssAge: "Time Range (age)",
    rssAgeAny: "Any Time",
    rssAge0: "Last 24 Hours (0)",
    rssAge1: "Last 3 Days (1)",
    rssAge2: "Last Week (2)",
    rssAge3: "Last 2 Weeks (3)",
    rssAge4: "Last Month (4)",
    rssGeneratedUrl: "Generated RSS URL",
    rssOpenXml: "Open XML",
    footer: "EXT Torznab Proxy runs locally. Keep this page inside your trusted network."
  },
  tr: {
    subtitle: "FlareSolverr oturumu, sıcak tutma, cache ve magnet çözme desteği olan EXT için bağımsız Torznab geçidi.",
    session: "Oturum",
    warm: "Warm",
    ready: "Hazır",
    cold: "Soğuk",
    on: "Açık",
    off: "Kapalı",
    busy: "Meşgul",
    idle: "Boşta",
    runningState: "ÇALIŞIYOR",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "COLD/CHALLENGE",
    errorState: "HATA",
    prowlarrInfo: "Prowlarr Generic Torznab Bilgileri",
    caps: "Caps",
    copy: "Kopyala",
    copied: "Kopyalandı",
    copyFailed: "Kopyalanamadı",
    settingsSaved: "Ayarlar kaydedildi.",
    quickUrl: "URL",
    quickApiPath: "API Yolu",
    quickApiKey: "API Anahtarı",
    searchCache: "Arama Önbelleği",
    magnetCache: "Magnet Önbelleği",
    idleSeconds: "Boşta Süresi",
    warmAge: "Warm Süresi",
    lastWarmRun: "Son Warm / Challenge",
    lastWarm: "Son Warm",
    siteAndFs: "Site ve FlareSolverr",
    siteAndFsDesc: "Ana site adresi, FlareSolverr bağlantısı, session adı ve API kimliği.",
    baseUrl: "Site Adresi",
    baseUrlHint: "Proxy'nin içeride kullandığı hedef EXT site adresi.",
    publicUrl: "Dış Erişim Adresi",
    publicUrlHint: "Prowlarr'ın erişeceği adres. Boş bırakılırsa bu sayfanın adresi gösterilir.",
    fsHint: "İki container aynı Docker ağındaysa genelde http://flaresolverr:8191/v1 olur.",
    sessionName: "Oturum Adı",
    sessionNameHint: "Kalıcı FlareSolverr tarayıcı oturumu adı.",
    flaresolverrUrl: "FlareSolverr Adresi",
    apiKeyLabel: "API Anahtarı",
    apiKeyHint: "Prowlarr Generic Torznab tarafından kullanılır.",
    copyApiKey: "API anahtarını kopyala",
    generateApiKey: "Yeni API anahtarı üret",
    apiKeyCopied: "API anahtarı kopyalandı",
    apiKeyCopyFailed: "API anahtarı kopyalanamadı",
    apiKeyGenerated: "Yeni API anahtarı oluşturuldu, ayar dosyasına yazıldı ve panoya kopyalandı. Prowlarr içindeki API Key alanını da bu yeni anahtarla güncellemeyi unutmayın.",
    apiKeyRotateTitle: "Yeni API anahtarı oluşturulsun mu?",
    apiKeyRotateConfirm: "Yeni API anahtarı hemen ayar dosyasına yazılacak. Bu işlemden sonra Prowlarr içindeki API Key alanını da yeni anahtarla güncellemeniz gerekir. Devam edilsin mi?",
    ok: "Tamam",
    cancel: "İptal",
    requestTimeout: "İstek Zaman Aşımı (ms)",
    requestTimeoutHint: "Cloudflare challenge süresinden yüksek olmalı.",
    withAdult: "Adult sonuçları dahil et",
    withAdultHint: "Browse isteklerine with_adult=1 ekler.",
    stripSeason: "Sezon/bölüm kalıplarını düzelt",
    stripSeasonHint: "Season 2 / S2 / S02E4 gibi aramaları S02 veya S02E04 biçimine çevirir.",
    enableImdbSearch: "IMDb ID ile aramayı etkinleştir (imdbid)",
    enableImdbSearchHint: "Torznab caps içinde imdbid desteğini açar; Sonarr ve Radarr için /browse/?imdb_id=tt... araması yapar.",
    warmCache: "Warm ve Önbellek",
    warmCacheDesc: "Cloudflare oturumunu sıcak tutar ve tekrar eden site isteklerini azaltır.",
    warmQuery: "Warm Arama Kelimesi",
    warmInterval: "Warm Aralığı (dakika)",
    coldThreshold: "Cold Eşiği (saniye)",
    searchTtl: "Arama Önbellek Süresi (saniye)",
    magnetTtl: "Magnet Önbellek Süresi (dakika)",
    idleTimeout: "Boşta Oturum Kapatma (dakika)",
    maxSearch: "Maksimum Arama Önbellek Adedi",
    maxMagnet: "Maksimum Magnet Önbellek Adedi",
    warmEnabled: "Dahili warm zamanlayıcısını aç",
    warmEnabledHint: "Container belirli aralıklarla kendi içinde /warm çağırır. Bu container için harici cron gerekmez.",
    manualWarm: "Manuel Warm",
    clearCache: "Önbelleği Temizle",
    autoRefresh: "Otomatik yenile",
    secondsShort: "sn",
    running: "Çalışıyor...",
    warmOk: "Warm tamamlandı",
    cacheClearOk: "Önbellek temizlendi",
    sessionReset: "Session Reset",
    sessionResetOk: "Session sıfırlandı",
    actionFailed: "İşlem başarısız",
    save: "Ayarları Kaydet",
    rssBuilderTitle: "RSS ve Filtreli Besleme URL Oluşturucu (qBittorrent / RSS)",
    rssBuilderDesc: "Genel Prowlarr ayarlarınızı bozmadan yükleyici, kategori, sıralama veya zamana göre özel Torznab RSS takip linki oluşturun.",
    rssUserNick: "Yükleyici (user_nick)",
    rssUserNickHint: "İsteğe bağlı EXT yükleyici adı (örn. PSA, QxR, MeGusta).",
    rssKeyword: "Arama Kelimesi (q)",
    rssKeywordHint: "İsteğe bağlı kelime filtresi. Filtreye uyan tüm paylaşımları takip etmek için boş bırakın.",
    rssCategory: "Site Kategorisi (ext_cat)",
    rssCatAll: "Tüm Kategoriler",
    rssCatMovies: "Film / Movies (1)",
    rssCatTv: "Dizi / TV (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Müzik / Music (3)",
    rssCatGames: "Oyun / Games (4)",
    rssCatApps: "Uygulama / Apps (5)",
    rssCatBooks: "Kitap / Books (6)",
    rssCatOther: "Diğer / Other (8)",
    rssSort: "Sıralama Ölçütü (sort)",
    rssSortAge: "Yüklenme Tarihi / Yaş (age)",
    rssSortSeed: "Seeder Sayısı (seed)",
    rssSortLeech: "Leecher Sayısı (leech)",
    rssSortSize: "Boyut (size)",
    rssSortFiles: "Dosya Sayısı (files)",
    rssSortComments: "Yorum Sayısı (comments)",
    rssOrder: "Sıralama Yönü (order)",
    rssOrderDesc: "Azalan / En Yeni (desc)",
    rssOrderAsc: "Artan / En Eski (asc)",
    rssAge: "Zaman Aralığı (age)",
    rssAgeAny: "Tüm Zamanlar",
    rssAge0: "Son 24 Saat (0)",
    rssAge1: "Son 3 Gün (1)",
    rssAge2: "Son 1 Hafta (2)",
    rssAge3: "Son 2 Hafta (3)",
    rssAge4: "Son 1 Ay (4)",
    rssGeneratedUrl: "Oluşturulan RSS Linki",
    rssOpenXml: "XML Aç",
    footer: "EXT Torznab Proxy yerel ağda çalışır. Bu sayfayı güvenilir ağ içinde tutun."
  },
  es: {
    subtitle: "Pasarela Torznab autoalojada para resultados EXT con gestión de sesiones FlareSolverr, calentamiento, caché y resolución de enlaces magnet.",
    session: "Sesión",
    warm: "Warm",
    ready: "Lista",
    cold: "Fría",
    on: "Activo",
    off: "Inactivo",
    busy: "Ocupado",
    idle: "Inactivo",
    runningState: "EJECUTANDO",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "FRÍA/CHALLENGE",
    errorState: "ERROR",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Copiar",
    copied: "Copiado",
    copyFailed: "Error",
    settingsSaved: "Configuración guardada.",
    quickUrl: "URL",
    quickApiPath: "Ruta API",
    quickApiKey: "Clave API",
    searchCache: "Caché de búsqueda",
    magnetCache: "Caché de magnet",
    idleSeconds: "Segundos inactivo",
    warmAge: "Edad de Warm",
    lastWarmRun: "Último Warm / Challenge",
    lastWarm: "Último Warm",
    siteAndFs: "Sitio y FlareSolverr",
    siteAndFsDesc: "URL del sitio principal, endpoint de FlareSolverr, nombre de sesión e identidad API.",
    baseUrl: "URL Base",
    baseUrlHint: "Dominio EXT de destino utilizado internamente por el proxy.",
    publicUrl: "URL Pública",
    publicUrlHint: "Dirección accesible por Prowlarr. Déjelo vacío para usar el origen del navegador.",
    fsHint: "Normalmente http://flaresolverr:8191/v1 cuando ambos contenedores comparten red Docker.",
    sessionName: "Nombre de sesión",
    sessionNameHint: "Nombre de la sesión persistente del navegador en FlareSolverr.",
    flaresolverrUrl: "URL de FlareSolverr",
    apiKeyLabel: "Clave API",
    apiKeyHint: "Utilizada por Prowlarr Generic Torznab.",
    copyApiKey: "Copiar clave API",
    generateApiKey: "Generar nueva clave API",
    apiKeyCopied: "Clave API copiada",
    apiKeyCopyFailed: "No se pudo copiar la clave API",
    apiKeyGenerated: "Se generó una nueva clave API, se guardó en la configuración y se copió al portapapeles. No olvide actualizarla también en Prowlarr.",
    apiKeyRotateTitle: "¿Generar una nueva clave API?",
    apiKeyRotateConfirm: "Se escribirá una nueva clave API inmediatamente. Después de este cambio deberá actualizar el campo API Key en Prowlarr. ¿Continuar?",
    ok: "Aceptar",
    cancel: "Cancelar",
    requestTimeout: "Tiempo de espera de solicitud (ms)",
    requestTimeoutHint: "Debe ser mayor que la duración del desafío de Cloudflare.",
    withAdult: "Incluir resultados para adultos",
    withAdultHint: "Añade with_adult=1 a las solicitudes de búsqueda.",
    stripSeason: "Normalizar tokens de temporada/episodio",
    stripSeasonHint: "Convierte búsquedas como Season 2 / S2 / S02E4 al formato S02 o S02E04.",
    enableImdbSearch: "Habilitar búsqueda por IMDb ID (imdbid)",
    enableImdbSearchHint: "Anuncia imdbid en Torznab caps y habilita búsquedas /browse/?imdb_id=tt... para Sonarr y Radarr.",
    warmCache: "Warm y Caché",
    warmCacheDesc: "Mantiene activa la sesión de Cloudflare y reduce solicitudes repetidas al sitio.",
    warmQuery: "Consulta Warm",
    warmInterval: "Intervalo Warm (minutos)",
    coldThreshold: "Umbral frío (segundos)",
    searchTtl: "TTL de búsqueda (segundos)",
    magnetTtl: "TTL de magnet (minutos)",
    idleTimeout: "Tiempo máximo de inactividad (minutos)",
    maxSearch: "Máx. elementos en caché de búsqueda",
    maxMagnet: "Máx. elementos en caché de magnet",
    warmEnabled: "Habilitar temporizador warm interno",
    warmEnabledHint: "El contenedor llama periódicamente a /warm por sí mismo. No requiere cron externo.",
    manualWarm: "Warm Manual",
    clearCache: "Limpiar Caché",
    autoRefresh: "Auto actualizar",
    secondsShort: "seg",
    running: "Ejecutando...",
    warmOk: "Warm completado",
    cacheClearOk: "Caché limpiada",
    sessionReset: "Reiniciar Sesión",
    sessionResetOk: "Sesión reiniciada",
    actionFailed: "Acción fallida",
    save: "Guardar Configuración",
    rssBuilderTitle: "Generador de URL RSS y Feeds Filtrados (qBittorrent / RSS)",
    rssBuilderDesc: "Cree enlaces RSS Torznab personalizados filtrados por uploader, categoría, orden o antigüedad sin alterar la configuración de Prowlarr.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Nombre de usuario del uploader en EXT opcional (ej. PSA, QxR, MeGusta).",
    rssKeyword: "Palabra clave (q)",
    rssKeywordHint: "Filtro de texto opcional. Déjelo vacío para seguir todas las subidas que coincidan.",
    rssCategory: "Categoría del Sitio (ext_cat)",
    rssCatAll: "Todas las categorías",
    rssCatMovies: "Películas (1)",
    rssCatTv: "TV (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Música (3)",
    rssCatGames: "Juegos (4)",
    rssCatApps: "Aplicaciones (5)",
    rssCatBooks: "Libros (6)",
    rssCatOther: "Otros (8)",
    rssSort: "Ordenar por (sort)",
    rssSortAge: "Fecha / Antigüedad (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Tamaño (size)",
    rssSortFiles: "Archivos (files)",
    rssSortComments: "Comentarios (comments)",
    rssOrder: "Dirección (order)",
    rssOrderDesc: "Descendente (desc)",
    rssOrderAsc: "Ascendente (asc)",
    rssAge: "Rango de Tiempo (age)",
    rssAgeAny: "Cualquier momento",
    rssAge0: "Últimas 24 horas (0)",
    rssAge1: "Últimos 3 días (1)",
    rssAge2: "Última semana (2)",
    rssAge3: "Últimas 2 semanas (3)",
    rssAge4: "Último mes (4)",
    rssGeneratedUrl: "URL RSS Generada",
    rssOpenXml: "Abrir XML",
    footer: "EXT Torznab Proxy se ejecuta localmente. Mantenga esta página dentro de su red de confianza."
  },
  ru: {
    subtitle: "Автономный Torznab-шлюз для EXT с поддержкой сессий FlareSolverr, прогревом Cloudflare, кэшированием и извлечением magnet-ссылок.",
    session: "Сессия",
    warm: "Прогрев",
    ready: "Готова",
    cold: "Холодная",
    on: "Вкл",
    off: "Выкл",
    busy: "Занят",
    idle: "Ожидание",
    runningState: "ВЫПОЛНЯЕТСЯ",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "COLD/CHALLENGE",
    errorState: "ОШИБКА",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Копировать",
    copied: "Скопировано",
    copyFailed: "Ошибка",
    settingsSaved: "Настройки сохранены.",
    quickUrl: "URL",
    quickApiPath: "Путь API",
    quickApiKey: "API-ключ",
    searchCache: "Кэш поиска",
    magnetCache: "Кэш magnet",
    idleSeconds: "Простой (сек)",
    warmAge: "Возраст прогрева",
    lastWarmRun: "Последний прогрев / Challenge",
    lastWarm: "Последний прогрев",
    siteAndFs: "Сайт и FlareSolverr",
    siteAndFsDesc: "Основной URL сайта, адрес FlareSolverr, имя сессии и ключ API.",
    baseUrl: "Базовый URL",
    baseUrlHint: "Целевой домен EXT, используемый прокси-сервером.",
    publicUrl: "Публичный URL",
    publicUrlHint: "Адрес, доступный для Prowlarr. Оставьте пустым для использования текущего адреса.",
    fsHint: "Обычно http://flaresolverr:8191/v1, если оба контейнера находятся в одной сети Docker.",
    sessionName: "Имя сессии",
    sessionNameHint: "Имя постоянной браузерной сессии во FlareSolverr.",
    flaresolverrUrl: "URL FlareSolverr",
    apiKeyLabel: "API-ключ",
    apiKeyHint: "Используется индексером Prowlarr Generic Torznab.",
    copyApiKey: "Скопировать API-ключ",
    generateApiKey: "Сгенерировать новый API-ключ",
    apiKeyCopied: "API-ключ скопирован",
    apiKeyCopyFailed: "Не удалось скопировать API-ключ",
    apiKeyGenerated: "Новый API-ключ создан, сохранен в конфигурации и скопирован в буфер обмена. Не забудьте обновить API Key в Prowlarr.",
    apiKeyRotateTitle: "Создать новый API-ключ?",
    apiKeyRotateConfirm: "Новый API-ключ будет сразу записан в файл конфигурации. После этого необходимо обновить поле API Key в Prowlarr. Продолжить?",
    ok: "ОК",
    cancel: "Отмена",
    requestTimeout: "Таймаут запроса (мс)",
    requestTimeoutHint: "Должен превышать время прохождения проверки Cloudflare.",
    withAdult: "Включать результаты 18+",
    withAdultHint: "Добавляет параметр with_adult=1 к поисковым запросам.",
    stripSeason: "Нормализовать сезоны и серии",
    stripSeasonHint: "Преобразует запросы вида Season 2 / S2 / S02E4 в формат S02 или S02E04.",
    enableImdbSearch: "Включить поиск по IMDb ID (imdbid)",
    enableImdbSearchHint: "Добавляет imdbid в Torznab caps и включает поиск /browse/?imdb_id=tt... для Sonarr и Radarr.",
    warmCache: "Прогрев и кэш",
    warmCacheDesc: "Поддерживает активную сессию Cloudflare и снижает количество повторных запросов.",
    warmQuery: "Запрос для прогрева",
    warmInterval: "Интервал прогрева (мин)",
    coldThreshold: "Порог холодного старта (сек)",
    searchTtl: "TTL кэша поиска (сек)",
    magnetTtl: "TTL кэша magnet (мин)",
    idleTimeout: "Таймаут простоя сессии (мин)",
    maxSearch: "Макс. записей в кэше поиска",
    maxMagnet: "Макс. записей в кэше magnet",
    warmEnabled: "Включить внутренний таймер прогрева",
    warmEnabledHint: "Контейнер периодически вызывает /warm самостоятельно. Внешний cron не требуется.",
    manualWarm: "Ручной прогрев",
    clearCache: "Очистить кэш",
    autoRefresh: "Автообновление",
    secondsShort: "сек",
    running: "Выполняется...",
    warmOk: "Прогрев завершен",
    cacheClearOk: "Кэш очищен",
    sessionReset: "Сброс сессии",
    sessionResetOk: "Сессия сброшена",
    actionFailed: "Ошибка выполнения",
    save: "Сохранить настройки",
    rssBuilderTitle: "Конструктор RSS-ссылок и фильтров (qBittorrent / RSS)",
    rssBuilderDesc: "Создавайте собственные ссылки Torznab RSS с фильтрацией по автору, категории, сортировке или дате без изменения настроек Prowlarr.",
    rssUserNick: "Автор / Аплоадер (user_nick)",
    rssUserNickHint: "Необязательный ник автора на EXT (например, PSA, QxR, MeGusta).",
    rssKeyword: "Ключевое слово (q)",
    rssKeywordHint: "Необязательный фильтр по слову. Оставьте пустым для отслеживания всех раздач.",
    rssCategory: "Категория сайта (ext_cat)",
    rssCatAll: "Все категории",
    rssCatMovies: "Фильмы (1)",
    rssCatTv: "Сериалы / ТВ (2)",
    rssCatAnime: "Аниме (7)",
    rssCatMusic: "Музыка (3)",
    rssCatGames: "Игры (4)",
    rssCatApps: "Программы (5)",
    rssCatBooks: "Книги (6)",
    rssCatOther: "Другое (8)",
    rssSort: "Сортировка (sort)",
    rssSortAge: "По дате / возрасту (age)",
    rssSortSeed: "По сидам (seed)",
    rssSortLeech: "По личам (leech)",
    rssSortSize: "По размеру (size)",
    rssSortFiles: "По числу файлов (files)",
    rssSortComments: "По комментариям (comments)",
    rssOrder: "Порядок (order)",
    rssOrderDesc: "По убыванию (desc)",
    rssOrderAsc: "По возрастанию (asc)",
    rssAge: "Период времени (age)",
    rssAgeAny: "За всё время",
    rssAge0: "За последние 24 часа (0)",
    rssAge1: "За последние 3 дня (1)",
    rssAge2: "За последнюю неделю (2)",
    rssAge3: "За последние 2 недели (3)",
    rssAge4: "За последний месяц (4)",
    rssGeneratedUrl: "Готовая RSS-ссылка",
    rssOpenXml: "Открыть XML",
    footer: "EXT Torznab Proxy работает локально. Держите эту страницу в доверенной сети."
  },
  pt: {
    subtitle: "Gateway Torznab auto-hospedado para resultados EXT com gerenciamento de sessão FlareSolverr, aquecimento, cache e resolução de magnet.",
    session: "Sessão",
    warm: "Warm",
    ready: "Pronta",
    cold: "Fria",
    on: "Ativo",
    off: "Inativo",
    busy: "Ocupado",
    idle: "Ocioso",
    runningState: "EXECUTANDO",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "FRIA/CHALLENGE",
    errorState: "ERRO",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Copiar",
    copied: "Copiado",
    copyFailed: "Falhou",
    settingsSaved: "Configurações salvas.",
    quickUrl: "URL",
    quickApiPath: "Caminho da API",
    quickApiKey: "Chave da API",
    searchCache: "Cache de Busca",
    magnetCache: "Cache de Magnet",
    idleSeconds: "Segundos Ocioso",
    warmAge: "Idade do Warm",
    lastWarmRun: "Último Warm / Challenge",
    lastWarm: "Último Warm",
    siteAndFs: "Site e FlareSolverr",
    siteAndFsDesc: "URL principal do site, endpoint do FlareSolverr, nome da sessão e chave da API.",
    baseUrl: "URL Base",
    baseUrlHint: "Domínio EXT de destino usado internamente pelo proxy.",
    publicUrl: "URL Pública",
    publicUrlHint: "Endereço acessível pelo Prowlarr. Deixe em branco para usar a origem atual do navegador.",
    fsHint: "Normalmente http://flaresolverr:8191/v1 quando ambos os contêineres compartilham a mesma rede Docker.",
    sessionName: "Nome da Sessão",
    sessionNameHint: "Nome da sessão persistente do navegador no FlareSolverr.",
    flaresolverrUrl: "URL do FlareSolverr",
    apiKeyLabel: "Chave da API",
    apiKeyHint: "Usada pelo indexador Prowlarr Generic Torznab.",
    copyApiKey: "Copiar chave da API",
    generateApiKey: "Gerar nova chave da API",
    apiKeyCopied: "Chave da API copiada",
    apiKeyCopyFailed: "Falha ao copiar a chave da API",
    apiKeyGenerated: "Uma nova chave da API foi gerada, salva na configuração e copiada para a área de transferência. Não se esqueça de atualizá-la no Prowlarr.",
    apiKeyRotateTitle: "Gerar uma nova chave da API?",
    apiKeyRotateConfirm: "Uma nova chave da API será gravada imediatamente. Após esta alteração, você precisará atualizar o campo API Key no Prowlarr. Continuar?",
    ok: "OK",
    cancel: "Cancelar",
    requestTimeout: "Tempo Limite da Requisição (ms)",
    requestTimeoutHint: "Deve ser maior que a duração do desafio do Cloudflare.",
    withAdult: "Incluir resultados adultos",
    withAdultHint: "Adiciona with_adult=1 às requisições de busca.",
    stripSeason: "Normalizar tokens de temporada/episódio",
    stripSeasonHint: "Converte buscas como Season 2 / S2 / S02E4 para o formato S02 ou S02E04.",
    enableImdbSearch: "Ativar busca por IMDb ID (imdbid)",
    enableImdbSearchHint: "Anuncia imdbid no Torznab caps e ativa buscas /browse/?imdb_id=tt... para Sonarr e Radarr.",
    warmCache: "Warm e Cache",
    warmCacheDesc: "Mantém a sessão do Cloudflare aquecida e reduz requisições repetidas ao site.",
    warmQuery: "Termo de Busca Warm",
    warmInterval: "Intervalo do Warm (minutos)",
    coldThreshold: "Limite Frio (segundos)",
    searchTtl: "TTL do Cache de Busca (segundos)",
    magnetTtl: "TTL do Cache de Magnet (minutos)",
    idleTimeout: "Tempo Limite de Ociosidade (minutos)",
    maxSearch: "Máx. Itens no Cache de Busca",
    maxMagnet: "Máx. Itens no Cache de Magnet",
    warmEnabled: "Ativar temporizador warm interno",
    warmEnabledHint: "O contêiner chama /warm periodicamente por conta própria. Nenhum cron externo é necessário.",
    manualWarm: "Warm Manual",
    clearCache: "Limpar Cache",
    autoRefresh: "Atualização automática",
    secondsShort: "seg",
    running: "Executando...",
    warmOk: "Warm concluído",
    cacheClearOk: "Cache limpo",
    sessionReset: "Redefinir Sessão",
    sessionResetOk: "Sessão redefinida",
    actionFailed: "Falha na ação",
    save: "Salvar Configurações",
    rssBuilderTitle: "Gerador de URL RSS e Feeds Filtrados (qBittorrent / RSS)",
    rssBuilderDesc: "Crie URLs de feed RSS Torznab personalizados filtrados por uploader, categoria, ordem ou período sem alterar suas configurações do Prowlarr.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Nome de usuário opcional do uploader no EXT (ex.: PSA, QxR, MeGusta).",
    rssKeyword: "Palavra-chave (q)",
    rssKeywordHint: "Filtro de palavra opcional. Deixe em branco para seguir todos os envios.",
    rssCategory: "Categoria do Site (ext_cat)",
    rssCatAll: "Todas as Categorias",
    rssCatMovies: "Filmes (1)",
    rssCatTv: "TV (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Música (3)",
    rssCatGames: "Jogos (4)",
    rssCatApps: "Aplicativos (5)",
    rssCatBooks: "Livros (6)",
    rssCatOther: "Outros (8)",
    rssSort: "Ordenar Por (sort)",
    rssSortAge: "Data / Idade (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Tamanho (size)",
    rssSortFiles: "Arquivos (files)",
    rssSortComments: "Comentários (comments)",
    rssOrder: "Direção (order)",
    rssOrderDesc: "Decrescente (desc)",
    rssOrderAsc: "Crescente (asc)",
    rssAge: "Período (age)",
    rssAgeAny: "Qualquer Período",
    rssAge0: "Últimas 24 Horas (0)",
    rssAge1: "Últimos 3 Dias (1)",
    rssAge2: "Última Semana (2)",
    rssAge3: "Últimas 2 Semanas (3)",
    rssAge4: "Último Mês (4)",
    rssGeneratedUrl: "URL RSS Gerada",
    rssOpenXml: "Abrir XML",
    footer: "O EXT Torznab Proxy roda localmente. Mantenha esta página dentro da sua rede confiável."
  },
  fr: {
    subtitle: "Passerelle Torznab auto-hébergée pour les résultats EXT avec gestion de session FlareSolverr, préchauffage, cache et résolution magnet.",
    session: "Session",
    warm: "Warm",
    ready: "Prête",
    cold: "Froide",
    on: "Activé",
    off: "Désactivé",
    busy: "Occupé",
    idle: "Inactif",
    runningState: "EN COURS",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "FROID/CHALLENGE",
    errorState: "ERREUR",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Copier",
    copied: "Copié",
    copyFailed: "Échec",
    settingsSaved: "Paramètres enregistrés.",
    quickUrl: "URL",
    quickApiPath: "Chemin API",
    quickApiKey: "Clé API",
    searchCache: "Cache de recherche",
    magnetCache: "Cache magnet",
    idleSeconds: "Secondes d'inactivité",
    warmAge: "Âge du Warm",
    lastWarmRun: "Dernier Warm / Challenge",
    lastWarm: "Dernier Warm",
    siteAndFs: "Site et FlareSolverr",
    siteAndFsDesc: "URL principale du site, point de terminaison FlareSolverr, nom de session et clé API.",
    baseUrl: "URL de base",
    baseUrlHint: "Domaine EXT cible utilisé en interne par le proxy.",
    publicUrl: "URL publique",
    publicUrlHint: "Adresse accessible par Prowlarr. Laissez vide pour utiliser l'origine actuelle du navigateur.",
    fsHint: "Généralement http://flaresolverr:8191/v1 lorsque les deux conteneurs partagent un réseau Docker.",
    sessionName: "Nom de session",
    sessionNameHint: "Nom de la session persistante du navigateur dans FlareSolverr.",
    flaresolverrUrl: "URL FlareSolverr",
    apiKeyLabel: "Clé API",
    apiKeyHint: "Utilisée par Prowlarr Generic Torznab.",
    copyApiKey: "Copier la clé API",
    generateApiKey: "Générer une nouvelle clé API",
    apiKeyCopied: "Clé API copiée",
    apiKeyCopyFailed: "Échec de la copie de la clé API",
    apiKeyGenerated: "Une nouvelle clé API a été générée, enregistrée et copiée dans le presse-papiers. N'oubliez pas de la mettre à jour dans Prowlarr.",
    apiKeyRotateTitle: "Générer une nouvelle clé API ?",
    apiKeyRotateConfirm: "Une nouvelle clé API sera immédiatement enregistrée. Après ce changement, vous devrez mettre à jour le champ API Key dans Prowlarr. Continuer ?",
    ok: "OK",
    cancel: "Annuler",
    requestTimeout: "Délai d'expiration de requête (ms)",
    requestTimeoutHint: "Doit être supérieur à la durée du challenge Cloudflare.",
    withAdult: "Inclure les résultats adultes",
    withAdultHint: "Ajoute with_adult=1 aux requêtes de recherche.",
    stripSeason: "Normaliser les jetons saison/épisode",
    stripSeasonHint: "Normalise les recherches de type Season 2 / S2 / S02E4 en S02 ou S02E04.",
    enableImdbSearch: "Activer la recherche par IMDb ID (imdbid)",
    enableImdbSearchHint: "Annonce imdbid dans Torznab caps et active les recherches /browse/?imdb_id=tt... pour Sonarr et Radarr.",
    warmCache: "Warm et Cache",
    warmCacheDesc: "Maintient la session Cloudflare active et limite les requêtes répétées vers le site.",
    warmQuery: "Requête Warm",
    warmInterval: "Intervalle Warm (minutes)",
    coldThreshold: "Seuil froid (secondes)",
    searchTtl: "TTL de recherche (secondes)",
    magnetTtl: "TTL des magnets (minutes)",
    idleTimeout: "Délai d'inactivité (minutes)",
    maxSearch: "Éléments max. du cache de recherche",
    maxMagnet: "Éléments max. du cache magnet",
    warmEnabled: "Activer le minuteur warm interne",
    warmEnabledHint: "Le conteneur appelle périodiquement /warm de lui-même. Aucun cron externe n'est requis.",
    manualWarm: "Warm Manuel",
    clearCache: "Vider le Cache",
    autoRefresh: "Actualisation auto",
    secondsShort: "sec",
    running: "En cours...",
    warmOk: "Warm terminé",
    cacheClearOk: "Cache vidé",
    sessionReset: "Réinitialiser la Session",
    sessionResetOk: "Session réinitialisée",
    actionFailed: "Échec de l'action",
    save: "Enregistrer",
    rssBuilderTitle: "Générateur d'URL RSS et Flux Filtrés (qBittorrent / RSS)",
    rssBuilderDesc: "Créez des URL de flux RSS Torznab personnalisées filtrées par uploader, catégorie, tri ou période sans modifier vos paramètres Prowlarr.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Pseudo d'uploader EXT optionnel (ex. PSA, QxR, MeGusta).",
    rssKeyword: "Mot-clé (q)",
    rssKeywordHint: "Filtre de mot-clé optionnel. Laissez vide pour suivre tous les ajouts correspondants.",
    rssCategory: "Catégorie du Site (ext_cat)",
    rssCatAll: "Toutes les catégories",
    rssCatMovies: "Films (1)",
    rssCatTv: "TV (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Musique (3)",
    rssCatGames: "Jeux (4)",
    rssCatApps: "Applications (5)",
    rssCatBooks: "Livros / Livres (6)",
    rssCatOther: "Autres (8)",
    rssSort: "Trier Par (sort)",
    rssSortAge: "Date d'ajout / Âge (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Taille (size)",
    rssSortFiles: "Fichiers (files)",
    rssSortComments: "Commentaires (comments)",
    rssOrder: "Ordre (order)",
    rssOrderDesc: "Décroissant (desc)",
    rssOrderAsc: "Croissant (asc)",
    rssAge: "Période (age)",
    rssAgeAny: "Toute période",
    rssAge0: "Dernières 24 heures (0)",
    rssAge1: "3 derniers jours (1)",
    rssAge2: "Dernière semaine (2)",
    rssAge3: "2 dernières semaines (3)",
    rssAge4: "Dernier mois (4)",
    rssGeneratedUrl: "URL RSS Générée",
    rssOpenXml: "Ouvrir XML",
    footer: "EXT Torznab Proxy fonctionne localement. Gardez cette page au sein de votre réseau de confiance."
  },
  de: {
    subtitle: "Selbstgehostetes Torznab-Gateway für EXT-Ergebnisse mit FlareSolverr-Sitzungsverwaltung, Warm-Checks, Cache und Magnet-Auflösung.",
    session: "Sitzung",
    warm: "Warm",
    ready: "Bereit",
    cold: "Kalt",
    on: "An",
    off: "Aus",
    busy: "Beschäftigt",
    idle: "Leerlauf",
    runningState: "LÄUFT",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "KALT/CHALLENGE",
    errorState: "FEHLER",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Kopieren",
    copied: "Kopiert",
    copyFailed: "Fehler",
    settingsSaved: "Einstellungen gespeichert.",
    quickUrl: "URL",
    quickApiPath: "API-Pfad",
    quickApiKey: "API-Schlüssel",
    searchCache: "Such-Cache",
    magnetCache: "Magnet-Cache",
    idleSeconds: "Leerlauf (Sek.)",
    warmAge: "Warm-Alter",
    lastWarmRun: "Letzter Warm / Challenge",
    lastWarm: "Letzter Warm",
    siteAndFs: "Seite und FlareSolverr",
    siteAndFsDesc: "Haupt-URL der Seite, FlareSolverr-Endpunkt, Sitzungsname und API-Schlüssel.",
    baseUrl: "Basis-URL",
    baseUrlHint: "Ziel-EXT-Domain, die intern vom Proxy verwendet wird.",
    publicUrl: "Öffentliche URL",
    publicUrlHint: "Für Prowlarr erreichbare Adresse. Leer lassen, um die aktuelle Browser-Adresse zu nutzen.",
    fsHint: "Meist http://flaresolverr:8191/v1, wenn sich beide Container im selben Docker-Netzwerk befinden.",
    sessionName: "Sitzungsname",
    sessionNameHint: "Name der persistenten FlareSolverr-Browsersitzung.",
    flaresolverrUrl: "FlareSolverr-URL",
    apiKeyLabel: "API-Schlüssel",
    apiKeyHint: "Wird von Prowlarr Generic Torznab verwendet.",
    copyApiKey: "API-Schlüssel kopieren",
    generateApiKey: "Neuen API-Schlüssel erzeugen",
    apiKeyCopied: "API-Schlüssel kopiert",
    apiKeyCopyFailed: "API-Schlüssel konnte nicht kopiert werden",
    apiKeyGenerated: "Neuer API-Schlüssel wurde erzeugt, gespeichert und in die Zwischenablage kopiert. Vergessen Sie nicht, den Schlüssel auch in Prowlarr zu aktualisieren.",
    apiKeyRotateTitle: "Neuen API-Schlüssel erzeugen?",
    apiKeyRotateConfirm: "Ein neuer API-Schlüssel wird sofort in die Konfigurationsdatei geschrieben. Danach müssen Sie das Feld API Key in Prowlarr aktualisieren. Fortfahren?",
    ok: "OK",
    cancel: "Abbrechen",
    requestTimeout: "Anfrage-Timeout (ms)",
    requestTimeoutHint: "Muss höher als die Dauer der Cloudflare-Challenge sein.",
    withAdult: "Erwachsenen-Inhalte einbeziehen",
    withAdultHint: "Fügt Suchanfragen with_adult=1 hinzu.",
    stripSeason: "Staffel-/Episoden-Tokens normalisieren",
    stripSeasonHint: "Wandelt Suchanfragen wie Season 2 / S2 / S02E4 in S02 oder S02E04 um.",
    enableImdbSearch: "IMDb-ID-Suche aktivieren (imdbid)",
    enableImdbSearchHint: "Meldet imdbid in den Torznab-Caps und aktiviert /browse/?imdb_id=tt... Suchen für Sonarr und Radarr.",
    warmCache: "Warm und Cache",
    warmCacheDesc: "Hält die Cloudflare-Sitzung aktiv und reduziert wiederholte Seitenabfragen.",
    warmQuery: "Warm-Suchbegriff",
    warmInterval: "Warm-Intervall (Minuten)",
    coldThreshold: "Kalt-Schwellenwert (Sekunden)",
    searchTtl: "Such-Cache-TTL (Sekunden)",
    magnetTtl: "Magnet-Cache-TTL (Minuten)",
    idleTimeout: "Sitzungs-Timeout bei Inaktivität (Minuten)",
    maxSearch: "Max. Such-Cache-Einträge",
    maxMagnet: "Max. Magnet-Cache-Einträge",
    warmEnabled: "Internen Warm-Timer aktivieren",
    warmEnabledHint: "Der Container ruft regelmäßig selbst /warm auf. Kein externer Cron erforderlich.",
    manualWarm: "Manueller Warm",
    clearCache: "Cache leeren",
    autoRefresh: "Auto-Aktualisierung",
    secondsShort: "Sek",
    running: "Läuft...",
    warmOk: "Warm abgeschlossen",
    cacheClearOk: "Cache geleert",
    sessionReset: "Sitzung zurücksetzen",
    sessionResetOk: "Sitzung zurückgesetzt",
    actionFailed: "Aktion fehlgeschlagen",
    save: "Einstellungen speichern",
    rssBuilderTitle: "RSS- & Filter-Feed-URL-Generator (qBittorrent / RSS)",
    rssBuilderDesc: "Erstellen Sie benutzerdefinierte Torznab-RSS-Feed-URLs nach Uploader, Kategorie, Sortierung oder Zeitraum, ohne Ihre Prowlarr-Einstellungen zu ändern.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Optionaler EXT-Uploader-Benutzername (z. B. PSA, QxR, MeGusta).",
    rssKeyword: "Suchbegriff (q)",
    rssKeywordHint: "Optionaler Wortfilter. Leer lassen, um allen passenden Uploads zu folgen.",
    rssCategory: "Seiten-Kategorie (ext_cat)",
    rssCatAll: "Alle Kategorien",
    rssCatMovies: "Filme (1)",
    rssCatTv: "TV / Serien (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Musik (3)",
    rssCatGames: "Spiele (4)",
    rssCatApps: "Anwendungen (5)",
    rssCatBooks: "Bücher (6)",
    rssCatOther: "Sonstiges (8)",
    rssSort: "Sortieren nach (sort)",
    rssSortAge: "Datum / Alter (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Größe (size)",
    rssSortFiles: "Dateianzahl (files)",
    rssSortComments: "Kommentare (comments)",
    rssOrder: "Reihenfolge (order)",
    rssOrderDesc: "Absteigend (desc)",
    rssOrderAsc: "Aufsteigend (asc)",
    rssAge: "Zeitraum (age)",
    rssAgeAny: "Gesamter Zeitraum",
    rssAge0: "Letzte 24 Stunden (0)",
    rssAge1: "Letzte 3 Tage (1)",
    rssAge2: "Letzte Woche (2)",
    rssAge3: "Letzte 2 Wochen (3)",
    rssAge4: "Letzter Monat (4)",
    rssGeneratedUrl: "Generierte RSS-URL",
    rssOpenXml: "XML öffnen",
    footer: "EXT Torznab Proxy läuft lokal. Halten Sie diese Seite in Ihrem vertrauenswürdigen Netzwerk."
  },
  pl: {
    subtitle: "Samodzielna bramka Torznab dla wyników EXT z obsługą sesji FlareSolverr, podtrzymaniem sesji, pamięcią podręczną i rozwiązywaniem linków magnet.",
    session: "Sesja",
    warm: "Warm",
    ready: "Gotowa",
    cold: "Zimna",
    on: "Wł.",
    off: "Wył.",
    busy: "Zajęty",
    idle: "Bezczynny",
    runningState: "W TOKU",
    challengeState: "CHALLENGE",
    warmState: "WARM",
    coldChallengeState: "ZIMNA/CHALLENGE",
    errorState: "BŁĄD",
    prowlarrInfo: "Prowlarr Generic Torznab",
    caps: "Caps",
    copy: "Kopiuj",
    copied: "Skopiowano",
    copyFailed: "Błąd",
    settingsSaved: "Ustawienia zostały zapisane.",
    quickUrl: "URL",
    quickApiPath: "Ścieżka API",
    quickApiKey: "Klucz API",
    searchCache: "Cache wyszukiwania",
    magnetCache: "Cache magnet",
    idleSeconds: "Sekundy bezczynności",
    warmAge: "Wiek Warm",
    lastWarmRun: "Ostatni Warm / Challenge",
    lastWarm: "Ostatni Warm",
    siteAndFs: "Strona i FlareSolverr",
    siteAndFsDesc: "Główny adres strony, punkt końcowy FlareSolverr, nazwa sesji oraz klucz API.",
    baseUrl: "Bazowy URL",
    baseUrlHint: "Docelowa domena EXT używana wewnętrznie przez proxy.",
    publicUrl: "Publiczny URL",
    publicUrlHint: "Adres dostępny dla Prowlarr. Pozostaw puste, aby użyć bieżącego adresu przeglądarki.",
    fsHint: "Zazwyczaj http://flaresolverr:8191/v1, gdy oba kontenery współdzielą sieć Docker.",
    sessionName: "Nazwa sesji",
    sessionNameHint: "Nazwa trwałej sesji przeglądarki we FlareSolverr.",
    flaresolverrUrl: "URL FlareSolverr",
    apiKeyLabel: "Klucz API",
    apiKeyHint: "Używany przez indekser Prowlarr Generic Torznab.",
    copyApiKey: "Kopiuj klucz API",
    generateApiKey: "Wygeneruj nowy klucz API",
    apiKeyCopied: "Skopiowano klucz API",
    apiKeyCopyFailed: "Nie udało się skopiować klucza API",
    apiKeyGenerated: "Wygenerowano nowy klucz API, zapisano w konfiguracji i skopiowano do schowka. Nie zapomnij zaktualizować pola API Key w Prowlarr.",
    apiKeyRotateTitle: "Wygenerować nowy klucz API?",
    apiKeyRotateConfirm: "Nowy klucz API zostanie natychmiast zapisany w pliku konfiguracyjnym. Po tej zmianie musisz zaktualizować pole API Key w Prowlarr. Kontynuować?",
    ok: "OK",
    cancel: "Anuluj",
    requestTimeout: "Limit czasu żądania (ms)",
    requestTimeoutHint: "Musi być dłuższy niż czas trwania weryfikacji Cloudflare.",
    withAdult: "Uwzględniaj wyniki dla dorosłych (18+)",
    withAdultHint: "Dodaje with_adult=1 do zapytań wyszukiwania.",
    stripSeason: "Normalizuj oznaczenia sezonów/odcinków",
    stripSeasonHint: "Zamienia zapytania typu Season 2 / S2 / S02E4 na format S02 lub S02E04.",
    enableImdbSearch: "Włącz wyszukiwanie po IMDb ID (imdbid)",
    enableImdbSearchHint: "Ogłasza imdbid w Torznab caps i włącza wyszukiwanie /browse/?imdb_id=tt... dla Sonarr i Radarr.",
    warmCache: "Warm i Cache",
    warmCacheDesc: "Utrzymuje aktywną sesję Cloudflare i ogranicza powtarzające się zapytania do strony.",
    warmQuery: "Zapytanie Warm",
    warmInterval: "Interwał Warm (minuty)",
    coldThreshold: "Próg zimnego startu (sekundy)",
    searchTtl: "TTL cache wyszukiwania (sekundy)",
    magnetTtl: "TTL cache magnet (minuty)",
    idleTimeout: "Limit bezczynności sesji (minuty)",
    maxSearch: "Maks. wpisów w cache wyszukiwania",
    maxMagnet: "Maks. wpisów w cache magnet",
    warmEnabled: "Włącz wewnętrzny harmonogram warm",
    warmEnabledHint: "Kontener sam okresowo wywołuje /warm. Zewnętrzny cron nie jest wymagany.",
    manualWarm: "Ręczny Warm",
    clearCache: "Wyczyść Cache",
    autoRefresh: "Auto-odświeżanie",
    secondsShort: "sek",
    running: "Wykonywanie...",
    warmOk: "Warm zakończony",
    cacheClearOk: "Wyczyść cache zakończone",
    sessionReset: "Resetuj Sesję",
    sessionResetOk: "Sesja zresetowana",
    actionFailed: "Operacja nie powiodła się",
    save: "Zapisz Ustawienia",
    rssBuilderTitle: "Generator URL Kanałów RSS i Filtrów (qBittorrent / RSS)",
    rssBuilderDesc: "Twórz własne linki RSS Torznab filtrowane według uploadera, kategorii, sortowania lub wieku bez zmiany głównych ustawień Prowlarr.",
    rssUserNick: "Uploader (user_nick)",
    rssUserNickHint: "Opcjonalny nick uploadera na EXT (np. PSA, QxR, MeGusta).",
    rssKeyword: "Słowo kluczowe (q)",
    rssKeywordHint: "Opcjonalny filtr tekstowy. Pozostaw puste, aby śledzić wszystkie pasujące wstawki.",
    rssCategory: "Kategoria Strony (ext_cat)",
    rssCatAll: "Wszystkie kategorie",
    rssCatMovies: "Filmy (1)",
    rssCatTv: "TV / Seriale (2)",
    rssCatAnime: "Anime (7)",
    rssCatMusic: "Muzyka (3)",
    rssCatGames: "Gry (4)",
    rssCatApps: "Aplikacje (5)",
    rssCatBooks: "Książki (6)",
    rssCatOther: "Inne (8)",
    rssSort: "Sortuj według (sort)",
    rssSortAge: "Data dodania / Wiek (age)",
    rssSortSeed: "Seeders (seed)",
    rssSortLeech: "Leechers (leech)",
    rssSortSize: "Rozmiar (size)",
    rssSortFiles: "Liczba plików (files)",
    rssSortComments: "Komentarze (comments)",
    rssOrder: "Kolejność (order)",
    rssOrderDesc: "Malejąco (desc)",
    rssOrderAsc: "Rosnąco (asc)",
    rssAge: "Przedział czasu (age)",
    rssAgeAny: "Dowolny czas",
    rssAge0: "Ostatnie 24 godziny (0)",
    rssAge1: "Ostatnie 3 dni (1)",
    rssAge2: "Ostatni tydzień (2)",
    rssAge3: "Ostatnie 2 tygodnie (3)",
    rssAge4: "Ostatni miesiąc (4)",
    rssGeneratedUrl: "Wygenerowany URL RSS",
    rssOpenXml: "Otwórz XML",
    footer: "EXT Torznab Proxy działa lokalnie. Udostępniaj tę stronę wyłącznie w zaufanej sieci."
  }
};

function resolveUiLang(preferred) {
  const candidates = Array.isArray(preferred)
    ? preferred
    : String(preferred || "")
        .split(",")
        .map(s => s.split(";")[0].trim())
        .filter(Boolean);

  for (const raw of candidates) {
    const code = String(raw || "").trim().toLowerCase().split(/[-_]/)[0];
    if (code && SUPPORTED_UI_LANGS.includes(code)) {
      return code;
    }
  }

  return "en";
}

function settingsHtml(message = "") {
  const c = config;

  const publicUrlValue = c.publicUrl || "";
  const apiKey = c.apiKey || "";
  const currentWarmSeconds = getCurrentWarmSeconds();
  const currentWarmState = getCurrentWarmState();
  const lastWarmAgeSeconds = lastWarm && lastWarm.ok && lastWarm.at
    ? Math.max(0, Math.floor((Date.now() - new Date(lastWarm.at).getTime()) / 1000))
    : null;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>EXT Torznab Proxy</title>
  <style>
    :root {
      --bg: #0f172a;
      --bg-soft: #111827;
      --card: rgba(31, 41, 55, 0.92);
      --card-2: rgba(17, 24, 39, 0.88);
      --border: rgba(148, 163, 184, 0.22);
      --border-strong: rgba(148, 163, 184, 0.38);
      --text: #e5e7eb;
      --muted: #9ca3af;
      --muted-2: #6b7280;
      --primary: #3b82f6;
      --primary-2: #60a5fa;
      --success: #22c55e;
      --warning: #f59e0b;
      --danger: #ef4444;
      --input: #0b1220;
      --shadow: 0 24px 80px rgba(0,0,0,.34);
      --radius: 18px;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      min-height: 100vh;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
      color: var(--text);
      background:
        radial-gradient(circle at top left, rgba(59,130,246,.20), transparent 34rem),
        radial-gradient(circle at top right, rgba(34,197,94,.13), transparent 32rem),
        linear-gradient(180deg, #0b1020 0%, var(--bg) 52%, #080d19 100%);
    }

    a { color: var(--primary-2); text-decoration: none; }
    a:hover { text-decoration: underline; }

    .page {
      width: min(1180px, calc(100% - 32px));
      margin: 0 auto;
      padding: 28px 0 48px;
    }

    .hero {
      display: grid;
      grid-template-columns: 1.2fr .8fr;
      gap: 18px;
      align-items: stretch;
      margin-bottom: 18px;
    }

    .title-card, .quick-card, .section {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      backdrop-filter: blur(12px);
    }

    .title-card {
      padding: 26px;
      position: relative;
      overflow: hidden;
    }

    .title-card:after {
      content: "";
      position: absolute;
      inset: auto -80px -110px auto;
      width: 260px;
      height: 260px;
      border-radius: 999px;
      background: rgba(59,130,246,.18);
      filter: blur(8px);
    }

    h1 {
      margin: 0;
      font-size: clamp(30px, 4vw, 46px);
      letter-spacing: -0.04em;
      line-height: 1;
    }

    .subtitle {
      margin: 14px 0 0;
      max-width: 720px;
      color: var(--muted);
      font-size: 15px;
      line-height: 1.55;
    }

    .badge-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 18px;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      background: rgba(15,23,42,.62);
      color: var(--muted);
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--success);
      box-shadow: 0 0 0 4px rgba(34,197,94,.12);
    }

    .dot.off { background: var(--muted-2); box-shadow: none; }
    .dot.warn { background: var(--warning); box-shadow: 0 0 0 4px rgba(245,158,11,.13); }

    .quick-card {
      padding: 20px;
    }

    .quick-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }

    .quick-title h2, .section h2 {
      margin: 0;
      font-size: 18px;
      letter-spacing: -0.02em;
    }

    .copy-grid {
      display: grid;
      gap: 10px;
    }

    .copy-line {
      display: grid;
      grid-template-columns: 92px 1fr auto;
      gap: 10px;
      align-items: center;
      padding: 10px;
      border-radius: 12px;
      background: rgba(15,23,42,.62);
      border: 1px solid rgba(148,163,184,.14);
    }

    .copy-label {
      color: var(--muted);
      font-weight: 700;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: .04em;
    }

    code {
      display: inline-block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      background: #030712;
      color: #dbeafe;
      border: 1px solid rgba(96,165,250,.18);
      padding: 7px 9px;
      border-radius: 9px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 38px;
      padding: 0 14px;
      border: 0;
      border-radius: 12px;
      background: var(--primary);
      color: white;
      font-weight: 800;
      cursor: pointer;
      text-decoration: none;
      box-shadow: 0 8px 18px rgba(59,130,246,.24);
    }

    .btn:hover { background: #2563eb; text-decoration: none; }
    .btn.secondary {
      background: rgba(148,163,184,.14);
      color: var(--text);
      box-shadow: none;
      border: 1px solid var(--border);
    }
    .btn.secondary:hover { background: rgba(148,163,184,.22); }

    .btn.ghost {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
      box-shadow: none;
    }

    .btn.small {
      min-height: 32px;
      padding: 0 10px;
      border-radius: 10px;
      font-size: 12px;
    }

    .msg {
      margin: 0 0 18px;
      padding: 13px 15px;
      border-radius: 14px;
      border: 1px solid rgba(34,197,94,.35);
      background: rgba(34,197,94,.12);
      color: #bbf7d0;
      font-weight: 700;
    }

    .status-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 12px;
      margin: 18px 0;
    }

    .stat {
      padding: 14px;
      background: rgba(17,24,39,.72);
      border: 1px solid rgba(148,163,184,.16);
      border-radius: 14px;
    }

    .stat span {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: .04em;
    }

    .stat strong {
      display: block;
      margin-top: 7px;
      font-size: 18px;
      letter-spacing: -0.02em;
    }

    form {
      display: grid;
      gap: 18px;
    }

    .section {
      padding: 20px;
    }

    .section-head {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }

    .section-desc {
      margin: 6px 0 0;
      color: var(--muted);
      line-height: 1.5;
      font-size: 13px;
    }

    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }

    .field {
      display: grid;
      gap: 7px;
    }

    label {
      color: #f3f4f6;
      font-size: 13px;
      font-weight: 800;
    }

    .hint {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.45;
    }

    input[type=text],
    input[type=number],
    input[type=password],
    select {
      width: 100%;
      min-height: 42px;
      border-radius: 12px;
      border: 1px solid var(--border-strong);
      background: var(--input);
      color: var(--text);
      padding: 10px 12px;
      outline: none;
      font: inherit;
    }

    select {
      cursor: pointer;
      appearance: none;
      background-image:
        linear-gradient(45deg, transparent 50%, var(--muted) 50%),
        linear-gradient(135deg, var(--muted) 50%, transparent 50%);
      background-position:
        calc(100% - 18px) 18px,
        calc(100% - 12px) 18px;
      background-size: 6px 6px, 6px 6px;
      background-repeat: no-repeat;
      padding-right: 36px;
    }

    input:focus,
    select:focus {
      border-color: rgba(96,165,250,.85);
      box-shadow: 0 0 0 4px rgba(59,130,246,.14);
    }

    .api-key-row {
      display: grid;
      grid-template-columns: 1fr 46px 46px;
      gap: 8px;
      align-items: center;
    }

    .api-key-row input {
      min-width: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      letter-spacing: .01em;
    }

    .icon-btn {
      width: 46px;
      min-height: 42px;
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      background: rgba(148,163,184,.14);
      color: var(--text);
      font-size: 20px;
      font-weight: 900;
      cursor: pointer;
      line-height: 1;
    }

    .icon-btn:hover {
      background: rgba(148,163,184,.24);
    }

    .icon-btn.danger {
      background: rgba(239,68,68,.88);
      border-color: rgba(239,68,68,.95);
      color: white;
    }

    .icon-btn.danger:hover {
      background: rgba(220,38,38,.98);
    }

    .confirm-overlay {
      position: fixed;
      inset: 0;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(2, 6, 23, .72);
      backdrop-filter: blur(8px);
    }

    .confirm-overlay[hidden] {
      display: none;
    }

    .confirm-box {
      width: min(560px, 100%);
      border: 1px solid var(--border-strong);
      border-radius: 18px;
      background: #111827;
      box-shadow: var(--shadow);
      padding: 20px;
    }

    .confirm-box h3 {
      margin: 0 0 10px;
      font-size: 20px;
      letter-spacing: -0.02em;
    }

    .confirm-box p {
      margin: 0;
      color: var(--muted);
      line-height: 1.55;
      font-size: 14px;
    }

    .confirm-actions {
      display: flex;
      justify-content: flex-end;
      gap: 10px;
      margin-top: 18px;
    }

    .check-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
      margin-top: 14px;
    }

    .check {
      display: flex;
      gap: 10px;
      align-items: flex-start;
      padding: 13px;
      border: 1px solid rgba(148,163,184,.18);
      background: rgba(15,23,42,.55);
      border-radius: 14px;
    }

    .check input { margin-top: 2px; transform: scale(1.15); }
    .check label { display: block; }
    .check small { display: block; color: var(--muted); margin-top: 4px; line-height: 1.45; }

    .actions {
      position: sticky;
      bottom: 0;
      z-index: 5;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      justify-content: flex-end;
      padding: 14px 0 0;
      background: linear-gradient(180deg, transparent, rgba(15,23,42,.92) 24%);
      backdrop-filter: blur(8px);
    }

    .footer-note {
      margin-top: 14px;
      color: var(--muted-2);
      font-size: 12px;
      text-align: center;
    }

    .refresh-box {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-height: 38px;
      padding: 0 12px;
      border: 1px solid var(--border);
      border-radius: 12px;
      background: rgba(15,23,42,.62);
      color: var(--muted);
      font-size: 13px;
      font-weight: 800;
    }

    .refresh-toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      margin: 0;
      color: var(--muted);
      font-size: 13px;
      white-space: nowrap;
    }

    .refresh-toggle input {
      transform: scale(1.08);
    }

    .refresh-input {
      width: 72px !important;
      min-height: 30px !important;
      padding: 5px 8px !important;
      border-radius: 9px !important;
      text-align: center;
    }

    .refresh-unit {
      color: var(--muted-2);
      font-size: 12px;
      font-weight: 800;
    }

    .toast {
      margin-top: 12px;
      padding: 12px 14px;
      border-radius: 14px;
      border: 1px solid rgba(96,165,250,.30);
      background: rgba(59,130,246,.12);
      color: #bfdbfe;
      font-size: 13px;
      font-weight: 800;
      line-height: 1.45;
    }

    .toast.ok {
      border-color: rgba(34,197,94,.35);
      background: rgba(34,197,94,.12);
      color: #bbf7d0;
    }

    .toast.err {
      border-color: rgba(239,68,68,.35);
      background: rgba(239,68,68,.12);
      color: #fecaca;
    }

    @media (max-width: 900px) {
      .hero, .grid, .status-grid, .check-row { grid-template-columns: 1fr; }
      .copy-line { grid-template-columns: 1fr; }
      .actions { justify-content: stretch; }
      .actions .btn { flex: 1; }
      .refresh-box { width: 100%; justify-content: space-between; }
      .api-key-row { grid-template-columns: 1fr 42px 42px; }
      .icon-btn { width: 42px; }
    }
  </style>
</head>
<body>
<div class="page">
  <div class="hero">
    <div class="title-card">
      <h1>EXT Torznab Proxy</h1>
      <p class="subtitle" data-i18n="subtitle">A self-hosted Torznab gateway for EXT results with FlareSolverr session handling, warm checks, cache and magnet resolving.</p>
      <div class="badge-row">
        <span class="badge"><span id="sessionDot" class="dot ${sessionReady ? "" : "off"}"></span><span id="sessionStatus">Session: ${sessionReady ? "Ready" : "Cold"}</span></span>
        <span class="badge"><span id="warmDot" class="dot ${currentWarm ? "warn" : (config.warmEnabled ? "" : "off")}"></span><span id="warmStatus">Warm: ${htmlEscape(getWarmBadgeText())}</span></span>
        <span class="badge"><span id="fsDot" class="dot ${fsBusy ? "warn" : ""}"></span><span id="fsStatus">FlareSolverr: ${fsBusy ? "Busy" : "Idle"}</span></span>
      </div>
    </div>

    <div class="quick-card">
      <div class="quick-title">
        <h2 data-i18n="prowlarrInfo">Prowlarr Generic Torznab</h2>
        <a class="btn small secondary" href="/api?t=caps" target="_blank" data-i18n="caps">Caps</a>
      </div>
      <div class="copy-grid">
        <div class="copy-line">
          <div class="copy-label" data-i18n="quickUrl">URL</div>
          <code id="torznabUrl">${htmlEscape(publicUrlValue)}</code>
          <button type="button" class="btn small ghost" data-copy="torznabUrl" data-i18n="copy">Copy</button>
        </div>
        <div class="copy-line">
          <div class="copy-label" data-i18n="quickApiPath">API Path</div>
          <code id="apiPath">/api</code>
          <button type="button" class="btn small ghost" data-copy="apiPath" data-i18n="copy">Copy</button>
        </div>
        <div class="copy-line">
          <div class="copy-label" data-i18n="quickApiKey">API Key</div>
          <code id="apiKey">${htmlEscape(apiKey)}</code>
          <button type="button" class="btn small ghost" data-copy="apiKey" data-i18n="copy">Copy</button>
        </div>
      </div>
    </div>
  </div>

  ${message ? `<p class="msg"${message === "Settings saved." ? ' data-i18n="settingsSaved"' : ""}>${htmlEscape(message)}</p>` : ""}

  <div class="status-grid">
    <div class="stat"><span data-i18n="searchCache">Search Cache</span><strong id="searchCacheVal">${searchCache.size}</strong></div>
    <div class="stat"><span data-i18n="magnetCache">Magnet Cache</span><strong id="magnetCacheVal">${magnetCache.size}</strong></div>
    <div class="stat"><span data-i18n="idleSeconds">Idle Seconds</span><strong id="idleSecondsVal">${Math.floor((Date.now() - lastUsed) / 1000)}</strong></div>
    <div class="stat"><span data-i18n="warmAge">Warm Age</span><strong id="warmAgeVal">${htmlEscape(getWarmAgeView())}</strong></div>
    <div class="stat"><span data-i18n="lastWarmRun">Last Warm / Challenge</span><strong id="lastWarmRunVal">${htmlEscape(getLastWarmRunView())}</strong></div>
  </div>

  <form method="post" action="/settings">
    <div class="section">
      <div class="section-head">
        <div>
          <h2 data-i18n="siteAndFs">Site and FlareSolverr</h2>
          <p class="section-desc" data-i18n="siteAndFsDesc">Main site URL, FlareSolverr endpoint, session name and API identity.</p>
        </div>
      </div>

      <div class="grid">
        <div class="field">
          <label data-i18n="baseUrl">Base URL</label>
          <select name="baseUrl">
            <option value="https://extranet.torrentbay.st" ${normalizeBaseUrl(c.baseUrl) === "https://extranet.torrentbay.st" ? "selected" : ""}>https://extranet.torrentbay.st</option>
            <option value="https://ext.to" ${normalizeBaseUrl(c.baseUrl) === "https://ext.to" ? "selected" : ""}>https://ext.to</option>
          </select>
          <div class="hint" data-i18n="baseUrlHint">Target EXT site domain used internally by the proxy.</div>
        </div>

        <div class="field">
          <label data-i18n="publicUrl">Public URL</label>
          <input type="text" name="publicUrl" placeholder="http://192.168.2.1:8998" value="${htmlEscape(c.publicUrl)}">
          <div class="hint" data-i18n="publicUrlHint">Address Prowlarr can reach. Leave empty to use browser origin on this page.</div>
        </div>

        <div class="field">
          <label data-i18n="flaresolverrUrl">FlareSolverr URL</label>
          <input type="text" name="flaresolverrUrl" value="${htmlEscape(c.flaresolverrUrl)}">
          <div class="hint" data-i18n="fsHint">Usually http://flaresolverr:8191/v1 when both containers share a Docker network.</div>
        </div>

        <div class="field">
          <label data-i18n="sessionName">Session Name</label>
          <input type="text" name="sessionName" value="${htmlEscape(c.sessionName)}">
          <div class="hint" data-i18n="sessionNameHint">Persistent FlareSolverr browser session name.</div>
        </div>

        <div class="field">
          <label data-i18n="apiKeyLabel">API Key</label>
          <div class="api-key-row">
            <input id="apiKeyInput" type="text" name="apiKey" value="${htmlEscape(c.apiKey)}" autocomplete="off" spellcheck="false">
            <button class="icon-btn" type="button" onclick="copyApiKeyFromInput(this)" title="Copy API Key" data-i18n-title="copyApiKey" aria-label="Copy API Key">⧉</button>
            <button class="icon-btn danger" type="button" onclick="regenerateApiKey(this)" title="Generate new API Key" data-i18n-title="generateApiKey" aria-label="Generate new API Key">↻</button>
          </div>
          <div class="hint" data-i18n="apiKeyHint">Used by Prowlarr Generic Torznab.</div>
        </div>

        <div class="field">
          <label data-i18n="requestTimeout">Request Timeout Ms</label>
          <input type="number" name="requestTimeoutMs" value="${htmlEscape(c.requestTimeoutMs)}">
          <div class="hint" data-i18n="requestTimeoutHint">Must be higher than Cloudflare challenge duration.</div>
        </div>
      </div>

      <div class="check-row">
        <div class="check">
          <input id="withAdult" type="checkbox" name="withAdult" ${c.withAdult ? "checked" : ""}>
          <div>
            <label for="withAdult" data-i18n="withAdult">Include adult results</label>
            <small data-i18n="withAdultHint">Adds with_adult=1 to browse requests.</small>
          </div>
        </div>
        <div class="check">
          <input id="stripSeason" type="checkbox" name="stripSeasonFromSearch" ${c.stripSeasonFromSearch ? "checked" : ""}>
          <div>
            <label for="stripSeason" data-i18n="stripSeason">Normalize season/episode tokens</label>
            <small data-i18n="stripSeasonHint">Normalizes Season 2 / S2 / S02E4 style searches into S02 or S02E04.</small>
          </div>
        </div>
        <div class="check">
          <input id="enableImdbSearch" type="checkbox" name="enableImdbSearch" ${c.enableImdbSearch !== false ? "checked" : ""}>
          <div>
            <label for="enableImdbSearch" data-i18n="enableImdbSearch">Enable IMDb ID search (imdbid)</label>
            <small data-i18n="enableImdbSearchHint">Advertises imdbid in Torznab caps and enables /browse/?imdb_id=tt... searches for Sonarr and Radarr.</small>
          </div>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <div>
          <h2 data-i18n="warmCache">Warm and Cache</h2>
          <p class="section-desc" data-i18n="warmCacheDesc">Keeps the Cloudflare session warm and limits repeated site requests.</p>
        </div>
      </div>

      <div class="grid">
        <div class="field">
          <label data-i18n="warmQuery">Warm Query</label>
          <input type="text" name="warmQuery" value="${htmlEscape(c.warmQuery)}">
        </div>

        <div class="field">
          <label data-i18n="warmInterval">Warm Interval Minutes</label>
          <input type="number" name="warmIntervalMinutes" value="${htmlEscape(c.warmIntervalMinutes)}">
        </div>

        <div class="field">
          <label data-i18n="coldThreshold">Cold Threshold Seconds</label>
          <input type="number" name="coldThresholdSeconds" value="${htmlEscape(c.coldThresholdSeconds)}">
        </div>

        <div class="field">
          <label data-i18n="searchTtl">Search TTL Seconds</label>
          <input type="number" name="searchTtlSeconds" value="${htmlEscape(c.searchTtlSeconds)}">
        </div>

        <div class="field">
          <label data-i18n="magnetTtl">Magnet TTL Minutes</label>
          <input type="number" name="magnetTtlMinutes" value="${htmlEscape(c.magnetTtlMinutes)}">
        </div>

        <div class="field">
          <label data-i18n="idleTimeout">Idle Timeout Minutes</label>
          <input type="number" name="idleTimeoutMinutes" value="${htmlEscape(c.idleTimeoutMinutes)}">
        </div>

        <div class="field">
          <label data-i18n="maxSearch">Max Search Cache Items</label>
          <input type="number" name="maxSearchCacheItems" value="${htmlEscape(c.maxSearchCacheItems)}">
        </div>

        <div class="field">
          <label data-i18n="maxMagnet">Max Magnet Cache Items</label>
          <input type="number" name="maxMagnetCacheItems" value="${htmlEscape(c.maxMagnetCacheItems)}">
        </div>
      </div>

      <div class="check-row">
        <div class="check">
          <input id="warmEnabled" type="checkbox" name="warmEnabled" ${c.warmEnabled ? "checked" : ""}>
          <div>
            <label for="warmEnabled" data-i18n="warmEnabled">Enable internal warm timer</label>
            <small data-i18n="warmEnabledHint">The container periodically calls /warm by itself. No external cron is required for this container.</small>
          </div>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <div>
          <h2 data-i18n="rssBuilderTitle">RSS &amp; Filtered Feed URL Builder (qBittorrent / RSS)</h2>
          <p class="section-desc" data-i18n="rssBuilderDesc">Build custom Torznab RSS feed URLs filtered by uploader, category, sort order or age without changing your global Prowlarr settings.</p>
        </div>
        <a id="rssFeedOpen" class="btn small secondary" href="/api?t=search" target="_blank" data-i18n="rssOpenXml">Open XML</a>
      </div>

      <div class="grid">
        <div class="field">
          <label for="rssUserNick" data-i18n="rssUserNick">Uploader (user_nick)</label>
          <input id="rssUserNick" type="text" placeholder="PSA, QxR, MeGusta..." autocomplete="off" spellcheck="false">
          <div class="hint" data-i18n="rssUserNickHint">Optional EXT uploader nickname (e.g. PSA, QxR, MeGusta).</div>
        </div>

        <div class="field">
          <label for="rssKeyword" data-i18n="rssKeyword">Keyword (q)</label>
          <input id="rssKeyword" type="text" placeholder="1080p, HEVC, S01..." autocomplete="off">
          <div class="hint" data-i18n="rssKeywordHint">Optional keyword filter. Leave empty to follow all uploads matching the filters.</div>
        </div>

        <div class="field">
          <label for="rssExtCat" data-i18n="rssCategory">Site Category (ext_cat)</label>
          <select id="rssExtCat">
            <option value="" data-i18n="rssCatAll">All Categories</option>
            <option value="1" data-i18n="rssCatMovies">Movies (1)</option>
            <option value="2" data-i18n="rssCatTv">TV (2)</option>
            <option value="7" data-i18n="rssCatAnime">Anime (7)</option>
            <option value="3" data-i18n="rssCatMusic">Music (3)</option>
            <option value="4" data-i18n="rssCatGames">Games (4)</option>
            <option value="5" data-i18n="rssCatApps">Applications (5)</option>
            <option value="6" data-i18n="rssCatBooks">Books (6)</option>
            <option value="8" data-i18n="rssCatOther">Other (8)</option>
          </select>
        </div>

        <div class="field">
          <label for="rssAge" data-i18n="rssAge">Time Range (age)</label>
          <select id="rssAge">
            <option value="" data-i18n="rssAgeAny">Any Time</option>
            <option value="0" data-i18n="rssAge0">Last 24 Hours (0)</option>
            <option value="1" data-i18n="rssAge1">Last 3 Days (1)</option>
            <option value="2" data-i18n="rssAge2">Last Week (2)</option>
            <option value="3" data-i18n="rssAge3">Last 2 Weeks (3)</option>
            <option value="4" data-i18n="rssAge4">Last Month (4)</option>
          </select>
        </div>

        <div class="field">
          <label for="rssSort" data-i18n="rssSort">Sort By (sort)</label>
          <select id="rssSort">
            <option value="age" selected data-i18n="rssSortAge">Upload Date / Age (age)</option>
            <option value="seed" data-i18n="rssSortSeed">Seeders (seed)</option>
            <option value="leech" data-i18n="rssSortLeech">Leechers (leech)</option>
            <option value="size" data-i18n="rssSortSize">Size (size)</option>
            <option value="files" data-i18n="rssSortFiles">File Count (files)</option>
            <option value="comments" data-i18n="rssSortComments">Comments (comments)</option>
          </select>
        </div>

        <div class="field">
          <label for="rssOrder" data-i18n="rssOrder">Sort Order (order)</label>
          <select id="rssOrder">
            <option value="desc" selected data-i18n="rssOrderDesc">Descending (desc)</option>
            <option value="asc" data-i18n="rssOrderAsc">Ascending (asc)</option>
          </select>
        </div>
      </div>

      <div class="copy-grid" style="margin-top:16px">
        <div class="copy-line">
          <div class="copy-label" data-i18n="rssGeneratedUrl">Generated RSS URL</div>
          <code id="rssFeedUrl"></code>
          <button type="button" class="btn small ghost" data-copy="rssFeedUrl" data-i18n="copy">Copy</button>
        </div>
      </div>
    </div>

    <div class="actions">
      <div class="refresh-box">
        <label class="refresh-toggle">
          <input id="autoRefreshEnabled" type="checkbox">
          <span data-i18n="autoRefresh">Auto refresh</span>
        </label>
        <input id="autoRefreshSeconds" class="refresh-input" type="number" min="3" max="3600" value="10">
        <span class="refresh-unit" data-i18n="secondsShort">sec</span>
      </div>

      <button class="btn secondary" type="button" id="manualWarmBtn" onclick="manualWarmAction(this)" data-i18n="manualWarm">Manual Warm</button>
      <button class="btn secondary" type="button" id="clearCacheBtn" onclick="clearCacheAction(this)" data-i18n="clearCache">Clear Cache</button>
      <button class="btn secondary" type="button" id="sessionResetBtn" onclick="sessionResetAction(this)" data-i18n="sessionReset">Session Reset</button>
      <button class="btn" type="submit" data-i18n="save">Save Settings</button>
    </div>

    <div id="actionToast" class="toast" hidden></div>
  </form>

  <p class="footer-note" data-i18n="footer">EXT Torznab Proxy runs locally. Keep this page inside your trusted network.</p>
</div>

<div id="apiKeyConfirmOverlay" class="confirm-overlay" hidden>
  <div class="confirm-box" role="dialog" aria-modal="true" aria-labelledby="apiKeyConfirmTitle">
    <h3 id="apiKeyConfirmTitle" data-i18n="apiKeyRotateTitle">Generate new API key?</h3>
    <p data-i18n="apiKeyRotateConfirm">A new API key will be written immediately. You must update the API Key field in Prowlarr after this change. Continue?</p>
    <div class="confirm-actions">
      <button class="btn secondary" type="button" id="apiKeyConfirmCancel" data-i18n="cancel">Cancel</button>
      <button class="btn" type="button" id="apiKeyConfirmOk" data-i18n="ok">OK</button>
    </div>
  </div>
</div>

<script>
(function () {
  var i18n = ${JSON.stringify(UI_I18N)};
  var supportedLangs = ${JSON.stringify(SUPPORTED_UI_LANGS)};
  var en = i18n.en;

  if (window.location.search.indexOf("saved=1") >= 0) {
    window.history.replaceState(null, "", "/");
  }

  function detectBrowserLang() {
    var list = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || "en"];

    for (var i = 0; i < list.length; i++) {
      var code = String(list[i] || "").trim().toLowerCase().split(/[-_]/)[0];
      if (code && supportedLangs.indexOf(code) >= 0) {
        return code;
      }
    }

    return "en";
  }

  var langCode = detectBrowserLang();
  var dict = i18n[langCode] || en;

  document.documentElement.lang = langCode;

  var initialStatus = {
    sessionReady: ${sessionReady ? "true" : "false"},
    fsBusy: ${fsBusy ? "true" : "false"},
    warmEnabled: ${config.warmEnabled ? "true" : "false"},
    currentWarmSeconds: ${currentWarmSeconds === null ? "null" : String(currentWarmSeconds)},
    currentWarmState: ${JSON.stringify(currentWarmState)},
    warmAgeSeconds: ${lastWarmAgeSeconds === null ? "null" : String(lastWarmAgeSeconds)},
    lastWarmDurationSeconds: ${lastWarm ? Number(lastWarm.durationSeconds || 0) : "null"},
    lastWarmDurationMs: ${lastWarm ? Number(lastWarm.durationMs || 0) : "null"},
    lastWarmState: ${JSON.stringify(lastWarm ? lastWarm.state : null)}
  };

  document.querySelectorAll("[data-i18n]").forEach(function (el) {
    var key = el.getAttribute("data-i18n");
    el.textContent = dict[key] || en[key] || el.textContent;
  });

  document.querySelectorAll("[data-i18n-title]").forEach(function (el) {
    var key = el.getAttribute("data-i18n-title");
    el.title = dict[key] || en[key] || el.title;
    el.setAttribute("aria-label", el.title);
  });

  function stateText(state) {
    if (state === "WARM") return dict.warmState || "WARM";
    if (state === "COLD_OR_CHALLENGE") return dict.coldChallengeState || "COLD/CHALLENGE";
    if (state === "ERROR") return dict.errorState || "ERROR";
    if (state === "RUNNING") return dict.runningState || "RUNNING";
    if (state === "CHALLENGE") return dict.challengeState || "CHALLENGE";
    return state || "—";
  }

  function durationText(seconds, ms) {
    seconds = Number(seconds || 0);
    ms = Number(ms || 0);
    if (seconds < 1 && ms > 0) return ms + "ms";
    return seconds + "s";
  }

  function setText(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function applyInitialStatus() {
    setText("sessionStatus", (dict.session || "Session") + ": " + (initialStatus.sessionReady ? (dict.ready || "Ready") : (dict.cold || "Cold")));

    if (initialStatus.currentWarmSeconds !== null) {
      var warmRunState = initialStatus.currentWarmState === "CHALLENGE" ? (dict.challengeState || "CHALLENGE") : (dict.runningState || "RUNNING");
      setText("warmStatus", (dict.warm || "Warm") + ": " + warmRunState + " " + initialStatus.currentWarmSeconds + "s");
    } else {
      setText("warmStatus", (dict.warm || "Warm") + ": " + (initialStatus.warmEnabled ? (dict.on || "On") : (dict.off || "Off")));
    }

    setText("fsStatus", "FlareSolverr: " + (initialStatus.fsBusy ? (dict.busy || "Busy") : (dict.idle || "Idle")));

    if (initialStatus.currentWarmSeconds !== null) {
      var currentStateText = initialStatus.currentWarmState === "CHALLENGE" ? (dict.challengeState || "CHALLENGE") : (dict.runningState || "RUNNING");
      setText("warmAgeVal", initialStatus.currentWarmSeconds + "s " + currentStateText);
      setText("lastWarmRunVal", initialStatus.currentWarmSeconds + "s " + currentStateText);
    } else {
      setText("warmAgeVal", initialStatus.warmAgeSeconds === null ? "—" : initialStatus.warmAgeSeconds + "s " + (dict.warmState || "WARM"));
      setText("lastWarmRunVal", initialStatus.lastWarmState ? durationText(initialStatus.lastWarmDurationSeconds, initialStatus.lastWarmDurationMs) + " " + stateText(initialStatus.lastWarmState) : "—");
    }
  }

  applyInitialStatus();

  var torznabUrl = document.getElementById("torznabUrl");
  if (torznabUrl && !torznabUrl.textContent.trim()) {
    torznabUrl.textContent = window.location.origin;
  }

  function updateRssBuilderUrl() {
    var base = (torznabUrl && torznabUrl.textContent.trim()) || window.location.origin;
    while (base.slice(-1) === "/") {
      base = base.slice(0, -1);
    }

    var userNickEl = document.getElementById("rssUserNick");
    var keywordEl = document.getElementById("rssKeyword");
    var extCatEl = document.getElementById("rssExtCat");
    var ageEl = document.getElementById("rssAge");
    var sortEl = document.getElementById("rssSort");
    var orderEl = document.getElementById("rssOrder");
    var apiKeyEl = document.getElementById("apiKeyInput");
    var feedUrlEl = document.getElementById("rssFeedUrl");
    var feedOpenEl = document.getElementById("rssFeedOpen");

    if (!feedUrlEl) return;

    var params = ["t=search"];
    var qVal = keywordEl ? keywordEl.value.trim() : "";
    var nickVal = userNickEl ? userNickEl.value.trim() : "";
    var catVal = extCatEl ? extCatEl.value.trim() : "";
    var ageVal = ageEl ? ageEl.value.trim() : "";
    var sortVal = sortEl ? sortEl.value.trim() : "";
    var orderVal = orderEl ? orderEl.value.trim() : "";
    var keyVal = apiKeyEl ? apiKeyEl.value.trim() : "";

    if (qVal) params.push("q=" + encodeURIComponent(qVal).replace(/%20/g, "+"));
    if (nickVal) params.push("user_nick=" + encodeURIComponent(nickVal));
    if (catVal) params.push("ext_cat=" + encodeURIComponent(catVal));
    if (ageVal !== "") params.push("age=" + encodeURIComponent(ageVal));
    if (sortVal) params.push("sort=" + encodeURIComponent(sortVal));
    if (orderVal) params.push("order=" + encodeURIComponent(orderVal));
    if (keyVal) params.push("apikey=" + encodeURIComponent(keyVal));

    var fullUrl = base + "/api?" + params.join("&");
    feedUrlEl.textContent = fullUrl;
    if (feedOpenEl) {
      feedOpenEl.href = "/api?" + params.join("&");
    }
  }

  ["rssUserNick", "rssKeyword", "rssExtCat", "rssAge", "rssSort", "rssOrder", "apiKeyInput"].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", updateRssBuilderUrl);
      el.addEventListener("change", updateRssBuilderUrl);
      if (id === "rssUserNick" || id === "rssKeyword") {
        el.addEventListener("keydown", function (e) {
          if (e.key === "Enter") {
            e.preventDefault();
            updateRssBuilderUrl();
          }
        });
      }
    }
  });

  updateRssBuilderUrl();

  function fallbackCopyText(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();

    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }

    document.body.removeChild(ta);
    return ok;
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }

    return fallbackCopyText(text);
  }

  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      var id = btn.getAttribute("data-copy");
      var el = document.getElementById(id);
      if (!el) return;

      var text = el.textContent.trim();
      var oldText = btn.textContent;

      var ok = await copyText(text);

      if (ok) {
        btn.textContent = dict.copied || "Copied";
      } else {
        btn.textContent = dict.copyFailed || "Failed";
      }

      setTimeout(function () {
        btn.textContent = oldText;
      }, 1200);
    });
  });

  var toast = document.getElementById("actionToast");

  function showToast(text, kind) {
    if (!toast) return;
    toast.hidden = false;
    toast.className = "toast " + (kind || "");
    toast.textContent = text;
  }

  function setBusy(btn, busy) {
    if (!btn) return;
    if (busy) {
      btn.dataset.oldText = btn.textContent;
      btn.textContent = dict.running || "Running...";
      btn.disabled = true;
      btn.style.opacity = ".72";
      btn.style.cursor = "wait";
    } else {
      btn.textContent = btn.dataset.oldText || btn.textContent;
      btn.disabled = false;
      btn.style.opacity = "";
      btn.style.cursor = "";
    }
  }

  async function callJson(url, options) {
    options = options || {};
    options.cache = "no-store";
    var r = await fetch(url, options);
    var text = await r.text();
    var json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (!r.ok) {
      throw new Error((json && (json.error || json.message)) || text || ("HTTP " + r.status));
    }
    return json || { ok: true, text: text };
  }

  function showApiKeyConfirm() {
    var overlay = document.getElementById("apiKeyConfirmOverlay");
    var okBtn = document.getElementById("apiKeyConfirmOk");
    var cancelBtn = document.getElementById("apiKeyConfirmCancel");

    if (!overlay || !okBtn || !cancelBtn) {
      return Promise.resolve(window.confirm(dict.apiKeyRotateConfirm || "Generate new API key?"));
    }

    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    overlay.hidden = false;
    okBtn.focus();

    return new Promise(function (resolve) {
      function close(value) {
        overlay.hidden = true;
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        overlay.removeEventListener("click", onOverlay);
        document.removeEventListener("keydown", onKey);
        armRefresh();
        resolve(value);
      }

      function onOk() { close(true); }
      function onCancel() { close(false); }
      function onOverlay(e) { if (e.target === overlay) close(false); }
      function onKey(e) { if (e.key === "Escape") close(false); }

      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      overlay.addEventListener("click", onOverlay);
      document.addEventListener("keydown", onKey);
    });
  }

  window.copyApiKeyFromInput = async function () {
    var input = document.getElementById("apiKeyInput");
    if (!input) return;

    var ok = await copyText(input.value.trim());

    if (ok) {
      showToast(dict.apiKeyCopied || "API key copied", "ok");
    } else {
      showToast(dict.apiKeyCopyFailed || "API key copy failed", "err");
    }
  };

  window.regenerateApiKey = async function (btn) {
    var input = document.getElementById("apiKeyInput");
    if (!input) return;

    var confirmed = await showApiKeyConfirm();
    if (!confirmed) return;

    try {
      setBusy(btn, true);
      showToast(dict.running || "Running...", "");

      var j = await callJson("/api-key/regenerate", { method: "POST" });
      if (!j || !j.apiKey) throw new Error("No API key returned");

      input.value = j.apiKey;
      var quickApiKey = document.getElementById("apiKey");
      if (quickApiKey) quickApiKey.textContent = j.apiKey;
      updateRssBuilderUrl();

      var ok = await copyText(j.apiKey);

      if (ok) {
        showToast(dict.apiKeyGenerated || "New API key generated and copied.", "ok");
      } else {
        showToast((dict.apiKeyGenerated || "New API key generated.") + " " + (dict.apiKeyCopyFailed || "Copy failed."), "err");
      }
    } catch (e) {
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
    } finally {
      setBusy(btn, false);
    }
  };

  window.manualWarmAction = async function (btn) {
    try {
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /warm", "");

      var j = await callJson("/warm");

      showToast((dict.warmOk || "Warm completed") + ": " + (j.durationSeconds || 0) + "s " + (j.state || ""), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
    } finally {
      setBusy(btn, false);
    }
  };

  window.clearCacheAction = async function (btn) {
    try {
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /cache/clear", "");

      var j = await callJson("/cache/clear");

      showToast((dict.cacheClearOk || "Cache cleared") + ": search=" + (j.clearedSearches || 0) + ", magnet=" + (j.clearedMagnets || 0), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
    } finally {
      setBusy(btn, false);
    }
  };

  // Manual Warm and Clear Cache actions are attached inline with onclick
  // to keep them reliable even after page refresh / browser cache quirks.

  window.sessionResetAction = async function (btn) {
    try {
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /session/reset", "");

      var j = await callJson("/session/reset");

      showToast((dict.sessionResetOk || "Session reset completed"), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
    } finally {
      setBusy(btn, false);
    }
  };

  var refreshEnabled = document.getElementById("autoRefreshEnabled");
  var refreshSeconds = document.getElementById("autoRefreshSeconds");
  var refreshTimer = null;

  function getRefreshSeconds() {
    var n = parseInt(refreshSeconds && refreshSeconds.value ? refreshSeconds.value : "10", 10);
    if (!isFinite(n) || n < 3) n = 3;
    if (n > 3600) n = 3600;
    return n;
  }

  function saveRefreshPrefs() {
    try {
      localStorage.setItem("extto:autoRefresh", refreshEnabled && refreshEnabled.checked ? "1" : "0");
      localStorage.setItem("extto:autoRefreshSeconds", String(getRefreshSeconds()));
    } catch (_) {}
  }

  function armRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    saveRefreshPrefs();

    if (!refreshEnabled || !refreshEnabled.checked) return;

    refreshTimer = setTimeout(function () {
      window.location.reload();
    }, getRefreshSeconds() * 1000);
  }

  try {
    var savedEnabled = localStorage.getItem("extto:autoRefresh");
    var savedSeconds = localStorage.getItem("extto:autoRefreshSeconds");

    if (refreshSeconds && savedSeconds) {
      refreshSeconds.value = savedSeconds;
    }

    if (refreshEnabled) {
      refreshEnabled.checked = savedEnabled === "1";
    }
  } catch (_) {}

  if (refreshEnabled) {
    refreshEnabled.addEventListener("change", armRefresh);
  }

  if (refreshSeconds) {
    refreshSeconds.addEventListener("change", armRefresh);
    refreshSeconds.addEventListener("input", function () {
      saveRefreshPrefs();
    });
  }

  armRefresh();
})();
</script>
</body>
</html>`;
}

function positiveInt(value, fallback, min = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.floor(n);
}

function parseForm(body) {
  const p = new URLSearchParams(body);
  const baseUrl = normalizeBaseUrl(p.get("baseUrl")) || config.baseUrl || DEFAULT_CONFIG.baseUrl;
  const flaresolverrUrl = String(p.get("flaresolverrUrl") || "").trim() || config.flaresolverrUrl || DEFAULT_CONFIG.flaresolverrUrl;
  const sessionName = String(p.get("sessionName") || "").trim() || config.sessionName || DEFAULT_CONFIG.sessionName;
  const warmQuery = String(p.get("warmQuery") || "").trim() || config.warmQuery || DEFAULT_CONFIG.warmQuery;

  return {
    baseUrl,
    publicUrl: normalizeBaseUrl(p.get("publicUrl")),
    flaresolverrUrl,
    sessionName,
    apiKey: String(p.get("apiKey") ?? "").trim(),
    withAdult: boolFromForm(p.get("withAdult")),
    stripSeasonFromSearch: boolFromForm(p.get("stripSeasonFromSearch")),
    enableImdbSearch: boolFromForm(p.get("enableImdbSearch")),
    warmEnabled: boolFromForm(p.get("warmEnabled")),
    warmQuery,
    warmIntervalMinutes: positiveInt(p.get("warmIntervalMinutes"), config.warmIntervalMinutes || 10, 1),
    coldThresholdSeconds: positiveInt(p.get("coldThresholdSeconds"), config.coldThresholdSeconds || 30, 1),
    searchTtlSeconds: positiveInt(p.get("searchTtlSeconds"), config.searchTtlSeconds || 180, 1),
    magnetTtlMinutes: positiveInt(p.get("magnetTtlMinutes"), config.magnetTtlMinutes || 1440, 1),
    maxSearchCacheItems: positiveInt(p.get("maxSearchCacheItems"), config.maxSearchCacheItems || 100, 1),
    maxMagnetCacheItems: positiveInt(p.get("maxMagnetCacheItems"), config.maxMagnetCacheItems || 1000, 1),
    requestTimeoutMs: positiveInt(p.get("requestTimeoutMs"), config.requestTimeoutMs || 120000, 1000),
    idleTimeoutMinutes: positiveInt(p.get("idleTimeoutMinutes"), config.idleTimeoutMinutes || 360, 1)
  };
}

function send(res, status, type, body) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store"
  });
  res.end(body);
}

function startBackgroundTimers() {
  if (timersStarted) return;
  timersStarted = true;

  setInterval(() => {
    const r = clearExpiredCache();

    if (r.removedSearches > 0 || r.removedMagnets > 0) {
      log("[cache] expired removed searches=", r.removedSearches, "magnets=", r.removedMagnets);
    }
  }, 5 * 60 * 1000).unref();

  setInterval(async () => {
    try {
      const idle = Date.now() - lastUsed;
      const idleTimeoutMs = Number(config.idleTimeoutMinutes || 360) * 60 * 1000;

      if (sessionReady && idle > idleTimeoutMs) {
        log("[idle] destroying session after", config.idleTimeoutMinutes, "minutes");
        await withSessionLock(async () => {
          if (sessionReady && Date.now() - lastUsed > idleTimeoutMs) {
            await destroySessionUnlocked();
          }
        });
      }
    } catch (e) {
      warn("[idle] session cleanup failed:", e.message || e);
    }
  }, 60 * 1000).unref();

  startWarmTimer();
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");

    if (req.method === "GET" && u.pathname === "/") {
      const savedMessage = u.searchParams.get("saved") === "1"
        ? "Settings saved."
        : "";

      return send(res, 200, "text/html; charset=utf-8", settingsHtml(savedMessage));
    }

    if (req.method === "POST" && u.pathname === "/settings") {
      const body = await readBody(req);
      const next = parseForm(body);

      saveConfig(next);

      res.writeHead(303, {
        Location: "/?saved=1"
      });
      return res.end();
    }

    if (req.method === "GET" && u.pathname === "/health") {
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({
        ok: true,
        app: "extto-torznab-proxy",
        version: APP_VERSION,
        baseUrl: config.baseUrl,
        flaresolverrUrl: config.flaresolverrUrl,
        sessionName: config.sessionName,
        sessionReady,
        sessionBusy,
        fsBusy,
        idleSeconds: Math.floor((Date.now() - lastUsed) / 1000),
        searchCacheItems: searchCache.size,
        magnetCacheItems: magnetCache.size,
        warmEnabled: config.warmEnabled,
        warmIntervalMinutes: config.warmIntervalMinutes,
        coldThresholdSeconds: config.coldThresholdSeconds,
        warmRunning: !!currentWarm,
        currentWarm: currentWarm ? {
          query: currentWarm.query,
          startedAt: currentWarm.startedAt,
          runningSeconds: Math.max(0, Math.floor((Date.now() - new Date(currentWarm.startedAt).getTime()) / 1000))
        } : null,
        warmAgeSeconds: lastWarm && lastWarm.ok ? Math.max(0, Math.floor((Date.now() - new Date(lastWarm.at).getTime()) / 1000)) : null,
        lastWarmRun: lastWarm ? {
          durationSeconds: lastWarm.durationSeconds,
          durationMs: lastWarm.durationMs,
          state: lastWarm.state,
          at: lastWarm.at
        } : null,
        lastWarm
      }, null, 2));
    }

    if ((req.method === "GET" || req.method === "POST") && u.pathname === "/warm") {
      const result = await doWarm();
      return send(res, result.ok ? 200 : 500, "application/json; charset=utf-8", JSON.stringify(result, null, 2));
    }

    if (req.method === "POST" && u.pathname === "/api-key/regenerate") {
      const nextApiKey = randomApiKey();
      saveConfig({ ...config, apiKey: nextApiKey });
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, apiKey: nextApiKey }, null, 2));
    }

    if ((req.method === "GET" || req.method === "POST") && u.pathname === "/cache/clear") {
      const s = searchCache.size;
      const m = magnetCache.size;
      const i = imdbTitleCache.size;
      searchCache.clear();
      magnetCache.clear();
      imdbTitleCache.clear();
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, clearedSearches: s, clearedMagnets: m, clearedImdbTitles: i }, null, 2));
    }

    if ((req.method === "GET" || req.method === "POST") && u.pathname === "/session/reset") {
      await withSessionLock(async () => {
        await destroySessionUnlocked();
      });
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, sessionReset: true }, null, 2));
    }

    if (req.method === "GET" && u.pathname === "/api") {
      return await handleApi(req, res, u);
    }

    if (req.method === "GET" && u.pathname === "/download") {
      return await handleDownload(req, res, u);
    }

    return send(res, 404, "text/plain; charset=utf-8", "not found");
  } catch (e) {
    error("[error]", e && e.stack ? e.stack : e);
    return send(res, 500, "text/plain; charset=utf-8", String(e.message || e));
  }
});

if (require.main === module) {
  config = loadConfig();
  server.listen(PORT, "0.0.0.0", () => {
    log("extto-torznab-proxy listening on :" + PORT);
    log("config:", CONFIG_FILE);
    log("base:", config.baseUrl);
    log("flaresolverr:", config.flaresolverrUrl);
    log("session:", config.sessionName);
    startBackgroundTimers();
  });
}

module.exports = {
  APP_VERSION,
  normalizeMagnet,
  normalizeImdbId,
  normalizeTitle,
  parseSizeToBytes,
  parseDateToRfc822,
  decodeEntities,
  xmlEscape,
  torznabCapsXml,
  torznabResultsXml,
  extractBrowseFilters,
  extractSearchInputs,
  buildSearchQuery,
  buildBrowsePath,
  applyEnvOverrides,
  parseResults,
  filterItemsByCategory,
  resolveItemCategories,
  mergeSearchItems,
  resolveImdbTitle,
  extractDetailTokens,
  extractAjaxMagnet,
  paginateItems,
  SUPPORTED_UI_LANGS,
  UI_I18N,
  resolveUiLang,
  setLimitedCache,
  fsCall,
  getConfig: () => config,
  setConfigForTest: (partial) => {
    config = { ...config, ...partial };
  },
  server,
};
