const { getConfig, APP_VERSION } = require("./config");
const { log, warn, error, xmlEscape, send, constantTimeKeyMatch } = require("./utils");
const {
  searchCache,
  magnetCache,
  imdbTitleCache,
  searchTokenCache,
  setLimitedCache,
  getCache
} = require("./cache");
const {
  getEffectiveBaseUrl,
  withFsLock,
  getUserAgent,
  fetchPageWithFailover
} = require("./flaresolverr");
const {
  normalizeImdbId,
  normalizeSearchQueryText,
  inferExtCatFromTorznabCat,
  extractSearchInputs,
  buildSearchQuery,
  buildBrowsePath
} = require("./search-query");
const {
  parseResults,
  filterItemsByCategory,
  resolveItemCategories,
  mergeSearchItems,
  parsePaging,
  paginateItems,
  hasBrowsePage
} = require("./parser");
const {
  extractInfoHashFromMagnet,
  extractSearchPageTokens,
  normalizeMagnet
} = require("./magnet");

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const SECONDARY_PAGE_SLOTS = 25;
const MAX_FOLLOWUP_PAGES = 10;
const MAX_FOLLOWUP_BUDGET_MS = 60000;

async function fetchBrowse(q, imdbId = "", filters = null) {
  const config = getConfig();
  const searchPath = buildBrowsePath(q, imdbId, filters);
  const effectiveBase = getEffectiveBaseUrl(config);
  const cacheKey = effectiveBase + searchPath;
  const cached = getCache(searchCache, cacheKey);

  if (cached) {
    log("[cache] search hit", cacheKey);
    return typeof cached === "string" ? { html: cached, baseUrl: effectiveBase } : cached;
  }

  return await withFsLock(async () => {
    const freshBase = getEffectiveBaseUrl(config);
    const freshKey = freshBase + searchPath;
    const cachedAgain = getCache(searchCache, freshKey);
    if (cachedAgain) {
      log("[cache] search hit after wait", freshKey);
      return typeof cachedAgain === "string" ? { html: cachedAgain, baseUrl: freshBase } : cachedAgain;
    }

    log("[upstream] browse fetch", freshKey);

    const r = await fetchPageWithFailover(searchPath);
    const result = { html: r.html, baseUrl: r.baseUrl };
    const ttlMs = Number(config.searchTtlSeconds || 180) * 1000;

    setLimitedCache(
      searchCache,
      r.baseUrl + searchPath,
      result,
      Number(config.maxSearchCacheItems || 100),
      ttlMs
    );

    const { searchPageToken, csrf } = extractSearchPageTokens(r.html);
    if (searchPageToken && csrf) {
      setLimitedCache(
        searchTokenCache,
        r.baseUrl,
        {
          searchPageToken,
          csrf,
          cookies: (r.solution && r.solution.cookies) || [],
          userAgent: getUserAgent(r.solution),
          referer: r.url,
          baseUrl: r.baseUrl
        },
        16,
        Math.max(ttlMs, 60 * 1000)
      );
    }

    log("[cache] search stored", r.baseUrl + searchPath);

    return result;
  });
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

    if (!r.ok) {
      await r.body?.cancel?.();
      return null;
    }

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

function getCachedMagnetMeta(item) {
  let magnetUrl = item && item.magnetUrl ? String(item.magnetUrl) : "";
  if (!magnetUrl && item && item.id) {
    const cachedMagnet = getCache(magnetCache, item.id);
    if (cachedMagnet) magnetUrl = String(cachedMagnet);
  }
  const infoHash = (item && item.infoHash)
    ? String(item.infoHash).toLowerCase()
    : (magnetUrl ? extractInfoHashFromMagnet(magnetUrl) : "");

  return { infoHash, magnetUrl };
}

function getEnclosureUrl(item, magnetUrl) {
  if (!magnetUrl || !getConfig().magnetEnclosures) return item.downloadUrl;
  try {
    return normalizeMagnet(magnetUrl);
  } catch {
    return item.downloadUrl;
  }
}

function torznabCapsXml() {
  const config = getConfig();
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

function torznabCapsJson() {
  const config = getConfig();
  const imdbEnabled = config.enableImdbSearch !== false;
  return {
    server: { "@attributes": { title: "EXT Torznab Proxy", version: APP_VERSION } },
    limits: { "@attributes": { max: "100", default: "100" } },
    searching: {
      search: { "@attributes": { available: "yes", supportedParams: "q" } },
      "movie-search": { "@attributes": { available: "yes", supportedParams: imdbEnabled ? "q,imdbid" : "q" } },
      "tv-search": { "@attributes": { available: "yes", supportedParams: imdbEnabled ? "q,season,ep,imdbid" : "q,season,ep" } }
    },
    categories: {
      category: [
        { "@attributes": { id: "2000", name: "Movies" } },
        { "@attributes": { id: "5000", name: "TV" } },
        { "@attributes": { id: "5070", name: "Anime" } }
      ]
    }
  };
}

function torznabErrorXml(code, description) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<error code="${xmlEscape(code)}" description="${xmlEscape(description)}" />`;
}

function torznabErrorJson(code, description) {
  return {
    error: {
      "@attributes": {
        code: String(code),
        description: String(description)
      }
    }
  };
}

function torznabResultsXml(items, defaultImdbId = "") {
  const baseLink = getEffectiveBaseUrl();
  const itemXml = items.map(item => {
    const peers = item.seeders + item.leechers;
    const normalizedImdb = normalizeImdbId(item.imdbId || defaultImdbId);
    const imdbDigits = normalizedImdb ? normalizedImdb.slice(2) : "";
    const imdbAttrs = normalizedImdb
      ? `\n      <torznab:attr name="imdb" value="${xmlEscape(imdbDigits)}" />\n      <torznab:attr name="imdbid" value="${xmlEscape(normalizedImdb)}" />`
      : "";
    const { infoHash, magnetUrl } = getCachedMagnetMeta(item);
    const hashAttr = infoHash
      ? `\n      <torznab:attr name="infohash" value="${xmlEscape(infoHash)}" />`
      : "";
    const magnetAttr = magnetUrl
      ? `\n      <torznab:attr name="magneturl" value="${xmlEscape(magnetUrl)}" />`
      : "";

    return `    <item>
      <title>${xmlEscape(item.title)}</title>
      <guid isPermaLink="false">extto-${xmlEscape(item.id)}</guid>
      <link>${xmlEscape(item.downloadUrl)}</link>
      <comments>${xmlEscape(item.commentsUrl)}</comments>
      <pubDate>${xmlEscape(item.pubDate)}</pubDate>
      <category>${xmlEscape(item.category)}</category>
      <size>${xmlEscape(item.size)}</size>
      <enclosure url="${xmlEscape(getEnclosureUrl(item, magnetUrl))}" length="${xmlEscape(item.size)}" type="application/x-bittorrent" />
      <torznab:attr name="category" value="${xmlEscape(item.category)}" />
      <torznab:attr name="seeders" value="${xmlEscape(item.seeders)}" />
      <torznab:attr name="peers" value="${xmlEscape(peers)}" />
      <torznab:attr name="grabs" value="0" />
      <torznab:attr name="downloadvolumefactor" value="0" />
      <torznab:attr name="uploadvolumefactor" value="1" />${hashAttr}${magnetAttr}${imdbAttrs}
    </item>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>EXT Torznab Proxy</title>
    <description>EXT results via FlareSolverr Torznab proxy</description>
    <link>${xmlEscape(baseLink)}</link>
${itemXml}
  </channel>
</rss>`;
}

function torznabResultsJson(items, defaultImdbId = "") {
  const baseLink = getEffectiveBaseUrl();
  const mapped = items.map(item => {
    const peers = item.seeders + item.leechers;
    const normalizedImdb = normalizeImdbId(item.imdbId || defaultImdbId);
    const { infoHash, magnetUrl } = getCachedMagnetMeta(item);
    const attrs = [
      { "@attributes": { name: "category", value: String(item.category) } },
      { "@attributes": { name: "seeders", value: String(item.seeders) } },
      { "@attributes": { name: "peers", value: String(peers) } },
      { "@attributes": { name: "grabs", value: "0" } },
      { "@attributes": { name: "downloadvolumefactor", value: "0" } },
      { "@attributes": { name: "uploadvolumefactor", value: "1" } }
    ];
    if (infoHash) {
      attrs.push({ "@attributes": { name: "infohash", value: infoHash } });
    }
    if (magnetUrl) {
      attrs.push({ "@attributes": { name: "magneturl", value: magnetUrl } });
    }
    if (normalizedImdb) {
      attrs.push({ "@attributes": { name: "imdb", value: normalizedImdb.slice(2) } });
      attrs.push({ "@attributes": { name: "imdbid", value: normalizedImdb } });
    }

    return {
      title: item.title,
      guid: `extto-${item.id}`,
      link: item.downloadUrl,
      comments: item.commentsUrl,
      pubDate: item.pubDate,
      category: String(item.category),
      size: item.size,
      enclosure: {
        "@attributes": {
          url: getEnclosureUrl(item, magnetUrl),
          length: String(item.size),
          type: "application/x-bittorrent"
        }
      },
      attr: attrs
    };
  });

  return {
    "@attributes": { version: "2.0" },
    channel: {
      title: "EXT Torznab Proxy",
      description: "EXT results via FlareSolverr Torznab proxy",
      link: baseLink,
      item: mapped
    }
  };
}

function apiKeyOk(params) {
  const config = getConfig();
  return constantTimeKeyMatch(params.get("apikey") || "", config.apiKey || "");
}

function sendTorznabError(res, status, code, description, isJson) {
  if (isJson) {
    return send(res, status, "application/json; charset=utf-8", JSON.stringify(torznabErrorJson(code, description), null, 2));
  }
  return send(res, status, "application/xml; charset=utf-8", torznabErrorXml(code, description));
}

async function searchTorznabItems(req, searchParams) {
  const config = getConfig();
  const t = (searchParams.get("t") || "search").toLowerCase();
  const { imdbId, titleOnlyQ, unsupportedIdOnly, filters } = extractSearchInputs(searchParams);

  if (unsupportedIdOnly) {
    return [];
  }

  const q = buildSearchQuery(searchParams);
  const primaryFilters = filters.page ? filters : { ...filters, pageSize: MAX_PAGE_SIZE };
  const primaryRes = await fetchBrowse(q, imdbId, primaryFilters);
  let parsed = parseResults(primaryRes.html, req, primaryRes.baseUrl).map(it => (imdbId ? { ...it, imdbId } : it));

  if (imdbId) {
    let seasonPackItems = [];
    if (/^S\d{2}$/i.test(q)) {
      try {
        const packRes = await fetchBrowse("", imdbId, filters);
        seasonPackItems = parseResults(packRes.html, req, packRes.baseUrl).map(it => ({ ...it, imdbId }));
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
            const titleRes = await fetchBrowse(fallbackQ, "", filters);
            titleItems = parseResults(titleRes.html, req, titleRes.baseUrl);
          } catch (e) {
            warn("[api] secondary title fetch ignored:", e.message || e);
          }
        }
      }
    }

    // Reserve room for every source in the first 100 items; unused slots go to the remaining rows
    const reserved = new Set();
    const reserve = (list, count) => {
      const picked = list.filter(it => !reserved.has(it.id)).slice(0, count);
      for (const it of picked) reserved.add(it.id);
      return picked;
    };
    parsed = mergeSearchItems(
      reserve(parsed, DEFAULT_PAGE_SIZE),
      reserve(seasonPackItems, SECONDARY_PAGE_SLOTS),
      reserve(titleItems, SECONDARY_PAGE_SLOTS),
      parsed,
      seasonPackItems,
      titleItems
    );
  }

  // Native EXT categories (cat=1..8, 10) are already filtered by the site
  const rawCat = (searchParams.get("cat") || "").trim();
  const catParam = /^(?:[1-8]|10)$/.test(rawCat) ? "" : rawCat;
  let filtered = filterItemsByCategory(parsed, catParam);

  if (!filters.page && !filters.isRssSync) {
    const { offset, limit } = parsePaging(searchParams);
    const nextFilters = { ...primaryFilters };
    let page = 2;
    let hasMore = hasBrowsePage(primaryRes.html, page);

    // Pages of a single category contain no rows to filter out
    const extCat = imdbId || filters.extCat ? "" : inferExtCatFromTorznabCat(catParam);
    if (extCat) {
      nextFilters.extCat = extCat;
      page = 1;
    }

    const budgetMs = Math.min(Number(config.requestTimeoutMs || 120000), MAX_FOLLOWUP_BUDGET_MS);
    const deadline = performance.now() + budgetMs;
    const reachable = offset < (1 + MAX_FOLLOWUP_PAGES) * MAX_PAGE_SIZE;
    let fetched = 0;
    let unmatchedPages = 0;

    while (reachable && hasMore && filtered.length < offset + limit) {
      if (req && (req.destroyed || req.aborted)) break;
      if (fetched >= MAX_FOLLOWUP_PAGES) {
        warn("[api] follow-up page cap reached:", MAX_FOLLOWUP_PAGES);
        break;
      }
      if (performance.now() >= deadline) {
        warn("[api] follow-up time budget reached:", `${budgetMs}ms`);
        break;
      }

      try {
        const r = await fetchBrowse(q, imdbId, { ...nextFilters, page: String(page) });
        const pageItems = parseResults(r.html, req, r.baseUrl).map(it => (imdbId ? { ...it, imdbId } : it));
        const parsedCount = parsed.length;
        const filteredCount = filtered.length;
        // The first single-category page may only repeat rows of the mixed first page
        const restart = Boolean(extCat) && page === 1;
        parsed = mergeSearchItems(parsed, pageItems);
        filtered = filterItemsByCategory(parsed, catParam);
        fetched++;
        page++;
        hasMore = hasBrowsePage(r.html, page);

        if (parsed.length === parsedCount && !restart) break;
        unmatchedPages = filtered.length === filteredCount ? unmatchedPages + 1 : 0;
        if (catParam && !extCat && unmatchedPages >= 2) break;
      } catch (e) {
        warn("[api] next page fetch ignored:", e.message || e);
        break;
      }
    }
  }

  const resolved = resolveItemCategories(filtered, catParam, t);
  return paginateItems(resolved, searchParams);
}

async function handleApi(req, res, u) {
  const config = getConfig();
  const t = (u.searchParams.get("t") || "search").toLowerCase();
  const isJson = (u.searchParams.get("o") || "").toLowerCase() === "json";

  if (t === "caps") {
    if (isJson) {
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(torznabCapsJson(), null, 2));
    }
    return send(res, 200, "application/xml; charset=utf-8", torznabCapsXml());
  }

  if (!apiKeyOk(u.searchParams)) {
    return sendTorznabError(res, 403, 100, "Invalid API key", isJson);
  }

  if (t === "search" || t === "movie" || t === "tvsearch") {
    const imdbEnabled = config.enableImdbSearch !== false;
    const { rawImdbParam, unsupportedIdOnly } = extractSearchInputs(u.searchParams);

    if (imdbEnabled && rawImdbParam && !normalizeImdbId(rawImdbParam)) {
      return sendTorznabError(res, 400, 201, "Incorrect parameter (imdbid)", isJson);
    }

    if (unsupportedIdOnly) {
      if (isJson) {
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(torznabResultsJson([]), null, 2));
      }
      return send(res, 200, "application/rss+xml; charset=utf-8", torznabResultsXml([]));
    }

    try {
      const items = await searchTorznabItems(req, u.searchParams);

      if (isJson) {
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(torznabResultsJson(items), null, 2));
      }
      return send(res, 200, "application/rss+xml; charset=utf-8", torznabResultsXml(items));
    } catch (e) {
      error("[api]", e && e.stack ? e.stack : e);
      return sendTorznabError(res, 500, 900, String(e.message || e), isJson);
    }
  }

  return sendTorznabError(res, 400, 200, "Unsupported function", isJson);
}

module.exports = {
  fetchBrowse,
  resolveImdbTitle,
  torznabCapsXml,
  torznabCapsJson,
  torznabErrorXml,
  torznabErrorJson,
  torznabResultsXml,
  torznabResultsJson,
  apiKeyOk,
  searchTorznabItems,
  handleApi
};
