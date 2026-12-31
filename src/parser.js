const { getConfig, PORT } = require("./config");
const { log, normalizeBaseUrl, decodeEntities, stripTags, getPublicBaseUrl } = require("./utils");
const { normalizeImdbId } = require("./search-query");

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
  return formatReadableTitle(stripTags(s));
}

// For already-decoded text such as item.title, where "<...>" is part of the name
function formatReadableTitle(s) {
  const placeholders = [];
  const protect = (match) => {
    const token = `__DOT_TOKEN_${placeholders.length}__`;
    placeholders.push(match);
    return token;
  };

  let out = String(s || "")
    .replace(/_/g, " ")
    .replace(/\b(?:19|20)\d{2}\.\d{2}\.\d{2}\b/g, protect)
    .replace(/\bH\.26[45]\b/gi, protect)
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
    if (numStr.lastIndexOf(",") > numStr.lastIndexOf(".")) {
      numStr = numStr.replace(/\./g, "").replace(",", ".");
    } else {
      numStr = numStr.replace(/,/g, "");
    }
  } else if (numStr.includes(",")) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/,/g, "");
    } else if ((numStr.match(/,/g) || []).length === 1) {
      numStr = numStr.replace(",", ".");
    } else {
      numStr = numStr.replace(/,/g, "");
    }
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

function subtractCalendarMonths(d, months) {
  const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d.getUTCDate(), maxDay);
  d.setUTCFullYear(targetYear, targetMonth, clampedDay);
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
      subtractCalendarMonths(d, amount);
      hasDayOrLonger = true;
    } else if (unit === "y" || unit.startsWith("yr") || unit.startsWith("year")) {
      subtractCalendarMonths(d, amount * 12);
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

  if (rel && rel.isSubDay) {
    return new Date(rel.ms).toUTCString();
  }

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

// An opening <a> tag; a ">" inside a quoted attribute does not end it
const ANCHOR_OPEN = `<a\\b(?:[^>"']|"[^"]*"|'[^']*')*>`;

// Tags are located in the raw HTML and only the href value is decoded, so escaped
// text never turns into markup
function extractAnchorHrefs(html) {
  return Array.from(String(html || "").matchAll(new RegExp(ANCHOR_OPEN, "gi")), ([tag]) => attr(tag, "href"));
}

function findAnchorHref(html, re) {
  for (const href of extractAnchorHrefs(html)) {
    const m = href.match(re);
    if (m) return m;
  }
  return null;
}

function extractRowImdbId(row) {
  const m = findAnchorHref(row, /[?&]imdb_id=(tt\d{5,10})(?:[&#]|$)/i);
  return m ? normalizeImdbId(m[1]) : "";
}

// Reads the attributes of the first tag in order, consuming whole quoted values,
// so text inside one value is never taken for another attribute
function attr(tag, name) {
  const s = String(tag || "");
  const open = s.match(/<[a-z][^\s/>]*/i);
  if (!open) return "";

  const re = /[\s/]*([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'][^\s>]*)))?/y;
  re.lastIndex = open.index + open[0].length;

  let m;
  while ((m = re.exec(s))) {
    if (m[1].toLowerCase() === name.toLowerCase()) {
      return decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    }
  }
  return "";
}

function toRelativeTorrentPath(href) {
  const config = getConfig();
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
  const re = new RegExp(`${ANCHOR_OPEN}[\\s\\S]*?<\\/a>`, "gi");
  const openTag = new RegExp(ANCHOR_OPEN, "i");
  let m;

  while ((m = re.exec(row))) {
    const a = m[0];
    const cls = attr(a, "class");
    const href = attr(a, "href");

    if (cls && cls.split(/\s+/).includes("torrent-title-link") && href) {
      const text = a.replace(openTag, "").replace(/<\/a>/i, "");
      return { href, text };
    }
  }

  re.lastIndex = 0;
  while ((m = re.exec(row))) {
    const a = m[0];
    const href = attr(a, "href");
    const rel = toRelativeTorrentPath(href);

    if (rel && /^\/.+-\d+\/?$/.test(rel)) {
      const text = a.replace(openTag, "").replace(/<\/a>/i, "");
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
    const requestedBuckets = new Set(rawCats.map(c => Math.floor(c / 1000) * 1000));
    return items.filter(item => {
      if (rawCats.includes(item.category)) return true;
      return requestedBuckets.has(Math.floor(item.category / 1000) * 1000);
    });
  }

  return items.filter(item => {
    if (item.category === 2000) return allowMovies;
    if (item.category === 5070) return allowAnime;
    if (item.category === 5000) return allowTv;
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

  if (rawCats.length > 0 && !allowMovies && !allowTv && !allowAnime) {
    return items;
  }

  return items.map(item => {
    if (!item || item.category !== 7000) {
      return item;
    }

    const looksLikeTv = /\b(?:S\d{1,2}(?:E\d{1,3})?|Season\s+\d{1,2}|\d{1,2}x\d{2,3}|(?:19|20)\d{2}\.\d{2}\.\d{2})\b/i.test(formatReadableTitle(item.title));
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

function parsePaging(params) {
  const rawOffset = Number(params.get("offset") || 0);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  const rawLimit = params.has("limit") ? Number(params.get("limit")) : 100;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.min(100, Math.floor(rawLimit)) : 100;

  return { offset, limit };
}

function paginateItems(items, params) {
  if (!params) return items;
  const { offset, limit } = parsePaging(params);
  return items.slice(offset, offset + limit);
}

// An out-of-range page returns the last page again, so look for the pager link
function hasBrowsePage(html, page) {
  return findAnchorHref(html, new RegExp(`[?&]page=${page}(?!\\d)`, "i")) !== null;
}

// Inline tags (search highlighting) vanish, line and block breaks separate words
function extractReleaseTitle(html) {
  const spaced = String(html || "").replace(/<br\b[^>]*>|<\/?(?:div|p|li)\b[^>]*>/gi, " ");
  return stripTags(spaced, "").replace(/[\x00-\x1F\x7F\s]+/g, " ").trim();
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

function parseResults(html, req, baseOverride = "") {
  const config = getConfig();
  const rows = getRows(html);
  const items = [];
  const effectiveBase = normalizeBaseUrl(baseOverride || config.baseUrl);

  for (const row of rows) {
    const found = findTorrentAnchor(row);
    if (!found) continue;

    const category = categoryFromRow(row);

    let relPath = toRelativeTorrentPath(found.href);
    const title = extractReleaseTitle(found.text);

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

    const publicBase = getPublicBaseUrl(req, config, PORT);
    const downloadUrl = `${publicBase}/download?id=${encodeURIComponent(id)}&path=${encodeURIComponent(relPath)}`;
    const commentsUrl = effectiveBase + relPath;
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

module.exports = {
  getRows,
  getTds,
  normalizeTitle,
  formatReadableTitle,
  parseSizeToBytes,
  parseRelativeAge,
  parseAbsoluteCalendarDate,
  parseDateToRfc822,
  categoryFromRow,
  extractRowImdbId,
  attr,
  toRelativeTorrentPath,
  findTorrentAnchor,
  filterItemsByCategory,
  resolveItemCategories,
  mergeSearchItems,
  parsePaging,
  paginateItems,
  hasBrowsePage,
  extractRowCell,
  parseResults
};
