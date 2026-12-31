# 🌐 EXT Torznab Proxy

[![Release](https://img.shields.io/github/v/release/huseyincig/extto-torznab-proxy?color=3b82f6&logo=github&logoColor=white)](https://github.com/huseyincig/extto-torznab-proxy/releases)
[![GHCR Image](https://img.shields.io/badge/GHCR-ghcr.io%2Fhuseyincig%2Fextto--torznab--proxy-2496ed?logo=docker&logoColor=white)](https://github.com/huseyincig/extto-torznab-proxy/pkgs/container/extto-torznab-proxy)
[![Prowlarr: v3.1.0.5799 Verified](https://img.shields.io/badge/Prowlarr-v3.1.0.5799%20verified-10b981?logo=checkmarx&logoColor=white)](#verification--live-stack-acceptance)
[![Sonarr: v4.0.20.3014 Verified](https://img.shields.io/badge/Sonarr-v4.0.20.3014%20verified-10b981?logo=sonarr&logoColor=white)](#verification--live-stack-acceptance)
[![Radarr: v7.0.3.10918 Verified](https://img.shields.io/badge/Radarr-v7.0.3.10918%20verified-10b981?logo=radarr&logoColor=white)](#verification--live-stack-acceptance)
[![Tests: 111/111 Passing](https://img.shields.io/badge/Tests-111%2F111%20Passing-339933?logo=githubactions&logoColor=white)](test/)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Dependencies: zero](https://img.shields.io/badge/dependencies-zero-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A self-hosted, zero-dependency **Generic Torznab** gateway and **Stremio P2P addon** for EXT-style torrent search pages (`extranet.torrentbay.st`, `ext.to`). It connects them to **Prowlarr**, **Sonarr**, **Radarr**, **qBittorrent**, **Stremio** (native P2P or **AIOStreams** / **StremThru**), **autobrr**, and **cross-seed**, with no custom Prowlarr YAML definitions.

> [!TIP]
> **Contributions welcome!** Every self-hosted stack is a little different: Prowlarr, Sonarr/Radarr, qBittorrent, Gluetun or another VPN, FlareSolverr, Byparr, Stremio, and more. Bug reports, edge-case fixes, and pull requests from people running their own setups are what make this tool genuinely useful for everyone. See [Contributing](#contributing).

![EXT Torznab Proxy Web UI Dashboard](docs/assets/webui-preview.png)

**Get running:** [Quick Start](#quick-start) · [Key Features](#key-features) · [Client Setup](#client-setup) · [FlareSolverr vs. Byparr](#flaresolverr-vs-byparr)

**Reference:** [Configuration](#configuration-reference) · [API](#api-reference) · [Verification](#verification--live-stack-acceptance) · [Architecture](#project-layout--architecture) · [Contributing](#contributing) · [Privacy, Security & Legal](#privacy-security--legal-disclaimer)

---

## Quick Start

### Docker Compose

Create a `docker-compose.yml` that runs the proxy alongside **FlareSolverr** (or a compatible service such as **Byparr**):

```yaml
services:
  flaresolverr:
    image: ghcr.io/flaresolverr/flaresolverr:latest
    container_name: flaresolverr
    environment:
      - TZ=Europe/Istanbul
    shm_size: "1gb"
    restart: unless-stopped

  extto-torznab-proxy:
    image: ghcr.io/huseyincig/extto-torznab-proxy:latest
    container_name: extto-torznab-proxy
    depends_on:
      - flaresolverr
    environment:
      - TZ=Europe/Istanbul
      - PORT=8998
      - CONFIG_DIR=/config
      - FLARESOLVERR_URL=${FLARESOLVERR_URL:-http://flaresolverr:8191/v1}
    ports:
      - "8998:8998"
    volumes:
      - ./config:/config
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:8998/health >/dev/null || exit 1"]
      interval: 120s
      timeout: 10s
      retries: 3
      start_period: 60s
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
```

```bash
docker compose up -d
```

To pin a release, use `image: ghcr.io/huseyincig/extto-torznab-proxy:1.1.3`.

### Local Node.js

Requires Node.js `>=22` and a running FlareSolverr-compatible solver. There are no packages to install.

```bash
git clone https://github.com/huseyincig/extto-torznab-proxy.git
cd extto-torznab-proxy
CONFIG_DIR=./config FLARESOLVERR_URL=http://127.0.0.1:8191/v1 npm start
```

`CONFIG_DIR` defaults to `/config`, so set it to a writable directory when running outside Docker.

### Then

Open `http://YOUR_HOST_IP:8998/`, copy your API key, and [connect your client](#client-setup).

> [!IMPORTANT]
> A `config.json` with a random 192-bit API key is generated in `CONFIG_DIR` on first startup. Do **not** commit it to a public repository.

---

## Key Features

- **Torznab XML and JSON (`o=json`):** adds as a standard `Generic Torznab` indexer, with automatic **RSS Sync**.
- **Hybrid IMDb + Title search:** handles `imdbid` queries, **Full Season Packs**, **Daily Series**, and **Anime**.
- **Mirror Failover:** switches to backup mirrors on errors, timeouts, or challenged pages. Direct HTTP can optionally be tried first.
- **FlareSolverr and Byparr:** persistent sessions or automatic stateless requests, with Cloudflare warm cycles handled for you.
- **Fast magnet resolution:** uses search-page tokens, with detail-page fallback. Optional `magnetEnclosures` puts cached magnets in `<enclosure>`.
- **Raw release titles:** Torznab keeps names as published on EXT, including dots and underscores.
- **Stremio P2P addon:** built in, plus `infohash` / `magneturl` attributes for Debrid bridges.
- **qBittorrent:** one-click Search Plugin and an RSS & Filtered Feed URL Builder.
- **Web UI in 8 languages** (131 keys each): settings, live status, and maintenance actions.

<details>
<summary><strong>Feature details and search behavior</strong></summary>

#### Integration and Stremio

- Adds directly to **Prowlarr** (or straight to **Sonarr** / **Radarr**). No custom Cardigann YAML definitions or Prowlarr FlareSolverr proxy tags are required.
- The Stremio addon (`src/stremio.js`) exposes `/stremio/<apikey>/manifest.json` and `/stremio/<apikey>/stream/:type/:id.json` with CORS headers, constant-time API key checks, and configurable stream caps (`stremioEnabled` / `stremioMaxStreams`).
- Torznab `o=json` and cached `infohash` + `magneturl` tracker attributes serve **AIOStreams**, **StremThru**, **autobrr**, and **cross-seed**.

#### Mirrors, solver sessions, and magnets

- **Failover (`src/flaresolverr.js`):** moves from `baseUrl` to healthy mirrors in `fallbackBaseUrls` (default `["https://ext.to"]`) on `5xx`, timeout, or challenged HTML. The failover TTL is 15 minutes and `/health` reports `activeBaseUrl`. Optional `tryDirectFirst` tries direct HTTP before the solver.
- **Sessions:** concurrent FlareSolverr calls queue behind `withFsLock()`, and `cf_clearance` is kept warm automatically. Solvers without session support (Byparr) are detected and receive `request.get` without a session; `sessionName` is unused and periodic warm runs are skipped.
- **Cookie and redirect hardening:** RFC 6265 `domain` / `path` / `secure` filtering in `cookiesToHeader()`, and `redirect: "error"` on magnet AJAX POSTs.
- **Magnets (`src/magnet.js`):** `window.searchPageToken` and CSRF tokens captured from `/browse/` responses resolve magnets via `/ajax/getSearchMagnet.php` without loading the torrent detail page. The fallback uses the detail page, HMAC-SHA256 `/ajax/getTorrentMagnet.php`, and inline `magnet:?`. Every `302 Location` is sanitized with `normalizeMagnet()` (RFC 7230).

#### Hybrid IMDb ID + title search

- With `enableImdbSearch` (default `true`), caps advertise `supportedParams="q,imdbid"` for `movie-search` and `supportedParams="q,season,ep,imdbid"` for `tv-search`.
- `{ImdbId:tt...}` or `tt1234567` tokens inside `q` (Prowlarr manual searches) are extracted, without misclassifying numeric titles like `90210` or `1917`.
- Prevents the **Sonarr/Radarr Tier 0 trap** (`if (releases.Any()) break;`): for an `imdbid` query without a title, the proxy queries `imdb_id=tt...`, fetches full season packs without `q=Sxx` for season queries, resolves the official title/year (cached for 24 hours), runs a complementary title search, and merges unique results by torrent ID.
- `<torznab:attr name="imdb">` and `imdbid` are attached only to items found by the `imdb_id` query or whose own EXT row links an IMDb ID (read from the row's `<a href>`, including `&amp;imdb_id=` links). The requested ID is never copied onto title-only rows, so Sonarr and Radarr validate their titles themselves.
- Unsupported external IDs (`tmdbid`, `tvdbid`, `tvmazeid`, `rid`, `traktid`, `doubanid`) and disabled or invalid `{ImdbId:...}` tokens without a title `q` return an empty Torznab `<channel>`, never fallback `"warm"` or RSS Sync results.

#### Categories, RSS, and titles

- Unclassified rows (`7000`) are mapped to advertised categories (`2000` / `5000` / `5070`), and explicit non-video rows are filtered during RSS Sync.
- Empty-query RSS Sync goes straight to the newest uploads (`sort=age&order=desc`) with accurate `<pubDate>` ages instead of falling back to `q=warm`.
- XML and `o=json` titles keep the published name; Stremio stream titles and TV detection use a readable form. RSS title regexes should match `.` and `_` as well as spaces.
- Verbose TV tokens are normalized (`Season 2 Ep 4` → `S02E04`) and Sonarr daily dates are formatted as `YYYY.MM.DD`.

#### Web UI

- Adapts to the browser language: **English (`en`)**, **Turkish (`tr`)**, **Spanish (`es`)**, **Russian (`ru`)**, **Portuguese (`pt`)**, **French (`fr`)**, **German (`de`)**, and **Polish (`pl`)**.
- **Status badges:** Session (shows **Stateless** for solvers without sessions), Warm (shows **Off** while stateless), and FlareSolverr.
- **Metric cards:** Search Cache, Magnet Cache, Idle Seconds, Warm Age, and Last Warm / Challenge.
- **Quick copy:** Prowlarr and Stremio fields (including a one-click `stremio://` install button), and API key copy / regeneration.
- **Settings:** persistent configuration, Fallback Mirror URLs, optional Try Direct HTTP, and Built-in Stremio controls.
- **Tools and actions:** RSS & Filtered Feed URL Builder, **qBittorrent Plugin (.py)** download, Manual Warm, Clear Cache, Session Reset, and Caps XML.

</details>

---

## Client Setup

### Prowlarr

Requires Prowlarr `v3.0.2+` (recommended route). Go to **Indexers → Add Indexer** and select **Generic Torznab**:

| Field | Value | Notes |
| :--- | :--- | :--- |
| **Name** | `EXT Torznab Proxy` | Or any custom name |
| **Enable** | `Yes` (Checked) | Enables RSS, Automatic, and Interactive Search |
| **Redirect** | `No` (Unchecked) | Leave disabled; `/download` handles `302` magnet redirects |
| **URL** | `http://YOUR_HOST_IP:8998` | Or `http://extto-torznab-proxy:8998` if on the same Docker network |
| **API Path** | `/api` | Default Torznab API path |
| **API Key** | *(Copy from Web UI)* | Shown at `http://YOUR_HOST_IP:8998/` |
| **Categories** | `Movies (2000)`, `TV (5000)`, `Anime (5070)` | Auto-discovered from `/api?t=caps` |
| **Tags** | *(Leave empty)* | **Do NOT** assign a Prowlarr FlareSolverr proxy tag |

> [!WARNING]
> **Do not** attach a FlareSolverr Indexer Proxy tag to this indexer in Prowlarr. **EXT Torznab Proxy** communicates with the solver directly and manages any browser session itself.

### Sonarr & Radarr

With Prowlarr's **Settings → Apps** set to **Full Sync**:

- **Sonarr (`v4.0.20+`)** receives categories `5000 (TV)` and `5070 (Anime)` with `tv-search` (`q,season,ep,imdbid`).
- **Radarr (`v7.0.3+`)** receives category `2000 (Movies)` with `movie-search` (`q,imdbid`).

**Using Jackett instead of Prowlarr?** Add the proxy directly in Sonarr/Radarr via **Settings → Indexers → Add → Torznab → Custom**, using `http://YOUR_HOST_IP:8998`, API Path `/api`, and your proxy API key.

### qBittorrent Plugin & RSS

- **Search Plugin:** click **qBittorrent Plugin (.py)** in the Web UI and install the file, or go to **View → Search Engine → Search plugins → Install a new one → Web link** and paste `http://YOUR_HOST_IP:8998/extto_torznab_proxy.py`. The plugin comes pre-configured with your URL, API key, and `download_torrent()` support for `302 -> magnet:` redirects. `/qbittorrent-plugin.py` also works as a download alias.
- **RSS:** build a feed in the Web UI's **RSS & Filtered Feed URL Builder (qBittorrent / RSS)** card, or see [RSS filters](#api-reference). Example (latest Movie uploads from `PSA`, most seeded first):

```text
http://YOUR_HOST_IP:8998/api?t=search&apikey=YOUR_API_KEY&user_nick=PSA&ext_cat=1&sort=seed&order=desc
```

### Stremio / AIOStreams

- **Stremio (direct P2P, no bridge):** use the **Stremio** install button (`stremio://...`) in the Web UI, or copy `http://YOUR_HOST_IP:8998/stremio/YOUR_API_KEY/manifest.json` into **Addons → + Add Addon**. Streams come from Hybrid IMDb + Title search and fast magnet lookups, with tracker sources included.
- **Debrid (`AIOStreams` / `StremThru Torz`):** add `http://YOUR_HOST_IP:8998/api` and your API key as a Torznab indexer. `imdbid` movie/TV lookups and `o=json` are supported, and cached magnets include both `infohash` and `magneturl` attributes.

### autobrr & cross-seed

Point them at `http://YOUR_HOST_IP:8998/api?t=search&apikey=YOUR_API_KEY`, or at a filtered RSS URL (`user_nick`, `ext_cat`, `sort=age`, `order=desc`). Accurate `<pubDate>` ages, sizes, and `infohash` attributes work out of the box.

---

## FlareSolverr vs. Byparr

Point `FLARESOLVERR_URL` (or `flaresolverrUrl`) at either solver's `/v1` endpoint. No mode setting is needed, and swapping one for the other at the same URL is detected automatically.

| | FlareSolverr | Byparr |
| :--- | :--- | :--- |
| Mode (`sessionMode` in `/health`) | `persistent` | `stateless` |
| Browser session | Created with `sessions.create` and reused | None; no `sessions.create` |
| `sessionName` | Names the session | Unused |
| Periodic warm timer | Active | Skipped; Web UI shows `Warm: Off` (startup and manual `/warm` still work) |
| `/session/reset` | Destroys and recreates the session; faults are errors | HTTP `200`, `sessionReset: false` |

<details>
<summary><strong>How the solver mode is detected</strong></summary>

The solver's root URL is probed with three possible results:

| Probe result | Recognized by | Effect |
| :--- | :--- | :--- |
| `stateless` | Redirect to `/docs` (Byparr) | Stateless once a sessionless request succeeds |
| `sessions` | FlareSolverr greeting | Sessions are kept; startup hiccups do not latch stateless |
| `unknown` | Anything else | Stateless if `sessions.create` is refused but a sessionless request succeeds |

`429` and `503` from `sessions.create`, transport errors, and timeouts never change the mode, while `501` marks any solver as stateless. The stateless mode is re-checked after 60 minutes or when `flaresolverrUrl` changes. The probe uses the URL's origin, so it ignores any path prefix.

</details>

---

## Configuration Reference

Change settings in the Web UI, in `config.json` (`/config/config.json` in the container), or with environment variables.

<details>
<summary><strong>Environment variables</strong></summary>

`PORT` and `CONFIG_DIR` configure the Node.js process directly. All other variables override their matching keys in `config.json` on startup and are persisted there.

| Environment Variable | Default | Description |
| :--- | :---: | :--- |
| `PORT` | `8998` | HTTP listening port inside the container. |
| `CONFIG_DIR` | `/config` | Directory where `config.json` is persisted. |
| `FLARESOLVERR_URL` | *(From `config.json`)* | Overrides `flaresolverrUrl` on startup (e.g. `http://flaresolverr:8191/v1` or `http://byparr:8191/v1`). |
| `BASE_URL` | *(From `config.json`)* | Overrides primary `baseUrl` on startup (e.g. `https://extranet.torrentbay.st` or `https://ext.to`). |
| `FALLBACK_BASE_URLS` | `https://ext.to` | Comma-separated backup mirror URLs for automatic failover (`FALLBACK_BASE_URLS=""` disables failover). |
| `PUBLIC_URL` | *(From `config.json`)* | Overrides `publicUrl` on startup (e.g. `http://192.168.1.50:8998`). |
| `SESSION_NAME` | *(From `config.json`)* | Overrides `sessionName` on startup. |
| `API_KEY` | *(From `config.json`)* | Overrides `apiKey` on startup. |
| `TRY_DIRECT_FIRST` | `false` | Set `true` to try direct HTTP before falling back to FlareSolverr on Cloudflare challenge. |
| `STREMIO_ENABLED` | `true` | Enables or disables the built-in Stremio P2P addon (`/stremio/<apikey>/manifest.json`). |
| `STREMIO_MAX_STREAMS` | `8` | Maximum number of top-seeded streams resolved per Stremio movie/episode request (`1`–`25`). |
| `MAGNET_ENCLOSURES` | `false` | Set `true` to use already-cached `magnet:` URIs as Torznab `<enclosure>` URLs (see `magnetEnclosures`). |

</details>

<details>
<summary><strong><code>config.json</code> example and all 23 keys</strong></summary>

```json
{
  "baseUrl": "https://extranet.torrentbay.st",
  "fallbackBaseUrls": [
    "https://ext.to"
  ],
  "publicUrl": "http://YOUR_HOST_IP:8998",
  "flaresolverrUrl": "http://flaresolverr:8191/v1",
  "sessionName": "extto_persistent",
  "apiKey": "change-me",
  "withAdult": true,
  "stripSeasonFromSearch": true,
  "enableImdbSearch": true,
  "tryDirectFirst": false,
  "magnetEnclosures": false,
  "stremioEnabled": true,
  "stremioMaxStreams": 8,
  "warmEnabled": true,
  "warmQuery": "warm",
  "warmIntervalMinutes": 10,
  "coldThresholdSeconds": 30,
  "requestTimeoutMs": 120000,
  "idleTimeoutMinutes": 360,
  "searchTtlSeconds": 180,
  "magnetTtlMinutes": 1440,
  "maxSearchCacheItems": 100,
  "maxMagnetCacheItems": 1000
}
```

| Setting | Default | Description |
| :--- | :---: | :--- |
| `baseUrl` | `"https://extranet.torrentbay.st"` | Primary target EXT mirror domain (`https://extranet.torrentbay.st`, `https://ext.to`, etc.). |
| `fallbackBaseUrls` | `["https://ext.to"]` | Backup EXT mirror domains used automatically if `baseUrl` fails, times out, or returns challenged/invalid HTML (15-minute failover TTL). |
| `publicUrl` | `""` | External base URL (`http://YOUR_HOST_IP:8998`) used to construct `<link>` and `<enclosure>` `/download` URLs in Torznab XML. Falls back to `X-Forwarded-Proto` / `X-Forwarded-Host` / `Host` headers if empty. With `magnetEnclosures` enabled, `<enclosure>` may be a cached `magnet:` URI instead. |
| `flaresolverrUrl` | `"http://flaresolverr:8191/v1"` | FlareSolverr (or compatible service such as Byparr) `/v1` API endpoint. |
| `sessionName` | `"extto_persistent"` | Persistent FlareSolverr browser session identifier. Unused by stateless solvers such as Byparr. |
| `apiKey` | *(Auto-generated)* | API key required by `/api` (`?apikey=...`) and `/stremio/<apikey>/...` requests. Can be copied or regenerated instantly from the Web UI. |
| `enableImdbSearch` | `true` | Advertises `imdbid` in `/api?t=caps` (`movie-search` and `tv-search`) and enables the Hybrid IMDb + Title search engine. |
| `stripSeasonFromSearch` | `true` | Normalizes verbose TV queries (`"Season 2 Ep 4"` → `"S02E04"`, `"Season 2"` → `"S02"`) and strips colons for optimal EXT search matching. |
| `withAdult` | `true` | Appends `with_adult=1` (`true`) or `with_adult=0` (`false`) to upstream `/browse/` requests. |
| `tryDirectFirst` | `false` | Optional: attempts a direct HTTP fetch first and immediately falls back to the solver on Cloudflare challenge (`cf-mitigated: challenge` / `403` / `503`). |
| `magnetEnclosures` | `false` | Optional: uses the normalized `magnet:?` URI as the Torznab XML / `o=json` `<enclosure>` URL, **only for magnets already in the cache** (no extra upstream lookups). Useful for VPN-namespaced download clients (e.g. behind Gluetun) that may not reach the proxy's `/download` URL. Uncached results still use `/download`; `<link>`, `magneturl`, and `infohash` are unchanged. |
| `stremioEnabled` | `true` | Enables or disables the built-in Stremio P2P addon (`/stremio/<apikey>/manifest.json`). |
| `stremioMaxStreams` | `8` | Maximum number of top-seeded streams resolved per Stremio movie/episode request (`1`–`25`). |
| `warmEnabled` | `true` | Enables periodic background warming to keep the Cloudflare session active. Periodic runs are skipped in stateless mode. |
| `warmQuery` | `"warm"` | Fallback search term used by the warm timer and empty queries. |
| `warmIntervalMinutes` | `10` | Minutes since the last successful FlareSolverr page fetch before a background warm run (`1`–`1440`). |
| `coldThresholdSeconds` | `30` | Duration threshold in seconds above which a warm run is reported as `COLD_OR_CHALLENGE` (`1`–`3600`). |
| `requestTimeoutMs` | `120000` | Maximum timeout in milliseconds for FlareSolverr and upstream magnet AJAX calls (`15000`–`300000`). |
| `idleTimeoutMinutes` | `360` | Destroys and recycles the persistent FlareSolverr session after this many minutes of inactivity (`5`–`10080`). |
| `searchTtlSeconds` | `180` | TTL in seconds for cached `/browse/` HTML responses (`10`–`86400`). |
| `magnetTtlMinutes` | `1440` | TTL in minutes for cached resolved magnet URIs (`1`–`43200`). |
| `maxSearchCacheItems` | `100` | Maximum LRU entries in the search HTML cache (`10`–`5000`). |
| `maxMagnetCacheItems` | `1000` | Maximum LRU entries in the resolved magnet cache (`10`–`50000`). |

</details>

---

## API Reference

<details>
<summary><strong>HTTP & Torznab endpoints</strong></summary>

| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/` | `GET` | Multilingual (8-language) Web UI dashboard and settings form |
| `/settings` | `POST` | Saves configuration changes from the Web UI |
| `/api-key/regenerate` | `POST` | Generates and persists a new random 192-bit API key immediately |
| `/health` | `GET` | JSON health, session, cache, and warm telemetry endpoint (Docker `HEALTHCHECK` target), including `sessionMode` (`unknown` / `persistent` / `stateless`), `solverReady`, and `warmScheduled` |
| `/warm` | `GET` / `POST` | Triggers an immediate Cloudflare warm run (bypasses local search cache) |
| `/cache/clear` | `GET` / `POST` | Clears in-memory search HTML, resolved magnet, IMDb title, and search-page token LRU caches |
| `/session/reset` | `GET` / `POST` | Re-detects the solver mode, then destroys and recreates the persistent session (serialized behind `withFsLock`). Returns HTTP `200` `{ ok: true, sessionReset: false, sessionMode: "stateless" }` on a positive Byparr probe or HTTP `501`; other solver faults are returned as errors |
| `/api?t=caps` | `GET` | Torznab capabilities XML or JSON (`&o=json`) |
| `/api?t=search&...` | `GET` | General Torznab search, automatic RSS Sync & filtered RSS feed (`q`, `{ImdbId:...}`, `user_nick`, `sort`, `order`, `age`, `ext_cat`, `sub_cat`, `page`, `with_adult`, `cat`, `offset`, `limit`, `o=json`, `apikey`) |
| `/api?t=tvsearch&...` | `GET` | Torznab TV search & RSS Sync (`q`, `season`, `ep`, `imdbid`, `cat`, `offset`, `limit`, `o=json`, `apikey`) |
| `/api?t=movie&...` | `GET` | Torznab Movie search & RSS Sync (`q`, `imdbid`, `cat`, `offset`, `limit`, `o=json`, `apikey`) |
| `/download?id=...&path=...` | `GET` | Resolves the torrent's magnet URI (fast search-token path with detail-page fallback) and returns an `HTTP 302` redirect |
| `/extto_torznab_proxy.py` | `GET` | Pre-configured Python 3 qBittorrent Search Engine plugin (installable via qBittorrent **Web link** or local file; `/qbittorrent-plugin.py` redirects here with `302`) |
| `/stremio/<apikey>/manifest.json` | `GET` / `OPTIONS` | Built-in Stremio P2P addon manifest (`/stremio/manifest.json` when no API key is set) |
| `/stremio/<apikey>/stream/:type/:id.json` | `GET` / `OPTIONS` | Resolves top-seeded EXT movie (`tt...`) or episode (`tt...:S:E`) P2P streams directly for Stremio |

</details>

<details>
<summary><strong>Native EXT search / RSS filters and pagination</strong></summary>

`/api?t=search` supports native EXT `/browse/` filtering and sorting for **qBittorrent RSS** feeds and external Torznab clients. When any filter or sort parameter below is supplied, `q` is optional (the proxy will **not** inject `q=warm`).

| Query Parameter | Accepted Values | Description |
| :--- | :--- | :--- |
| `user_nick` *(or `uploader`)* | `PSA`, `QxR`, `MeGusta`, ... | Filter uploads by EXT uploader nickname (`1`–`64` characters). |
| `sort` | `age`, `seed`, `leech`, `size`, `files`, `comments` | Sort upstream results (also accepts aliases: `created`/`date`/`time` → `age`, `seeds`/`seeders` → `seed`, `leechs`/`leechers`/`peers` → `leech`). |
| `order` | `desc`, `asc` | Sort direction (defaults to `desc` when `sort` is set). |
| `age` | `0`, `1`, `2`, `3`, `4` | Upload time range (`0` = 24h, `1` = 3 days, `2` = 1 week, `3` = 2 weeks, `4` = 1 month). |
| `ext_cat` *(or `site_cat`)* | `1`–`8`, `10` | Native EXT category ID (`1` = Movies, `2` = TV, `3` = Music, `4` = Games, `5` = Applications, `6` = Books, `7` = Anime, `8` = Other, `10` = XXX). Also accepted via `cat=1..8` or `cat=10`. |
| `sub_cat` | `1`–`999` | Native EXT subcategory ID (e.g. `3` = Dual Audio, `53` = 4K/UHD, `65` = 3D). |
| `page` | `1`–`100` | Fetch only this upstream `/browse/` page. |
| `with_adult` | `0`, `1`, `false`, `true` | Per-request adult content override without altering global settings. |

**Pagination:** when `page` is omitted, searches request 100 rows per page and load follow-up pages as `offset` + `limit` need, up to `MAX_FOLLOWUP_PAGES` (10); time budget and early-stop rules may end sooner. RSS Sync stays single-page and never fetches follow-up pages.

</details>

---

## Verification & Live Stack Acceptance

**111 / 111** automated tests pass (`npm test`), and **v1.1.3** was live-verified on **31 December 2026**. Some integrations were last verified on earlier releases, as noted below.

<details>
<summary><strong>Verified versions, test coverage, and acceptance notes</strong></summary>

![Verification and live *arr stack acceptance results](docs/assets/verification-overview.svg)

#### Verified stack

| Component | Verified Version | Runtime | Verified Integration & Capabilities |
| :--- | :---: | :---: | :--- |
| **Prowlarr** | `v3.1.0.5799` | `.NET 10.0.15` | `Generic Torznab` indexer validation, `<limits max="100" default="100" />` 100-row pages with offset/limit paging (RSS Sync stays single-page), automatic RSS Sync (`age=0&sort=age&order=desc`), HTTP 429/502 Mirror Failover, `{ImdbId:...}` / `q=tt...` manual search extraction, unclassified (`7000`) category resolution, and full App Sync to Sonarr & Radarr. |
| **Sonarr** | `v4.0.20.3014` | `.NET 6.0.13` | Automatic **RSS Sync** grabbing (`cat=2` / `age=0` latest uploads with accurate `<pubDate>` ages), Tier 0 `imdbid` + `season`/`ep` (`SxxExx`) searches, hybrid IMDb title resolution + text search merging, `"Season X Complete"` & `Sxx` Full Season Pack detection, Special (`S00Exx`) & Daily (`YYYY.MM.DD`) episode searches. |
| **Radarr** | `v7.0.3.10918` | `.NET 10.0.15` | Automatic **RSS Sync** grabbing (`cat=1&sort=age&order=desc` with accurate `<pubDate>` ages & row-level IMDb IDs), `t=movie&imdbid=tt...` hybrid IMDb + resolved `"Title Year"` search merging, year-disambiguated release matching, and multi-quality codec/audio tag parsing (`2160p REMUX`, `TrueHD 7.1`, `DDP5.1`, `H.264`, `H.265`). |
| **qBittorrent** | `v5.3.1` (plugin `v1.1.3`) | `nova3` / Python 3 | Pipe-URL search, `nova2dl.py`, RSS, and the one-click **Search Plugin** with `download_torrent` `302 -> magnet:` support. |
| **Stremio** | addon routes (`v1.1.3`); Web `v6.2.0` + Server `v4.20.8` playback (`v1.1.1`) | Stremio | Built-in **Stremio P2P Addon** (`/stremio/<apikey>/manifest.json`). |
| **AIOStreams** | `v2.39.2` (`v1.1.1`) | Torznab | Warning-free **AIOStreams** / **StremThru** Torznab bridge support (`infohash` + `magneturl` trackers + `o=json`). |
| **FlareSolverr** | `v3.5.2` | Chromium | Persistent session (`sessions.create`), mutex-serialized request queue (`withFsLock`), optional `tryDirectFirst` with instant Cloudflare challenge fallback, automatic Mirror Failover, and background warm timer. |
| **Byparr** | `v3.1.1` | Python / Firefox | Automatic stateless mode from the `/docs` redirect: `request.get` without a session (no `sessions.create`, `sessionName` unused, no periodic warm), fast magnet cookie reuse, and stateless `/session/reset`. |
| **Web UI** | Headless **Chrome 153** | Browser | 0 console/page errors. |

#### Live acceptance notes

- **Byparr (`v1.1.3`, Byparr `v3.1.1`):** `301 /docs` auto-detection, Torznab raw titles + `&amp;imdb_id=` extraction, fast magnet cookie reuse, Stremio titles keeping `<3>`, stateless `/session/reset` (HTTP `200`), and `Session: Stateless` / `Warm: Off` in Chrome 153.
- **Pagination:** live multi-page pagination ([PR #7](https://github.com/huseyincig/extto-torznab-proxy/pull/7)) was verified on **v1.1.2**.
- **Prowlarr, Sonarr, Radarr, Stremio, AIOStreams & qBittorrent `nova3` (`v1.1.1`, 16 December 2026):** end-to-end Mirror Failover recovery (`502` primary → backup), live automatic **RSS Sync**, real release age (`ageMinutes` / `publishDate`) verification, fast search-token magnet resolution + detail fallback, live 1080p P2P playback in **Stremio Web `v6.2.0`** directly from `/stremio/<apikey>/manifest.json`, warning-free **AIOStreams `v2.39.2`** Torznab verification with cached `infohash` + tracker `magneturl`, and full `nova2.py` + `nova2dl.py` execution of `/qbittorrent-plugin.py`.

#### Automated suite

111 tests across 10 test files (`normalize-magnet`, `parser`, `title-hardening`, `search-query`, `torznab-api`, `pagination`, `warm`, `byparr-stateless`, `stremio`, `webui`) cover:

- stateless-solver detection and fallback
- raw release titles and anchor-scoped link extraction
- upstream pagination and its limits (including a real HTTP client disconnect)
- activity-based warm scheduling (lock deferral and `warmIntervalMinutes` clamping)
- the built-in Stremio P2P addon (`/stremio/<apikey>/manifest.json` + malformed-path safety)
- Mirror Failover, fast `/ajax/getSearchMagnet.php` + detail fallback, and optional `tryDirectFirst`
- RFC 6265 cookie filtering, and 192-bit API key & CSRF/bounds hardening
- Torznab `o=json` and cached `infohash` + `magneturl`
- Python 3 `/extto_torznab_proxy.py` compilation + live `download_torrent()` execution
- non-BMP emoji magnet safety and automatic RSS Sync routing
- real EXT `add-block` cell & calendar/month-end date parsing, thousands-comma sizes, and single-pass HTML entities
- non-video category filtering and hybrid IMDb + title merging
- opt-in cached-magnet enclosures (`magnetEnclosures`; automated tests only, not part of the live acceptance)
- 8-language Web UI parity (131 keys/lang) and `vm.Script` client JS validation

See the [CHANGELOG](CHANGELOG.md) for `v1.1.3` stateless solver, IMDb link, release title, and magnet enclosure changes, `v1.1.2` pagination and warm scheduling changes, `v1.1.1` security/reliability fixes, and `v1.1.0` feature notes.

</details>

<details>
<summary><strong>Run tests, build, and publish images</strong></summary>

Run the test suite locally (requires Node.js `>=22` and Python 3 for the qBittorrent plugin behavioral test):

```bash
npm test
```

Build the container image locally:

```bash
docker build -t extto-torznab-proxy:latest .
```

The GitHub Actions workflows (`.github/workflows/ci.yml` and `.github/workflows/docker-publish.yml`) run the unit test suite and publish multi-architecture (`linux/amd64`, `linux/arm64`) Alpine images to GitHub Container Registry:

```text
ghcr.io/huseyincig/extto-torznab-proxy:latest
ghcr.io/huseyincig/extto-torznab-proxy:1.1.3
```

Push a version tag to trigger a release build:

```bash
git tag v1.1.3
git push origin v1.1.3
```

</details>

---

## Project Layout & Architecture

The modular `src/` code is built strictly on the Node.js `>=22` standard library (`http`, `crypto`, `fs`, native `fetch`), with no external runtime dependencies.

<details>
<summary><strong>Project layout</strong></summary>

- `server.js`: Slim HTTP router, `/extto_torznab_proxy.py` (with `/qbittorrent-plugin.py` alias), `/stremio/*`, `/health` endpoints, startup lifecycle, and backwards-compatible `module.exports` facade.
- `src/config.js`, `src/utils.js`, `src/cache.js`: Configuration/environment overrides, text/HTTP utilities, and LRU caches (`searchCache`, `magnetCache`, `imdbTitleCache`, `searchTokenCache`).
- `src/flaresolverr.js`, `src/warm.js`: Persistent FlareSolverr session or stateless (Byparr) requests & mutex lock, automatic Mirror Failover (`fallbackBaseUrls`), optional `tryDirectFirst`, RFC 6265 cookie filtering, and warm scheduler.
- `src/search-query.js`, `src/parser.js`: Hybrid IMDb + RSS Sync query builder, EXT `add-block` HTML & calendar date parser, non-video category filter, raw release titles, and row-level IMDb extraction from anchor `href` attributes.
- `src/torznab.js`, `src/magnet.js`, `src/stremio.js`, `src/qbittorrent-plugin.js`: Torznab XML & `o=json` endpoints, cached `infohash` + `magneturl` enrichment, fast `/ajax/getSearchMagnet.php` + detail-page magnet resolver, built-in Stremio P2P addon, and dynamic Python 3 qBittorrent Search Plugin generator.
- `src/ui/`: 8-language dictionary (`i18n.js`), HTML template (`page.js`), standalone browser script (`client.js`), and stylesheet (`styles.css`).
- `test/`: Modular unit & integration test suite (`normalize-magnet.test.js`, `parser.test.js`, `title-hardening.test.js`, `search-query.test.js`, `torznab-api.test.js`, `pagination.test.js`, `warm.test.js`, `byparr-stateless.test.js`, `stremio.test.js`, `webui.test.js`).
- `examples/docker-compose.yml` & `examples/config.example.json`: Production Docker Compose stack and reference configuration.
- `docs/assets/`: Automated verification badge card (`verification-overview.svg`) and Web UI dashboard screenshot (`webui-preview.png`).
- `SECURITY.md` & `PRIVACY.md`: Deployment security guidelines, vulnerability reporting policy, and GDPR / KVKK / CCPA self-hosted data-handling disclosure.

</details>

<details>
<summary><strong>Request flow and hybrid IMDb search lifecycle</strong></summary>

```mermaid
flowchart TD
    Arr["Prowlarr / Sonarr / Radarr / qBittorrent / AIOStreams"] -->|"GET /api?t=tvsearch|movie|search"| Auth{"Valid API Key?"}
    Stremio["Stremio Client (Direct P2P)"] -->|"GET /stremio/<apikey>/stream/:type/:id.json"| StremioAuth{"Stremio Enabled & Valid Key?"}
    Auth -->|No| Err100["Return Torznab Error 100 (HTTP 403)"]
    StremioAuth -->|No| Err401["Return HTTP 401 / 404 JSON"]
    Auth -->|Yes| Extract["Extract q, season/ep, filters & imdbid"]
    StremioAuth -->|Yes| Mode

    Extract --> UnsupportedCheck{"Unsupported external ID only (tmdbid/tvdbid)?"}
    UnsupportedCheck -->|Yes| EmptyXml["Return Empty Torznab Feed"]
    UnsupportedCheck -->|No| Mode{"Query contains active imdbId?"}

    Mode -->|No: Text or RSS Sync| TextFetch["Fetch /browse/ (Direct-First -> FlareSolverr -> Mirror Failover)"]
    Mode -->|Yes: Hybrid IMDb Mode| ImdbPrimary["1. Fetch /browse/?q=SxxExx&imdb_id=tt... (captures searchPageToken)"]

    ImdbPrimary --> SeasonCheck{"Season-only query (Sxx)?"}
    SeasonCheck -->|Yes| ImdbPacks["2. Fetch /browse/?imdb_id=tt... (Catches Season Packs)"]
    SeasonCheck -->|No| TitleCheck{"Caller omitted title in q?"}
    ImdbPacks --> TitleCheck

    TitleCheck -->|Yes: Tier 0 Query| ResolveTitle["3. Resolve Title & Year from IMDb ID (24h Cache)"]
    ResolveTitle --> TitleFallback["4. Fetch /browse/?q=Title+Sxx (Catches unlinked uploads)"]
    TitleCheck -->|No| Merge["Deduplicate & Merge by Torrent ID (mergeSearchItems)"]
    TitleFallback --> Merge
    TextFetch --> Filter

    Merge --> Filter["Filter Non-Video / Category Mismatches (filterItemsByCategory)"]
    Filter --> ResolveCat["Map Unclassified 7000 Rows to 2000/5000/5070"]
    ResolveCat --> Paginate["Apply Torznab offset/limit & Attach Cached infohash/magneturl"]
    Paginate --> XmlOut["Return Torznab XML / o=json or Stremio Streams JSON"]

    Arr -->|"GET /download?id=...&path=..."| MagCache{"Magnet in LRU Cache?"}
    StremioAuth -->|"Resolve top-seeded candidates"| MagCache
    MagCache -->|Hit| Redirect302["HTTP 302 Location: magnet:?... / Stremio infoHash+trackers"]
    MagCache -->|Miss| FastTry["Try Fast POST /ajax/getSearchMagnet.php (cached searchPageToken)"]
    FastTry -->|Success| Sanitize["Sanitize URI via normalizeMagnet() & Store in Cache"]
    FastTry -->|Token Expired / Challenge| DetailFetch["Fetch Detail Page -> Extract pageToken & csrfToken"]
    DetailFetch --> HmacPost["Compute HMAC-SHA256 & POST /ajax/getTorrentMagnet.php"]
    HmacPost --> Sanitize
    Sanitize --> Redirect302
```

</details>

---

## Contributing

Your setup probably exercises paths nobody else has tried, so reports and fixes are very welcome. [Open an issue](https://github.com/huseyincig/extto-torznab-proxy/issues) or send a [pull request](https://github.com/huseyincig/extto-torznab-proxy/pulls).

- **Reporting a bug:** include the proxy version, your clients and solver with their versions, steps to reproduce, and relevant log lines. Remove API keys and `?apikey=` URLs first.
- **Keep zero runtime dependencies.**
- **Run `npm test`** before opening a pull request.
- **Adding UI text?** Add it to `UI_I18N` in all 8 languages to keep them in parity.
- **Security issues:** do not open a public issue; follow [SECURITY.md](SECURITY.md).

---

## Privacy, Security & Legal Disclaimer

> [!IMPORTANT]
> **No Content Hosting & User Responsibility:** `extto-torznab-proxy` is an independent, open-source protocol adapter (Torznab / Stremio) provided strictly for educational, interoperability, and personal self-hosting purposes. This software **does not host, store, index, cache media files, or distribute any torrents or copyrighted content**, and is not affiliated with any third-party website. You are solely responsible for ensuring that your use of this software complies with all applicable copyright, intellectual property, data-protection, and internet laws in your jurisdiction, as well as the terms of any third-party services you configure.

- **Testing & Sample Media Transparency:** All automated tests (`test/*.test.js`) run strictly against local **synthetic HTML/XML fixtures** and mock HTTP servers. Live playback and end-to-end integration checks were conducted in an isolated local sandbox exclusively using publicly licensed **Creative Commons / open-source test media** (such as the Blender Foundation's *Big Buck Bunny* and *Sintel*). No copyrighted media files, `.torrent` files, or copyrighted torrent `infoHash` / magnet links are stored or distributed in this repository.
- **Privacy & Data Protection (GDPR / KVKK / CCPA):** This project is **100% self-hosted with zero telemetry, zero analytics, and zero tracking cookies**. The author receives no user data; client IP addresses and API keys are never logged, and outbound IMDb title resolution can be disabled via `enableImdbSearch: false`. See [PRIVACY.md](PRIVACY.md) for the full local data inventory and outbound connection disclosure.
- **Trusted Network Security:** The built-in Web UI (`/`, `/settings`, management endpoints) is designed for trusted private networks and has no built-in login page. **Never expose it directly to the public internet**—use a private VPN (Tailscale / WireGuard) or an authenticating reverse proxy. See [SECURITY.md](SECURITY.md) for hardening guidelines and vulnerability reporting.
- **No Warranty:** Provided **"AS IS"**, without warranty of any kind, express or implied, under the terms of the [MIT License](LICENSE).

---

## License

MIT © [Hüseyin Hadi Çığ](https://github.com/huseyincig)
