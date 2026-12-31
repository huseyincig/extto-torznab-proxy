const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { error, normalizeBaseUrl, validateHttpUrl, boolFromForm, positiveInt } = require("./utils");

const PORT = Number(process.env.PORT || "8998");
const APP_VERSION = "1.1.3";
const CONFIG_DIR = process.env.CONFIG_DIR || "/config";
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

const DEFAULT_CONFIG = {
  baseUrl: "https://extranet.torrentbay.st",
  fallbackBaseUrls: ["https://ext.to"],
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
  enableImdbSearch: true,
  tryDirectFirst: false,
  magnetEnclosures: false,
  stremioEnabled: true,
  stremioMaxStreams: 8
};

let config = { ...DEFAULT_CONFIG };
const configListeners = [];

function parseFallbackBaseUrls(value) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,]+/)
      : [];

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const norm = validateHttpUrl(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function onConfigChange(listener) {
  if (typeof listener === "function") {
    configListeners.push(listener);
  }
}

function getConfig() {
  return config;
}

function setConfigForTest(partial) {
  const prev = config;
  config = { ...config, ...partial };
  if (partial && Object.prototype.hasOwnProperty.call(partial, "fallbackBaseUrls")) {
    config.fallbackBaseUrls = parseFallbackBaseUrls(partial.fallbackBaseUrls);
  }
  for (const fn of configListeners) {
    fn(prev, config);
  }
  return config;
}

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

function randomApiKey() {
  return crypto.randomBytes(24).toString("hex");
}

function applyEnvOverrides(cfg, env = process.env) {
  const next = { ...cfg };
  if (!env) return next;

  if (typeof env.FLARESOLVERR_URL === "string" && env.FLARESOLVERR_URL.trim()) {
    const validFs = validateHttpUrl(env.FLARESOLVERR_URL);
    if (validFs) next.flaresolverrUrl = validFs;
  }
  if (typeof env.BASE_URL === "string" && env.BASE_URL.trim()) {
    const validBase = validateHttpUrl(env.BASE_URL);
    if (validBase) next.baseUrl = validBase;
  }
  if (typeof env.FALLBACK_BASE_URLS === "string") {
    next.fallbackBaseUrls = parseFallbackBaseUrls(env.FALLBACK_BASE_URLS);
  }
  if (typeof env.PUBLIC_URL === "string" && env.PUBLIC_URL.trim()) {
    const validPub = validateHttpUrl(env.PUBLIC_URL);
    if (validPub) next.publicUrl = validPub;
  }
  if (typeof env.SESSION_NAME === "string" && env.SESSION_NAME.trim()) {
    next.sessionName = env.SESSION_NAME.trim();
  }
  if (typeof env.API_KEY === "string" && env.API_KEY.trim()) {
    next.apiKey = env.API_KEY.trim();
  }
  if (typeof env.TRY_DIRECT_FIRST === "string" && env.TRY_DIRECT_FIRST.trim()) {
    const v = env.TRY_DIRECT_FIRST.trim().toLowerCase();
    if (v === "true" || v === "1") next.tryDirectFirst = true;
    else if (v === "false" || v === "0") next.tryDirectFirst = false;
  }
  if (typeof env.MAGNET_ENCLOSURES === "string" && env.MAGNET_ENCLOSURES.trim()) {
    const v = env.MAGNET_ENCLOSURES.trim().toLowerCase();
    if (v === "true" || v === "1") next.magnetEnclosures = true;
    else if (v === "false" || v === "0") next.magnetEnclosures = false;
  }
  if (typeof env.STREMIO_ENABLED === "string" && env.STREMIO_ENABLED.trim()) {
    const v = env.STREMIO_ENABLED.trim().toLowerCase();
    if (v === "true" || v === "1") next.stremioEnabled = true;
    else if (v === "false" || v === "0") next.stremioEnabled = false;
  }
  if (typeof env.STREMIO_MAX_STREAMS === "string" && env.STREMIO_MAX_STREAMS.trim()) {
    next.stremioMaxStreams = Math.min(25, positiveInt(env.STREMIO_MAX_STREAMS, next.stremioMaxStreams || 8, 1));
  }

  return next;
}

function loadConfig() {
  ensureConfigDir();

  if (!fs.existsSync(CONFIG_FILE)) {
    const initial = applyEnvOverrides({ ...DEFAULT_CONFIG, apiKey: randomApiKey() });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(initial, null, 2));
    config = initial;
    return initial;
  }

  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const merged = { ...DEFAULT_CONFIG, ...parsed };
    merged.fallbackBaseUrls = parseFallbackBaseUrls(merged.fallbackBaseUrls);

    if (!merged.apiKey) {
      merged.apiKey = randomApiKey();
    }

    const withEnv = applyEnvOverrides(merged);
    if (JSON.stringify(withEnv) !== JSON.stringify(parsed)) {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(withEnv, null, 2));
    }

    config = withEnv;
    return withEnv;
  } catch (e) {
    error("[config] failed to read config, using defaults:", e.message || e);
    const fallback = applyEnvOverrides({ ...DEFAULT_CONFIG, apiKey: randomApiKey() });
    config = fallback;
    return fallback;
  }
}

function saveConfig(next) {
  const prev = config;
  ensureConfigDir();
  const normalizedNext = { ...next };
  if (Object.prototype.hasOwnProperty.call(normalizedNext, "fallbackBaseUrls")) {
    normalizedNext.fallbackBaseUrls = parseFallbackBaseUrls(normalizedNext.fallbackBaseUrls);
  }
  config = { ...config, ...normalizedNext };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

  for (const fn of configListeners) {
    fn(prev, config);
  }
}

function parseForm(body) {
  const p = new URLSearchParams(body);
  const rawBaseUrl = p.has("baseUrl") ? validateHttpUrl(p.get("baseUrl")) : "";
  const baseUrl = rawBaseUrl || config.baseUrl || DEFAULT_CONFIG.baseUrl;
  const rawFsUrl = p.has("flaresolverrUrl") ? validateHttpUrl(p.get("flaresolverrUrl")) : "";
  const flaresolverrUrl = rawFsUrl || config.flaresolverrUrl || DEFAULT_CONFIG.flaresolverrUrl;
  const rawPublicUrl = p.has("publicUrl") ? String(p.get("publicUrl") || "").trim() : null;
  const publicUrl = rawPublicUrl === null
    ? (config.publicUrl || "")
    : (rawPublicUrl === "" ? "" : (validateHttpUrl(rawPublicUrl) || config.publicUrl || ""));
  const sessionName = String(p.get("sessionName") || "").trim() || config.sessionName || DEFAULT_CONFIG.sessionName;
  const warmQuery = String(p.get("warmQuery") || "").trim() || config.warmQuery || DEFAULT_CONFIG.warmQuery;
  const submittedKey = String(p.get("apiKey") ?? "").trim();
  const apiKey = submittedKey || config.apiKey || randomApiKey();
  const fallbackBaseUrls = p.has("fallbackBaseUrls")
    ? parseFallbackBaseUrls(p.get("fallbackBaseUrls"))
    : parseFallbackBaseUrls(config.fallbackBaseUrls);

  return {
    baseUrl,
    fallbackBaseUrls,
    publicUrl,
    flaresolverrUrl,
    sessionName,
    apiKey,
    withAdult: boolFromForm(p.get("withAdult")),
    stripSeasonFromSearch: boolFromForm(p.get("stripSeasonFromSearch")),
    enableImdbSearch: boolFromForm(p.get("enableImdbSearch")),
    tryDirectFirst: boolFromForm(p.get("tryDirectFirst")),
    magnetEnclosures: boolFromForm(p.get("magnetEnclosures")),
    stremioEnabled: boolFromForm(p.get("stremioEnabled")),
    stremioMaxStreams: positiveInt(p.get("stremioMaxStreams"), config.stremioMaxStreams || 8, 1, 25),
    warmEnabled: boolFromForm(p.get("warmEnabled")),
    warmQuery,
    warmIntervalMinutes: positiveInt(p.get("warmIntervalMinutes"), config.warmIntervalMinutes || 10, 1, 1440),
    coldThresholdSeconds: positiveInt(p.get("coldThresholdSeconds"), config.coldThresholdSeconds || 30, 1, 3600),
    searchTtlSeconds: positiveInt(p.get("searchTtlSeconds"), config.searchTtlSeconds || 180, 10, 86400),
    magnetTtlMinutes: positiveInt(p.get("magnetTtlMinutes"), config.magnetTtlMinutes || 1440, 1, 43200),
    maxSearchCacheItems: positiveInt(p.get("maxSearchCacheItems"), config.maxSearchCacheItems || 100, 10, 5000),
    maxMagnetCacheItems: positiveInt(p.get("maxMagnetCacheItems"), config.maxMagnetCacheItems || 1000, 10, 50000),
    requestTimeoutMs: positiveInt(p.get("requestTimeoutMs"), config.requestTimeoutMs || 120000, 15000, 300000),
    idleTimeoutMinutes: positiveInt(p.get("idleTimeoutMinutes"), config.idleTimeoutMinutes || 360, 5, 10080)
  };
}

module.exports = {
  PORT,
  APP_VERSION,
  CONFIG_DIR,
  CONFIG_FILE,
  DEFAULT_CONFIG,
  parseFallbackBaseUrls,
  getConfig,
  setConfigForTest,
  onConfigChange,
  ensureConfigDir,
  randomApiKey,
  applyEnvOverrides,
  loadConfig,
  saveConfig,
  parseForm
};
