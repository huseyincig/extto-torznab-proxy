# Privacy & Data Handling Notice (GDPR / KVKK / CCPA)

`extto-torznab-proxy` is a **self-hosted, open-source, zero-dependency** software utility distributed under the [MIT License](LICENSE). There is **no hosted service, no cloud backend, and no telemetry**.

Because you deploy and run this software exclusively on your own hardware or private infrastructure, the project author does **not** collect, receive, store, or process any personal data from users of the software.

## 1. Zero Telemetry & Zero Tracking

- No analytics, usage metrics, crash reports, update beacons, or third-party tracking scripts are included anywhere in the server or Web UI.
- No HTTP tracking cookies are set by `extto-torznab-proxy`.
- Client IP addresses (`remoteAddress`, `X-Forwarded-For`), API keys, and any URL userinfo credentials (`user:pass@`) are **not** written to application logs or `/health`.

## 2. Local Data Inventory (Your Infrastructure Only)

All runtime state stays strictly on the host where you run the container or in your own browser:

| Storage Location | Data Stored | Purpose | Retention |
| :--- | :--- | :--- | :--- |
| `/config/config.json` | Proxy settings, configured upstream URLs, and your randomly generated `apiKey` | Persistent local service configuration | Until modified or deleted by the operator |
| Process RAM (LRU Caches) | Temporary `/browse/` HTML responses, resolved magnet URIs, IMDb title/year mappings, and search-page tokens | Reduce redundant upstream requests | Ephemeral (TTL-bounded & cleared on restart or `/cache/clear`) |
| Container `stdout` / `stderr` | Operational log lines (search query text, cache hits/misses, warm timing, mirror failover events) | Local troubleshooting | Controlled by your Docker logging driver (e.g. `max-size: 10m`, `max-file: 3`) |
| Browser `localStorage` | `extto:autoRefresh` and `extto:autoRefreshSeconds` | Remembers Web UI auto-refresh toggle locally | Until cleared in your browser |

## 3. Outbound Network Connections

When operated by you, `extto-torznab-proxy` only initiates outbound requests to:

1. **Your configured FlareSolverr / Byparr endpoint (`flaresolverrUrl`)** and **configured upstream EXT mirror URLs (`baseUrl` / `fallbackBaseUrls`)** to fulfill search and magnet-resolution requests initiated by your \*arr apps, qBittorrent, or Stremio client.
2. **IMDb suggestion metadata (`v3.sg.media-imdb.com`)** solely when `enableImdbSearch` is `true` and a caller sends an IMDb ID (`tt...`) without a title—only the public IMDb ID is queried, with no personal identifiers attached. You can disable this completely by setting `enableImdbSearch: false`.

## 4. Operator / Data Controller Responsibility

If you operate an instance of `extto-torznab-proxy`—especially in a shared or multi-user network—**you** are the sole operator and data controller for that deployment and are responsible for compliance with applicable data-protection laws (such as **GDPR**, **KVKK**, **CCPA**, or equivalent national regulations), log retention policies, and network access controls (see [SECURITY.md](SECURITY.md)).
