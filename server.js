const http = require("http");

const {
  PORT,
  APP_VERSION,
  CONFIG_FILE,
  parseFallbackBaseUrls,
  getConfig,
  setConfigForTest,
  randomApiKey,
  applyEnvOverrides,
  loadConfig,
  saveConfig,
  parseForm
} = require("./src/config");
const {
  log,
  error,
  xmlEscape,
  decodeEntities,
  validateHttpUrl,
  redactUrlForLog,
  constantTimeKeyMatch,
  readBody,
  send,
  getPublicBaseUrl
} = require("./src/utils");
const {
  searchCache,
  magnetCache,
  searchTokenCache,
  setLimitedCache,
  clearAllCaches
} = require("./src/cache");
const {
  getCandidateBaseUrls,
  getEffectiveBaseUrl,
  resetFailoverState,
  getSessionState,
  withSessionLock,
  withFsLock,
  resetSolverSession,
  destroySessionUnlocked,
  cookieMatchesTarget,
  cookiesToHeader,
  fsCall
} = require("./src/flaresolverr");
const {
  normalizeImdbId,
  extractBrowseFilters,
  extractSearchInputs,
  buildSearchQuery,
  buildBrowsePath
} = require("./src/search-query");
const {
  normalizeTitle,
  parseSizeToBytes,
  parseDateToRfc822,
  parseResults,
  filterItemsByCategory,
  resolveItemCategories,
  mergeSearchItems,
  paginateItems
} = require("./src/parser");
const {
  resolveImdbTitle,
  torznabCapsXml,
  torznabCapsJson,
  torznabResultsXml,
  torznabResultsJson,
  handleApi
} = require("./src/torznab");
const {
  normalizeMagnet,
  extractInfoHashFromMagnet,
  extractSearchPageTokens,
  extractDetailTokens,
  extractAjaxMagnet,
  handleDownload
} = require("./src/magnet");
const {
  getWarmSnapshot,
  doWarm,
  isWarmScheduled,
  startBackgroundTimers
} = require("./src/warm");
const {
  renderQbittorrentPlugin
} = require("./src/qbittorrent-plugin");
const {
  stremioManifest,
  extractTrackersFromMagnet,
  handleStremio
} = require("./src/stremio");
const {
  SUPPORTED_UI_LANGS,
  UI_I18N,
  resolveUiLang
} = require("./src/ui/i18n");
const { settingsHtml } = require("./src/ui/page");

function isCrossSiteBrowserRequest(req) {
  const headers = (req && req.headers) || {};
  const fetchSite = String(headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "same-site" && fetchSite !== "none") {
    return true;
  }
  const origin = String(headers.origin || "").trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const forwardedHost = String(headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
      const expectedHost = (forwardedHost || String(headers.host || "")).toLowerCase();
      if (expectedHost && originHost !== expectedHost) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");

    if (req.method === "GET" && u.pathname === "/favicon.ico") {
      res.writeHead(204, { "cache-control": "public, max-age=86400" });
      return res.end();
    }

    if (req.method === "GET" && u.pathname === "/") {
      const savedMessage = u.searchParams.get("saved") === "1" ? "Settings saved." : "";
      return send(res, 200, "text/html; charset=utf-8", settingsHtml(savedMessage));
    }

    if (req.method === "GET" && u.pathname === "/qbittorrent-plugin.py") {
      res.writeHead(302, {
        Location: "/extto_torznab_proxy.py",
        "cache-control": "no-store"
      });
      return res.end();
    }

    if (req.method === "GET" && u.pathname === "/extto_torznab_proxy.py") {
      const config = getConfig();
      const publicBaseUrl = getPublicBaseUrl(req, config, PORT);
      const py = renderQbittorrentPlugin({
        publicBaseUrl,
        apiKey: config.apiKey || "",
        appVersion: APP_VERSION
      });
      return send(res, 200, "text/x-python; charset=utf-8", py, {
        "content-disposition": 'attachment; filename="extto_torznab_proxy.py"'
      });
    }

    if (req.method === "POST" && u.pathname === "/settings") {
      if (isCrossSiteBrowserRequest(req)) {
        return send(res, 403, "text/plain; charset=utf-8", "Cross-site request blocked");
      }
      const body = await readBody(req);
      const next = parseForm(body);
      saveConfig(next);
      res.writeHead(303, { Location: "/?saved=1" });
      return res.end();
    }

    if (req.method === "GET" && u.pathname === "/health") {
      const config = getConfig();
      const { sessionReady, sessionMode, solverReady, sessionBusy, fsBusy, lastUsed, activeBaseUrl } = getSessionState();
      const { lastWarm, currentWarm } = getWarmSnapshot();

      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({
        ok: true,
        app: "extto-torznab-proxy",
        version: APP_VERSION,
        baseUrl: redactUrlForLog(config.baseUrl),
        activeBaseUrl: redactUrlForLog(activeBaseUrl),
        fallbackBaseUrls: parseFallbackBaseUrls(config.fallbackBaseUrls).map(redactUrlForLog),
        tryDirectFirst: Boolean(config.tryDirectFirst),
        magnetEnclosures: Boolean(config.magnetEnclosures),
        stremioEnabled: config.stremioEnabled !== false,
        stremioMaxStreams: Number(config.stremioMaxStreams || 8),
        flaresolverrUrl: redactUrlForLog(config.flaresolverrUrl),
        sessionName: config.sessionName,
        sessionReady,
        sessionMode,
        solverReady,
        warmScheduled: isWarmScheduled(),
        sessionBusy,
        fsBusy,
        idleSeconds: Math.floor((Date.now() - lastUsed) / 1000),
        searchCacheItems: searchCache.size,
        magnetCacheItems: magnetCache.size,
        searchTokenCacheItems: searchTokenCache.size,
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
      if (isCrossSiteBrowserRequest(req)) {
        return send(res, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Cross-site request blocked" }));
      }
      const result = await doWarm();
      return send(res, result.ok ? 200 : 500, "application/json; charset=utf-8", JSON.stringify(result, null, 2));
    }

    if (req.method === "POST" && u.pathname === "/api-key/regenerate") {
      if (isCrossSiteBrowserRequest(req)) {
        return send(res, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Cross-site request blocked" }));
      }
      const nextApiKey = randomApiKey();
      saveConfig({ ...getConfig(), apiKey: nextApiKey });
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, apiKey: nextApiKey }, null, 2));
    }

    if ((req.method === "GET" || req.method === "POST") && u.pathname === "/cache/clear") {
      if (isCrossSiteBrowserRequest(req)) {
        return send(res, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Cross-site request blocked" }));
      }
      const cleared = clearAllCaches();
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, ...cleared }, null, 2));
    }

    if ((req.method === "GET" || req.method === "POST") && u.pathname === "/session/reset") {
      if (isCrossSiteBrowserRequest(req)) {
        return send(res, 403, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "Cross-site request blocked" }));
      }
      const { sessionReset } = await withFsLock(resetSolverSession);
      const { sessionMode } = getSessionState();
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, sessionReset, sessionMode }, null, 2));
    }

    if (req.method === "GET" && u.pathname === "/api") {
      return await handleApi(req, res, u);
    }

    if (req.method === "GET" && u.pathname === "/download") {
      return await handleDownload(req, res, u);
    }

    if ((req.method === "GET" || req.method === "OPTIONS") && (u.pathname === "/stremio" || u.pathname.startsWith("/stremio/"))) {
      return await handleStremio(req, res, u);
    }

    return send(res, 404, "text/plain; charset=utf-8", "not found");
  } catch (e) {
    error("[error]", e && e.stack ? e.stack : e);
    return send(res, 500, "text/plain; charset=utf-8", String(e.message || e));
  }
});

if (require.main === module) {
  const cfg = loadConfig();
  server.listen(PORT, "0.0.0.0", () => {
    log("extto-torznab-proxy listening on :" + PORT);
    log("config:", CONFIG_FILE);
    log("base:", redactUrlForLog(cfg.baseUrl));
    log("fallbacks:", parseFallbackBaseUrls(cfg.fallbackBaseUrls).map(redactUrlForLog).join(", ") || "(none)");
    log("flaresolverr:", redactUrlForLog(cfg.flaresolverrUrl));
    log("session:", cfg.sessionName);
    startBackgroundTimers();
  });
}

module.exports = {
  APP_VERSION,
  parseFallbackBaseUrls,
  validateHttpUrl,
  redactUrlForLog,
  constantTimeKeyMatch,
  parseForm,
  randomApiKey,
  getCandidateBaseUrls,
  getEffectiveBaseUrl,
  resetFailoverState,
  cookieMatchesTarget,
  cookiesToHeader,
  normalizeMagnet,
  extractInfoHashFromMagnet,
  extractSearchPageTokens,
  normalizeImdbId,
  normalizeTitle,
  parseSizeToBytes,
  parseDateToRfc822,
  decodeEntities,
  xmlEscape,
  torznabCapsXml,
  torznabCapsJson,
  torznabResultsXml,
  torznabResultsJson,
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
  renderQbittorrentPlugin,
  stremioManifest,
  extractTrackersFromMagnet,
  handleStremio,
  SUPPORTED_UI_LANGS,
  UI_I18N,
  resolveUiLang,
  setLimitedCache,
  fsCall,
  getConfig,
  setConfigForTest,
  server
};
