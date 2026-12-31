# Changelog

## 1.1.3 — 2026-12-31

- **Byparr / Stateless Solver Compatibility (`src/flaresolverr.js`, `src/warm.js`, `server.js`, `src/ui/*`)** ([Issue #9](https://github.com/huseyincig/extto-torznab-proxy/issues/9)):
  - Solver capability is detected automatically, with no new setting. A root URL probe has three results: `stateless` (redirect to `/docs`, Byparr), `sessions` (FlareSolverr greeting), or `unknown`.
  - A `stateless` probe, or a refused `sessions.create` on an `unknown` solver followed by a usable sessionless `request.get`, switches the proxy to stateless requests. `501 Not Implemented` does the same for any solver.
  - FlareSolverr startup hiccups never latch stateless mode: when the root identifies FlareSolverr, one sessionless request may bridge the failure but sessions are not given up. `429` and `503` from `sessions.create`, transport errors, and timeouts never change the mode.
  - In stateless mode, `request.get` is sent without `session`, `sessionName` is unused, and failed requests go to mirror failover without a session reset and retry. The capability is re-checked after 60 minutes or when `flaresolverrUrl` changes.
  - A solver that already created a session stays persistent unless it answers `501` or the root probe shows that Byparr has replaced it at the same URL, which is detected automatically.
  - `/health` adds `sessionMode` (`unknown` / `persistent` / `stateless`), `solverReady`, and `warmScheduled`.
  - `/session/reset` answers `200` with `{ ok: true, sessionReset: false, sessionMode: "stateless" }` only on a positive Byparr probe or HTTP `501` from `sessions.create`. Other FlareSolverr faults are returned as errors.
  - The Web UI shows a **Stateless** session badge (2 new strings).
  - Periodic background warm runs are skipped while stateless, and the Web UI shows `Warm: Off`, matching `warmScheduled: false` in `/health`. The startup warm run and manual `/warm` still work. After the 60-minute latch expires, warm is scheduled again and re-probes the solver.
- **IMDb Link Extraction & HTML Parsing Hardening (`src/parser.js`)** ([PR #10](https://github.com/huseyincig/extto-torznab-proxy/pull/10)):
  - Row-level IMDb IDs are now found in HTML-escaped links (`&amp;imdb_id=tt...`).
  - IMDb IDs and pager links are read only from real `<a href>` values, so escaped title text cannot fake them.
  - In hybrid IMDb searches, title-search rows carry only the IMDb ID linked in their own EXT row.
  - Anchor and attribute parsing is quote-aware: a `>` or attribute-like text inside a quoted value does not end the tag or count as another attribute.
  - `xmlEscape()` (`src/utils.js`) also strips the XML 1.0 non-characters `\uFFFE` / `\uFFFF` and unpaired surrogates.
- **Raw Published Release Titles (`src/parser.js`, `src/stremio.js`)** ([PR #11](https://github.com/huseyincig/extto-torznab-proxy/pull/11)):
  - Torznab XML and JSON titles now keep the name as published on EXT, including dots and underscores. HTML entities are decoded, inline tags (search highlighting) are removed, line/block breaks become spaces, and control characters and repeated whitespace are collapsed.
  - Stremio stream titles and TV detection still use the readable (normalized) form, and `<...>` that is part of a name is kept.
  - **Upgrade note:** if your RSS rules (qBittorrent, autobrr, etc.) use title regexes that expect spaces between words, update them to also match dots and underscores (e.g. `Show[ ._]Name`).
- **Optional Magnet Enclosures (`src/torznab.js`, `src/config.js`, `server.js`, `src/ui/*`)** ([Issue #6](https://github.com/huseyincig/extto-torznab-proxy/issues/6), requested by [@luisbc92](https://github.com/luisbc92)):
  - New `magnetEnclosures` setting (`MAGNET_ENCLOSURES`, default `false`): when a magnet is already cached, the Torznab XML and JSON `<enclosure>` URL is the normalized `magnet:?` URI.
  - On a cold cache, or if the cached value is invalid, the enclosure stays on `/download`. No extra upstream lookups are made.
  - `<link>`, `magneturl`, and `infohash` are unchanged.
  - Available as a Web UI checkbox (2 new strings, 131 keys per language) and reported as `magnetEnclosures` in `/health`.
- **Verification**: **111 / 111** automated unit & integration tests passing (`npm test`). `magnetEnclosures` is covered by these automated tests only. Live sandbox acceptance on 31 December 2026 was run against:
  - **Byparr `v3.1.1`** (real Firefox engine): `301 /docs` auto-detection, Torznab raw titles + `&amp;imdb_id=`, fast magnet cookie reuse, Stremio titles keeping `<3>`, stateless `/session/reset` `200`, and Chrome 153 `Session: Stateless` / `Warm: Off`.
  - **FlareSolverr `v3.5.2`** (persistent session lifecycle), **Prowlarr `v3.1.0.5799`**, **Sonarr `v4.0.20.3014`**, **Radarr `v7.0.3.10918`**, **qBittorrent `v5.3.1`** (plugin `v1.1.3`, pipe-URL search, `nova2dl.py`, RSS), **Stremio** addon routes, and **Headless Chrome 153** Web UI (0 console/page errors).
- **Acknowledgments**: Special thanks to [@maryo](https://github.com/maryo) for [PR #10](https://github.com/huseyincig/extto-torznab-proxy/pull/10) and [PR #11](https://github.com/huseyincig/extto-torznab-proxy/pull/11), to [@botwife](https://github.com/botwife) for reporting [Issue #9](https://github.com/huseyincig/extto-torznab-proxy/issues/9), and to [@luisbc92](https://github.com/luisbc92) for [Issue #6](https://github.com/huseyincig/extto-torznab-proxy/issues/6).

## 1.1.2 — 2026-12-31

- **True Upstream Pagination (`src/torznab.js`, `src/parser.js`, `src/search-query.js`)**:
  - Searches without an explicit `page` request `page_size=100` and load further `/browse/` pages only while `offset` + `limit` is not yet covered.
  - Single-category Movies, TV, or Anime searches (without `imdbid` or a native category) fill later results from that category's EXT feed.
  - Fixed native EXT category requests (`cat=1..8`, `cat=10`) so their results are no longer filtered again as Torznab categories.
- **Pagination Guards**:
  - At most 10 follow-up pages per request; offsets of `1100` or more fetch none.
  - No new follow-up fetch starts after the time budget (`requestTimeoutMs`, capped at 60 seconds) is spent or once the client has disconnected; a fetch already running is not cut off.
  - Stops early on a page with no new items (the first single-category page is exempt) or, when `cat` is filtered locally, after two consecutive pages without a category match.
- **Hybrid IMDb First Page**: The first 100 results reserve 50 slots for the primary IMDb query, 25 for season packs, and 25 for title matches; unused slots go to the remaining rows.
- **Activity-Based Warm Scheduling (`src/warm.js`, `src/flaresolverr.js`)**:
  - `warmIntervalMinutes` is now counted from the last successful FlareSolverr page fetch, so recent activity postpones the background warm run.
  - Elapsed time uses a monotonic clock, a due run is deferred while FlareSolverr requests are queued or running (`fsBusy`), session destroy/reset clears the last-fetch time, and a timer generation guard prevents duplicate timers after a reschedule.
  - A hand-edited `warmIntervalMinutes` is clamped to `1`–`1440` at runtime.
- **Verification**: **67 / 67** automated unit & integration tests passing (`npm test`), plus live sandbox acceptance on 31 December 2026 against **Prowlarr `v3.1.0.5799`**, **Sonarr `v4.0.20.3014`**, **Radarr `v7.0.3.10918`**, **qBittorrent `v5.3.1`** (`installPlugin`, pipe-URL search, `nova2dl.py`, RSS), **FlareSolverr `v3.5.2`** (session lifecycle), **Stremio** addon routes, PR #7 live multi-page pagination, and **Headless Chrome 153** Web UI (0 console/page errors).
- **Acknowledgments**: Special thanks to [@maryo](https://github.com/maryo) for [PR #7](https://github.com/huseyincig/extto-torznab-proxy/pull/7) and [PR #8](https://github.com/huseyincig/extto-torznab-proxy/pull/8).

## 1.1.1 — 2026-12-16

- **Core Runtime, Parser & Failover Bug Fixes**:
  - **Non-BMP / Emoji Magnet Fix (`src/magnet.js`):** Switched `normalizeMagnet()` to Unicode-aware `/[^\x21-\x7E]/gu` so emoji and non-BMP characters in magnet display names never throw `URIError` on lone surrogates.
  - **FlareSolverr 4xx Failover & Session Safety (`src/flaresolverr.js`, `src/warm.js`, `server.js`):** Rejected upstream HTTP `>= 400` (e.g. `429`/`403`/`404`) in `fetchHtmlViaFlaresolverr()` so mirror failover triggers instead of caching error pages; serialized `/session/reset` and idle cleanup behind `withFsLock()`; recreated the session cleanly on `/session/reset`; destroyed stale session names when `sessionName` changes; and cleared `magnetCache` when `baseUrl` changes.
  - **Size, Month-End Date, Entity & Category Parser Fixes (`src/parser.js`, `src/utils.js`, `src/search-query.js`):** Fixed thousands-comma sizes without decimals (`1,500 MB`, `1,234,567 KB`, European `1.234,5 GB`); fixed month-end relative age rollover (e.g. March 31 − 1 month $\rightarrow$ Feb 28 instead of March 3); converted `decodeEntities()` to single-pass decoding (`&#38;lt;` $\rightarrow$ `&lt;`); fixed explicit non-video `cat` filtering (`cat=3000`); treated disabled/invalid `{ImdbId:...}` tokens as `unsupportedIdOnly` instead of RSS Sync; defaulted `order="desc"` when `sort` is set; and included `with_adult` in `hasFilters`.
  - **Cache, Stremio & IMDb Resource Hygiene (`src/cache.js`, `src/stremio.js`, `src/torznab.js`):** Fixed `setLimitedCache()` to shrink oversized caches via a `while` loop; safely handled malformed percent-encoding in Stremio routes (JSON `404` with CORS instead of `500`); and canceled unread bodies on non-OK IMDb responses.
- **Security Hardening (`server.js`, `src/config.js`, `src/utils.js`, `src/flaresolverr.js`, `src/magnet.js`, `src/torznab.js`)**:
  - Upgraded `randomApiKey()` to true 192-bit entropy (`crypto.randomBytes(24)`), shared `constantTimeKeyMatch()` across both `/api` and `/stremio/*`, prevented blank `/settings` submissions from clearing the active API key, enforced `http:`/`https:` URL validation and documented numeric bounds clamping, added cross-site browser CSRF protection (`Sec-Fetch-Site` / `Origin`) on management mutations, enforced same-origin redirect validation on `fetchHtmlDirect()`, hardened `/download` path checks against double-encoded traversal, and redacted any URL credentials in logs and `/health`.
- **Web UI, qBittorrent Plugin, CI & Governance Polish (`src/ui/*`, `src/qbittorrent-plugin.js`, `Dockerfile`, `.github/workflows/*`, `PRIVACY.md`, `SECURITY.md`, `README.md`)**:
  - Preserved custom `baseUrl` values in the Web UI `<select>` dropdown; paused auto-refresh while editing settings or running actions; prevented copy buttons from sticking on `"Copied"`; added inline SVG favicon + `GET /favicon.ico` (`204`) for zero browser console errors; and fixed mobile flex header wrapping, `stremio://` `target` attribute, and French/Polish i18n typos.
  - Redirected `/qbittorrent-plugin.py` (`302`) to canonical `/extto_torznab_proxy.py` for qBittorrent Web-link installs, escaped `|` as `%7C` in plugin URL fields for **qBittorrent `v5.3.0+`** `novaprinter.py` compatibility (`#24933`), ensured UTC timestamps on naive RFC 2822 dates in `extto_torznab_proxy.py`, and added live behavioral Python 3 `download_torrent()` testing.
  - Added `Dockerfile` `HEALTHCHECK` and `.dockerignore`; upgraded GitHub Actions to native Node 24 majors (`checkout@v7`, `setup-node@v7`, Docker actions `v4/v6/v7`), added `paths-ignore` for docs-only pushes and `concurrency` guards; and added `PRIVACY.md` (GDPR / KVKK / CCPA), `SECURITY.md`, and legal/testing disclaimers in `README.md`.
- **Verification**: **52 / 52** automated unit & integration tests passing (`npm test`), plus live end-to-end verification against **Prowlarr `v3.1.0.5799`**, **Sonarr `v4.0.20.3014`**, **Radarr `v7.0.3.10918`**, **qBittorrent `v5.3.1`** (live Web-link plugin install, pipe-URL search, `nova2dl.py`, RSS feed), **FlareSolverr `v3.5.2`** (session creation, search, fast magnet, `sessionName` rename + `/session/reset` cleanup), **Stremio** addon routes, and **Headless Chrome 153** Web UI interaction & mobile layout checks (0 console/page errors).

## 1.1.0 — 2026-12-16

- **Modular Single-Responsibility Architecture (`server.js`, `src/*`, `test/*`, `Dockerfile`)**:
  - Split the 4,512-line monolithic `server.js` into focused zero-dependency modules under `src/` (`config.js`, `utils.js`, `cache.js`, `flaresolverr.js`, `search-query.js`, `parser.js`, `torznab.js`, `magnet.js`, `warm.js`, `qbittorrent-plugin.js`, `stremio.js`, and `ui/{i18n.js,page.js,client.js,styles.css}`) while keeping `server.js` as a slim HTTP router and 100% backwards-compatible `module.exports` facade.
  - Extracted browser UI JavaScript into a real `src/ui/client.js` file (eliminating template-literal regex escaping hazards permanently) and split `test/server.test.js` into 5 focused test suites (`parser`, `search-query`, `torznab-api`, `stremio`, `webui`).
- **Automatic Mirror Failover (`src/flaresolverr.js`, `src/config.js`)**:
  - Added declarative `fallbackBaseUrls` (default: `["https://ext.to"]`, configurable via Web UI and `FALLBACK_BASE_URLS`). When the primary `baseUrl` returns `5xx`, network error, timeout, or invalid/challenged HTML, the proxy automatically fails over to the next healthy mirror (cached for 15 minutes, exposed as `activeBaseUrl` in `/health`) and restores the primary mirror when TTL expires.
- **Fast Search-Page Magnet Resolution + Detail Fallback (`src/magnet.js`, `src/torznab.js`, `src/cache.js`)**:
  - Captures `window.searchPageToken` + CSRF token and session cookies from `/browse/` responses into `searchTokenCache`.
  - On `/download`, attempts fast `POST /ajax/getSearchMagnet.php` without loading the torrent detail page in FlareSolverr, and seamlessly falls back to the detail page + `/ajax/getTorrentMagnet.php` (+ inline `magnet:?`) flow on token expiry or challenge.
- **One-Click qBittorrent Search Engine Plugin (`GET /extto_torznab_proxy.py`, `src/qbittorrent-plugin.js`)**:
  - Serves a ready-to-install Python 3 qBittorrent Search Plugin (`extto_torznab_proxy.py`) installable both as a local file and directly via qBittorrent's **Web link** dialog (with `/qbittorrent-plugin.py` kept as an alias), pre-configured with the instance's `publicUrl` and `apiKey`, custom `download_torrent()` handling for `302 -> magnet:` redirects (verified live inside **qBittorrent `v5.3.1`** and `nova2.py` / `nova2dl.py`), and a localized **qBittorrent Plugin (.py)** download button in the Web UI (all 8 languages, 127 keys per language).
- **Built-in Stremio P2P Addon + `AIOStreams` / `StremThru` / `autobrr` / `cross-seed` Compatibility (`src/stremio.js`, `src/torznab.js`, `src/magnet.js`)**:
  - Added a built-in zero-dependency **Stremio P2P Addon** (`/stremio/<apikey>/manifest.json` & `/stremio/<apikey>/stream/:type/:id.json`) with CORS headers, constant-time API key verification, `STREMIO_ENABLED` / `STREMIO_MAX_STREAMS` configuration, and one-click copy / `stremio://` install button in the Web UI.
  - Automatically emits `<torznab:attr name="infohash" value="..." />` (40-char hex, converting base32 `btih` when needed) and `<torznab:attr name="magneturl" value="magnet:?..." />` (preserving tracker lists for `AIOStreams`) whenever a torrent's magnet is already in `magnetCache`.
  - Added standard Torznab JSON output (`o=json`) across `t=caps`, `t=search`, `t=movie`, `t=tvsearch`, and error responses.
- **Optional `tryDirectFirst` & Cookie/Redirect Security Hardening (`src/flaresolverr.js`, `src/magnet.js`)**:
  - Added `tryDirectFirst` (default: `false`, configurable via Web UI and `TRY_DIRECT_FIRST`) to try direct HTTP first and immediately fall back to the persistent FlareSolverr session on Cloudflare `cf-mitigated: challenge` / `403` / `503`.
  - Hardened `cookiesToHeader()` with RFC 6265 name/value validation and `domain`/`path`/`secure` target matching, and hardened magnet AJAX `POST` calls with `redirect: "error"` and explicit `cf-mitigated: challenge` detection.
- **Verification**: 49/49 automated unit & integration tests (`npm test`) plus live end-to-end acceptance across **Prowlarr `v3.0.2.5780`**, **Sonarr `v4.0.20.3014`**, **Radarr `v7.0.3.10918`**, **AIOStreams `v2.39.2`**, **Stremio Web `v6.2.0` + Stremio Streaming Server `v4.20.8`** (live 1080p P2P playback), and official qBittorrent `nova3` (`nova2.py` + `nova2dl.py`) execution of `/qbittorrent-plugin.py`.

## 1.0.8 — 2026-11-30

- **Fixed `"0 minutes"` Release Age Parsing on Real EXT Tables (`server.js`)**:
  - Real EXT `/browse/` rows wrap cell labels inside `<span class="add-block">Age</span><span title="14 November 2026">2 weeks</span>`. Previously `stripTags()` produced `"Age 2 weeks"`, which failed the relative-date regex and fell back to `Date.now()` (`"0 minutes"` ago) for every release—breaking Sonarr/Radarr age display and Delay Profiles / Minimum Age rules.
  - Added label-aware `extractRowCell()` (`Size`, `Age`, `Seeds`, `Leechs`, with positional `<td>` fallback) and upgraded `parseDateToRfc822()` to use sub-day relative precision (`45 minutes`, `an hour ago`, `3 hours`) for recent uploads and EXT's exact UTC calendar date (`title="dd MMMM yyyy"`, `DD.MM.YYYY`) for multi-day/week/month/year uploads, plus compound ages (`1 year, 2 months`).
- **Fixed Automatic Grabbing / RSS Sync in Sonarr, Radarr & Prowlarr (`server.js`)**:
  - Empty-query RSS Sync requests from Radarr (`t=movie&cat=2000`), Sonarr (`t=tvsearch&cat=5000`, `cat=5070`, `cat=5000,5070`), and Prowlarr (`t=search`) previously fell back to `q=warm`, causing automated RSS polling to only see old titles containing `"warm"` instead of newly uploaded releases.
  - Added `inferExtCatFromTorznabCat()` and `isRssSync` routing so automatic RSS Sync fetches the newest uploads directly (`/browse/?cat=1&sort=age&order=desc` for Movies, `cat=2` for TV, `cat=7` for Anime, and `age=0&sort=age&order=desc` for multi-category RSS), while background `doWarm()` continues to use `q=warm`.
- **Non-Video Category Filtering During Multi-Category RSS Sync (`server.js`)**: Extended `categoryFromRow()` to map `/music/` (`3000`), `/applications/` (`4000`), `/games/` (`4050`), `/xxx/` (`6000`), `/books/` (`7020`), and `/other/` (`8000`), so `filterItemsByCategory()` drops explicit non-video rows during Movies/TV/Anime RSS Sync while keeping truly unclassified (`7000`) season-pack rows for Prowlarr.
- **Row-Level `imdb_id` Extraction (`server.js`)**: Added `extractRowImdbId()` inside `parseResults()` to extract `<a href="...imdb_id=tt...">` links directly from EXT search/RSS rows, improving automatic Sonarr/Radarr release matching during RSS Sync and text searches.
- **Magnet Resolution & Background Timer Resilience (`server.js`)**: Added `extractDetailTokens()` and `extractAjaxMagnet()` to support `<meta name="csrf-token">` fallback alongside `window.csrfToken`, `{ url: "magnet:?..." }` AJAX responses alongside `json.magnet`, and inline `magnet:?` page links; aligned `doWarm()` cache invalidation with `buildBrowsePath(q)` and added `try/catch` protection around the idle session cleanup interval.
- **Verification**: 43/43 unit & regression tests (`npm test`) and 6/6 live end-to-end acceptance checks verified against **Prowlarr `v3.0.2.5780`**, **Sonarr `v4.0.20.3014`**, and **Radarr `v7.0.3.10918`** (including live `RssSync` commands, non-zero `ageMinutes` verification, and 3-format `/download` `302` magnet redirects).

## 1.0.7 — 2026-11-22

- **Torznab EXT Filtering & Sorting Options for qBittorrent RSS & Custom Clients (`server.js`)**: Added `extractBrowseFilters()` and extended `buildBrowsePath()`, `fetchBrowse()`, and `handleApi()` to forward validated EXT `/browse/` filter and sort parameters directly from `/api` requests without requiring a search keyword `q` (closes #5):
  - `user_nick` (alias: `uploader`): Filter torrents by EXT uploader nickname (e.g. `PSA`, `QxR`, `MeGusta`).
  - `sort`: Sort results by `age` (aliases: `created`, `date`, `time`), `seed` (aliases: `seeds`, `seeders`), `leech` (aliases: `leechs`, `leechers`, `peers`), `size`, `files`, or `comments`.
  - `order`: Sort direction (`desc` or `asc`; defaults to `desc` when `sort` is specified).
  - `age`: Upload time window (`0` = Last 24 Hours, `1` = Last 3 Days, `2` = Last Week, `3` = Last 2 Weeks, `4` = Last Month).
  - `ext_cat` (alias: `site_cat`, or `cat` when `1..10`): Native EXT site category ID (`1` = Movies, `2` = TV, `3` = Music, `4` = Games, `5` = Applications, `6` = Books, `7` = Anime, `8` = Other, `10` = XXX), while preserving standard Torznab `cat` filtering (`2000`, `5000`, `5070`).
  - `sub_cat`: Native EXT subcategory ID (`1..999`).
  - `page`: Upstream `/browse/` page number (`1..100`).
  - `with_adult`: Per-request adult content override (`0`/`1` or `false`/`true`) without altering the global Prowlarr/Sonarr/Radarr setting.
- **Keyword-Optional Browse Mode (`server.js`)**: When any filter or sort parameter (`filters.hasFilters`) is present on `/api?t=search`, `extractSearchInputs()` and `buildBrowsePath()` no longer inject the fallback `q=warm` term when `q` is empty, allowing qBittorrent RSS feeds to track an uploader's or category's latest uploads cleanly.
- **Interactive Web UI RSS & Filtered Feed URL Builder (`server.js`)**: Added an interactive **"RSS & Filtered Feed URL Builder (qBittorrent / RSS)"** card to the Web UI (`settingsHtml()`) localized across all 8 supported languages (`en`, `tr`, `es`, `ru`, `pt`, `fr`, `de`, `pl` — 117 keys per language) with live URL generation, one-click clipboard copy, and direct XML feed preview.
- **Acknowledgments**: Special thanks to [@blowfish602](https://github.com/blowfish602) for proposing custom EXT filtering and sorting parameters for qBittorrent RSS feeds in [#5](https://github.com/huseyincig/extto-torznab-proxy/issues/5).
- **Verification**: 39/39 unit & regression tests passing (`npm test`), including inline Web UI `<script>` compilation verification via `vm.Script`.

## 1.0.6 — 2026-11-21

- **Auto-Detected 8-Language Multilingual Web UI (`server.js`)**: Expanded automatic browser language detection (`navigator.languages` / `navigator.language`, `SUPPORTED_UI_LANGS`, `UI_I18N`, `resolveUiLang()`) to support **English (`en`)**, **Turkish (`tr`)**, **Spanish (`es`)**, **Russian (`ru`)**, **Portuguese (`pt`)**, **French (`fr`)**, **German (`de`)**, and **Polish (`pl`)** with 100% key parity across all 82 UI strings.
- **Prowlarr `{ImdbId:...}` & `q=tt...` Token Extraction (`server.js`)**: Added `extractSearchInputs()` to automatically extract IMDb IDs passed inside `q` (`{ImdbId:tt0903747}`, `{ImdbId:903747}`, or `tt0903747`) during Prowlarr searches and trigger the hybrid IMDb + title search pipeline while requiring the `tt` prefix in free text so numeric titles (`90210`, `1917`) are never misclassified.
- **Native Docker Environment Variable Overrides (`server.js`, `examples/docker-compose.yml`)**: Added `applyEnvOverrides()` directly in `loadConfig()` to support `FLARESOLVERR_URL` (for FlareSolverr or compatible services such as Byparr), `BASE_URL`, `PUBLIC_URL`, `SESSION_NAME`, and `API_KEY` environment variables without requiring an external wrapper script.
- **Unsupported External ID Query Guard (`server.js`)**: When a caller queries by an unsupported external ID parameter (`tmdbid`, `tvdbid`, `tvmazeid`, `rid`, `traktid`, `doubanid`) or by `imdbid` while `enableImdbSearch` is disabled—without a title `q`—`/api` now returns an empty Torznab `<channel>` immediately instead of falling back to `q=warm` and returning unrelated `"warm"` torrents.
- **HTML Parser, Date/Size & Reverse Proxy Hardening (`server.js`)**:
  - `decodeEntities()`: Added `safeFromCodePoint()` bounds checking (`0..0x10FFFF`, excluding UTF-16 surrogates `0xD800..0xDFFF`) and case-insensitive entity matching (`/&nbsp;/gi`) so malformed numeric entities (`&#99999999;`) never throw `RangeError`.
  - `parseSizeToBytes()`: Differentiated thousands-separator commas (`1,234.56 MB`) from decimal commas (`1,5 GB`) and guarded against `NaN` so `<size>NaN</size>` is never emitted.
  - `parseDateToRfc822()`: Restricted the fallback `new Date(text)` parser to strings containing a 4-digit year (`19xx` / `20xx`) so bare numbers (`"5"`, `"12"`) are never parsed by V8 as year `2001`.
  - `toRelativeTorrentPath()`: Normalized absolute mirror URLs (`https://ext.to/...`) in `findTorrentAnchor()` and `parseResults()` to relative pathnames so cross-mirror links are never dropped.
  - `getPublicBaseUrl()`: Added `X-Forwarded-Proto` (`https`/`http`) and `X-Forwarded-Host` support for reverse proxy deployments when `publicUrl` is empty.
  - `/warm`, `/cache/clear`, `/session/reset` & `saveConfig()`: Enabled both `GET` and `POST` methods on action endpoints, included `imdbTitleCache` in cache eviction/clearing, cleared stale search cache on `baseUrl`/`publicUrl` changes, and stopped the warm timer immediately when `warmEnabled` is unchecked.
- **GitHub Actions Buildx Caching (`.github/workflows/docker-image.yml`, `.github/workflows/docker-publish.yml`)**: Added `cache-from: type=gha` and `cache-to: type=gha,mode=max` to accelerate multi-arch container builds.
- **Acknowledgments**: Special thanks to [@ryandash](https://github.com/ryandash) for the ideas around Prowlarr `{ImdbId:...}` / `q=tt...` query token handling, `FLARESOLVERR_URL` environment variable configuration for FlareSolverr-compatible endpoints (such as Byparr), and GitHub Actions Buildx caching.
- **Verification**: 37/37 unit & regression tests passing (`npm test`).

## 1.0.5 — 2026-11-21

- **Hybrid IMDb + Title Search Architecture (`server.js`)**: When `imdbid` is queried (`t=tvsearch` or `t=movie`), the proxy now combines three search strategies and deduplicates by torrent ID (`mergeSearchItems`):
  1. Primary `imdb_id=tt...` + query token (`Sxx` / `SxxExx`).
  2. Secondary `imdb_id=tt...` full-pack lookup (without `q=Sxx`) during season searches so `"Season X Complete"` packs are never filtered out by `Sxx` text matching.
  3. Automatic IMDb title & year resolution (`resolveImdbTitle`, cached 24h in `imdbTitleCache`) + text query fallback (`Breaking Bad S01`, `Dune Part Two 2024`) when Sonarr/Radarr Tier 0 omits `q`, ensuring uploads on the site that lack an IMDb database link are still returned while attaching `<torznab:attr name="imdb">` only to IMDb-verified rows.
- **Unclassified (`7000`) Category Resolution for Prowlarr (`server.js`)**: Added `resolveItemCategories()` and expanded `categoryFromRow()` (supporting both relative and full-domain `/movies/`, `/tv/`, `/anime/` links). Unclassified rows (`7000`) that pass through `filterItemsByCategory()` are now mapped to advertised Torznab categories (`2000`, `5000`, `5070`) based on query context and title structure (`S01`, `Season 1`, `S01E01`) so Prowlarr's `ReleaseSearchService.cs` (`line 222`) never drops them.
- **Web UI `enableImdbSearch` Toggle (`server.js`, `examples/config.example.json`)**: Added a persistent **Enable IMDb ID search (`imdbid`)** checkbox (`enableImdbSearch: true` by default) to the Web UI settings card with full Turkish and English translations, controlling whether `imdbid` is advertised in `/api?t=caps` and processed in `/api`.
- **Torznab Pagination (`offset` & `limit`) (`server.js`)**: Updated `<limits max="100" default="100" />` in `torznabCapsXml()` and added `paginateItems()` in `handleApi()` to slice results accurately by `offset` and `limit`, preventing Prowlarr/Sonarr/Radarr from executing redundant multi-page fetch loops.
- **Season-to-Episode Upgrade & Daily Series Support (`server.js`)**:
  - `buildSearchQuery()` now upgrades season-only tokens in `q` (`Season 2` / `S02`) to `S02E04` when both `season=2` and `ep=4` parameters are provided.
  - `buildTvToken()` now formats Sonarr daily series queries (`season=YYYY&ep=MM/DD`) into `YYYY.MM.DD` instead of `S2026E1118`.
- **Audio Channel, Video Codec & Date Dot Preservation (`server.js`)**: Updated `normalizeTitle()` to preserve dots inside audio channels (`5.1`, `7.1`, `2.0`, `DDP5.1`, `AAC2.0`, `DD+5.1`), video codecs (`H.264`, `H.265`), and daily episode dates (`YYYY.MM.DD`).
- **Public Tracker Freeleech Attributes (`server.js`)**: Added `<torznab:attr name="downloadvolumefactor" value="0" />` and `<torznab:attr name="uploadvolumefactor" value="1" />` to `torznabResultsXml()`.
- **Verification**: 29/29 unit & regression tests (`npm test`) and live end-to-end acceptance verified against **Prowlarr `v3.0.2.5780`**, **Sonarr `v4.0.20.3014`**, and **Radarr `v7.0.3.10918`**.

## 1.0.4 — 2026-11-21

- **IMDb ID (`imdbid`) Search Support (`server.js`)**: Added `imdbid` (`tt1234567` and numeric `1234567`) support for `movie-search` and `tv-search` in `/api?t=caps` and `/api`, normalizing IDs via `normalizeImdbId()`, forwarding `imdb_id=tt...` to upstream `/browse/`, emitting `<torznab:attr name="imdb">` / `<torznab:attr name="imdbid">`, and returning Torznab error `201` on malformed `imdbid` parameters (closes #3).

## 1.0.3 — 2026-11-18

- **Torznab Capabilities Category Alignment (`server.js`)**: Restricted advertised Torznab `<categories>` in `/api?t=caps` to Movies (`2000`), TV (`5000`), and Anime (`5070`) for clean Prowlarr indexer synchronization with Sonarr and Radarr.

## 1.0.2 — 2026-11-18

- **FlareSolverr Diagnostics & Parser Hardening (`server.js`)**: Surfaced underlying `cause.code` (`ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`) and target URLs on FlareSolverr connection failures, serialized FlareSolverr session operations via `withFsLock()`, fixed relative age parsing in `parseDateToRfc822()`, fixed comma-formatted seeders/leechers (`1,234`), hardened `decodeEntities()` and `xmlEscape()`, and prevented `setLimitedCache()` from evicting unrelated keys on updates (addresses #2).

## 1.0.1 — 2026-09-28

- **RFC 7230 Magnet `Location` Header Normalization (`server.js`)**: Added `normalizeMagnet()` to strip control characters and percent-encode non-ASCII characters in resolved magnet URIs without double-encoding existing tracker parameters, preventing `TypeError [ERR_INVALID_CHAR]: Invalid character in header content ["Location"]` crashes on `/download` redirects (fixes #1).

## 1.0.0 — 2026-06-03

- **Initial Release**: Self-hosted Generic Torznab proxy for EXT-style torrent search pages with persistent FlareSolverr session management, automated warm timer, separate search and magnet LRU caches, on-demand magnet resolution, and bilingual (TR/EN) Web UI.
