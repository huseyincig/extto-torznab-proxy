# Security Policy

## Supported Versions

Only the latest minor release receives security fixes and updates.

| Version | Supported |
| :--- | :---: |
| `1.1.x` | :white_check_mark: |
| `< 1.1.0` | :x: |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or public discussions.

Instead, report security concerns privately via **GitHub Private Vulnerability Reporting** under the repository's **Security** tab (`Security` $\rightarrow$ `Advisories` $\rightarrow$ `Report a vulnerability`), including:

- A clear description of the vulnerability and affected endpoint or module.
- Minimal reproduction steps or proof-of-concept request.
- Potential impact and any suggested remediation.

## Deployment Security Guidelines

`extto-torznab-proxy` is designed strictly for **self-hosted deployment inside a trusted private network** (LAN, internal Docker network, or private VPN).

1. **Do Not Expose the Web UI Directly to the Public Internet:**
   - The management dashboard (`/`, `/settings`, `/health`, `/warm`, `/cache/clear`, `/session/reset`, `/api-key/regenerate`, `/extto_torznab_proxy.py`) does not enforce its own login screen.
   - If remote access is required, always place the service behind a private VPN (such as **Tailscale** or **WireGuard**) or an authenticating reverse proxy (such as **Authelia**, **Authentik**, or **HTTP Basic Auth**).
2. **Protect Your API Key and `/config/config.json`:**
   - Never commit `/config/config.json` or real API keys to version control.
   - Treat the built-in Stremio manifest URL (`/stremio/<apikey>/manifest.json`) and filtered RSS URLs (`?apikey=...`) as bearer secrets—do not share screenshots or logs containing them publicly.
   - Rotate the key immediately via **Regenerate API Key** in the Web UI if you suspect exposure.
3. **Keep FlareSolverr / Byparr Isolated:**
   - Run FlareSolverr / Byparr on an internal Docker network without publishing port `8191` to the public internet.
4. **Built-in Hardening Defaults:**
   - 192-bit random API key generation (`crypto.randomBytes(24)`), constant-time API key comparison (`crypto.timingSafeEqual`) across both `/api` and `/stremio/*`, and fail-safe preservation of the active API key on blank `/settings` submits.
   - Same-origin CSRF protection (`Sec-Fetch-Site` / `Origin`) on management mutation routes (`/settings`, `/warm`, `/cache/clear`, `/session/reset`, `/api-key/regenerate`).
   - Strict `http:` / `https:` URL validation, credential redaction in startup logs and `/health`, and bounded numeric configuration clamping.
   - Same-origin / configured-mirror redirect validation on direct upstream fetches (`fetchHtmlDirect`), plus `redirect: "error"` and explicit `cf-mitigated: challenge` checks on upstream magnet AJAX POST calls.
   - RFC 7230 sanitization (`normalizeMagnet()` with full Unicode surrogate-pair support) on all `302 Location` magnet redirects.
   - RFC 6265 `domain`, `path`, `secure`, and header-character validation in `cookiesToHeader()`.
   - Strict path traversal, percent-encoded dot/slash, query/fragment, and control-character guards on `/download` parameters.
