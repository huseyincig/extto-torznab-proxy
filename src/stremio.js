const { APP_VERSION, getConfig } = require("./config");
const { warn, error, send, constantTimeKeyMatch } = require("./utils");
const { normalizeImdbId } = require("./search-query");
const { formatReadableTitle } = require("./parser");
const { searchTorznabItems } = require("./torznab");
const { extractInfoHashFromMagnet, resolveMagnetCached } = require("./magnet");

const STREMIO_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "*",
  "cache-control": "no-cache"
};

function stremioManifest() {
  return {
    id: "org.extto.torznab.proxy",
    version: APP_VERSION,
    name: "EXT Torznab Proxy",
    description: "Built-in P2P Stremio addon powered by EXT Torznab Proxy (hybrid IMDb + title search and fast magnet resolution).",
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    catalogs: [],
    behaviorHints: {
      adult: false,
      p2p: true
    }
  };
}

function extractTrackersFromMagnet(magnet) {
  const s = String(magnet || "").trim();
  if (!s.toLowerCase().startsWith("magnet:?")) return [];
  try {
    const u = new URL(s);
    const seen = new Set();
    const sources = [];
    for (const tr of u.searchParams.getAll("tr")) {
      const clean = String(tr || "").trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      sources.push(`tracker:${clean}`);
    }
    return sources;
  } catch {
    return [];
  }
}

function formatStreamSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / (1024 ** 3)).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return n > 0 ? `${n} B` : "";
}

function safeDecodeSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function parseStremioRoute(pathname, searchParams) {
  let rest = String(pathname || "").replace(/^\/stremio\/?/, "");
  let pathKey = "";

  if (!rest || rest === "manifest.json") {
    return { route: "manifest", providedKey: searchParams.get("apikey") || "" };
  }

  const streamDirect = rest.match(/^stream\/(movie|series)\/(.+)\.json$/);
  if (streamDirect) {
    const decodedId = safeDecodeSegment(streamDirect[2]);
    if (decodedId === null) return null;
    return {
      route: "stream",
      type: streamDirect[1],
      rawId: decodedId,
      providedKey: searchParams.get("apikey") || ""
    };
  }

  const slashIdx = rest.indexOf("/");
  if (slashIdx > 0) {
    pathKey = safeDecodeSegment(rest.slice(0, slashIdx));
    if (pathKey === null) return null;
    const afterKey = rest.slice(slashIdx + 1);
    if (afterKey === "manifest.json") {
      return { route: "manifest", providedKey: pathKey };
    }
    const streamWithKey = afterKey.match(/^stream\/(movie|series)\/(.+)\.json$/);
    if (streamWithKey) {
      const decodedId = safeDecodeSegment(streamWithKey[2]);
      if (decodedId === null) return null;
      return {
        route: "stream",
        type: streamWithKey[1],
        rawId: decodedId,
        providedKey: pathKey
      };
    }
  }

  return null;
}

function parseStremioId(type, rawId) {
  const parts = String(rawId || "").trim().split(":");
  const imdbId = normalizeImdbId(parts[0] || "");
  if (!imdbId) return null;

  if (type === "series") {
    const season = parts[1] && /^\d+$/.test(parts[1]) ? parts[1] : "";
    const ep = parts[2] && /^\d+$/.test(parts[2]) ? parts[2] : "";
    return { imdbId, season, ep };
  }

  return { imdbId, season: "", ep: "" };
}

function sortCandidatesForStremio(items, targetImdbId) {
  return [...items].sort((a, b) => {
    const aExact = a.imdbId && a.imdbId === targetImdbId ? 1 : 0;
    const bExact = b.imdbId && b.imdbId === targetImdbId ? 1 : 0;
    if (bExact !== aExact) return bExact - aExact;
    return (Number(b.seeders) || 0) - (Number(a.seeders) || 0);
  });
}

async function handleStremio(req, res, u) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, STREMIO_CORS_HEADERS);
    return res.end();
  }

  const config = getConfig();
  if (config.stremioEnabled === false) {
    return send(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Stremio addon is disabled" }), STREMIO_CORS_HEADERS);
  }

  const parsed = parseStremioRoute(u.pathname, u.searchParams);
  if (!parsed) {
    return send(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not found" }), STREMIO_CORS_HEADERS);
  }

  if (!constantTimeKeyMatch(parsed.providedKey, config.apiKey || "")) {
    return send(res, 401, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid API key" }), STREMIO_CORS_HEADERS);
  }

  if (parsed.route === "manifest") {
    return send(res, 200, "application/json; charset=utf-8", JSON.stringify(stremioManifest(), null, 2), STREMIO_CORS_HEADERS);
  }

  const idInfo = parseStremioId(parsed.type, parsed.rawId);
  if (!idInfo) {
    return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ streams: [] }), STREMIO_CORS_HEADERS);
  }

  try {
    const params = new URLSearchParams({
      t: parsed.type === "series" ? "tvsearch" : "movie",
      imdbid: idInfo.imdbId
    });
    if (idInfo.season) params.set("season", idInfo.season);
    if (idInfo.ep) params.set("ep", idInfo.ep);

    const items = await searchTorznabItems(req, params);
    const maxStreams = Math.min(25, Math.max(1, Number(config.stremioMaxStreams || 8)));
    const candidates = sortCandidatesForStremio(items, idInfo.imdbId).slice(0, maxStreams);

    const streams = [];
    for (const item of candidates) {
      if (!item.id || !item.relPath) continue;
      try {
        const magnet = await resolveMagnetCached(item.id, item.relPath);
        const infoHash = extractInfoHashFromMagnet(magnet);
        if (!infoHash) continue;

        const sources = extractTrackersFromMagnet(magnet);
        const title = formatReadableTitle(item.title);
        const sizeLabel = formatStreamSize(item.size);
        const metaLine = [sizeLabel ? `💾 ${sizeLabel}` : "", item.pubDate ? `📅 ${item.pubDate}` : ""]
          .filter(Boolean)
          .join(" · ");

        streams.push({
          name: `EXT Torznab\n👤 ${Number(item.seeders) || 0}`,
          title: metaLine ? `${title}\n${metaLine}` : title,
          infoHash,
          sources,
          behaviorHints: {
            bingeGroup: `extto-${parsed.type}`
          }
        });
      } catch (e) {
        warn("[stremio] skipping magnet resolution for", item.id, ":", e.message || e);
      }
    }

    return send(res, 200, "application/json; charset=utf-8", JSON.stringify({ streams }), STREMIO_CORS_HEADERS);
  } catch (e) {
    error("[stremio]", e && e.stack ? e.stack : e);
    return send(res, 500, "application/json; charset=utf-8", JSON.stringify({ streams: [], error: String(e.message || e) }), STREMIO_CORS_HEADERS);
  }
}

module.exports = {
  stremioManifest,
  extractTrackersFromMagnet,
  formatStreamSize,
  parseStremioRoute,
  parseStremioId,
  handleStremio
};
