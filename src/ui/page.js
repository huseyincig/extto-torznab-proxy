const fs = require("fs");
const path = require("path");
const { getConfig } = require("../config");
const { htmlEscape, normalizeBaseUrl } = require("../utils");
const { searchCache, magnetCache } = require("../cache");
const { getSessionState } = require("../flaresolverr");
const {
  getWarmSnapshot,
  getCurrentWarmSeconds,
  getCurrentWarmState,
  isWarmScheduled,
  getWarmBadgeText,
  getWarmAgeView,
  getLastWarmRunView
} = require("../warm");
const { SUPPORTED_UI_LANGS, UI_I18N } = require("./i18n");

const UI_STYLES = fs.readFileSync(path.join(__dirname, "styles.css"), "utf8");
const CLIENT_SCRIPT = fs.readFileSync(path.join(__dirname, "client.js"), "utf8");

function settingsHtml(message = "") {
  const config = getConfig();
  const { sessionReady, sessionMode, fsBusy, lastUsed } = getSessionState();
  const stateless = sessionMode === "stateless";
  const warmScheduled = isWarmScheduled();
  const { lastWarm, currentWarm } = getWarmSnapshot();
  const c = config;

  const publicUrlValue = c.publicUrl || "";
  const apiKey = c.apiKey || "";
  const currentBaseUrl = normalizeBaseUrl(c.baseUrl);
  const presetBaseUrls = ["https://extranet.torrentbay.st", "https://ext.to"];
  const hasCustomBaseUrl = Boolean(currentBaseUrl) && !presetBaseUrls.includes(currentBaseUrl);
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
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230b1020'/%3E%3Cpath d='M18 20h28v6H25v7h18v6H25v7h21v6H18z' fill='%235eead4'/%3E%3C/svg%3E">
  <title>EXT Torznab Proxy</title>
  <style>
${UI_STYLES}
  </style>
</head>
<body>
<div class="page">
  <div class="hero">
    <div class="title-card">
      <h1>EXT Torznab Proxy</h1>
      <p class="subtitle" data-i18n="subtitle">A self-hosted Torznab gateway for EXT results with FlareSolverr session handling, warm checks, cache and magnet resolving.</p>
      <div class="badge-row">
        <span class="badge"><span id="sessionDot" class="dot ${sessionReady || stateless ? "" : "off"}"></span><span id="sessionStatus">Session: ${stateless ? "Stateless" : (sessionReady ? "Ready" : "Cold")}</span></span>
        <span class="badge"><span id="warmDot" class="dot ${currentWarm ? "warn" : (warmScheduled ? "" : "off")}"></span><span id="warmStatus">Warm: ${htmlEscape(getWarmBadgeText())}</span></span>
        <span class="badge"><span id="fsDot" class="dot ${fsBusy ? "warn" : ""}"></span><span id="fsStatus">FlareSolverr: ${fsBusy ? "Busy" : "Idle"}</span></span>
      </div>
    </div>

    <div class="quick-card">
      <div class="quick-title">
        <h2 data-i18n="prowlarrInfo">Prowlarr Generic Torznab</h2>
        <div class="header-actions">
          <a id="stremioInstallBtn" class="btn small secondary" href="${apiKey ? `/stremio/${encodeURIComponent(apiKey)}/manifest.json` : "/stremio/manifest.json"}" data-i18n="stremioInstall">Stremio</a>
          <a class="btn small secondary" href="/api?t=caps" target="_blank" data-i18n="caps">Caps</a>
        </div>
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
        <div class="copy-line">
          <div class="copy-label" data-i18n="quickStremio">Stremio</div>
          <code id="stremioManifestUrl"></code>
          <button type="button" class="btn small ghost" data-copy="stremioManifestUrl" data-i18n="copy">Copy</button>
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
          <label for="baseUrlSelect" data-i18n="baseUrl">Base URL</label>
          <select id="baseUrlSelect" name="baseUrl">
            <option value="https://extranet.torrentbay.st" ${currentBaseUrl === "https://extranet.torrentbay.st" ? "selected" : ""}>https://extranet.torrentbay.st</option>
            <option value="https://ext.to" ${currentBaseUrl === "https://ext.to" ? "selected" : ""}>https://ext.to</option>
            ${hasCustomBaseUrl ? `<option value="${htmlEscape(currentBaseUrl)}" selected>${htmlEscape(currentBaseUrl)}</option>` : ""}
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
          <div class="hint" data-i18n="sessionNameHint">Persistent FlareSolverr browser session name. Ignored by stateless solvers such as Byparr.</div>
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

        <div class="field" style="grid-column: 1 / -1;">
          <label data-i18n="fallbackBaseUrls">Fallback Mirror URLs</label>
          <input type="text" name="fallbackBaseUrls" placeholder="https://ext.to, https://search.extto.com" value="${htmlEscape(Array.isArray(c.fallbackBaseUrls) ? c.fallbackBaseUrls.join(", ") : String(c.fallbackBaseUrls || ""))}">
          <div class="hint" data-i18n="fallbackBaseUrlsHint">Comma-separated backup EXT mirrors used automatically if Base URL fails or times out.</div>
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
        <div class="check">
          <input id="tryDirectFirst" type="checkbox" name="tryDirectFirst" ${c.tryDirectFirst ? "checked" : ""}>
          <div>
            <label for="tryDirectFirst" data-i18n="tryDirectFirst">Try direct HTTP before FlareSolverr</label>
            <small data-i18n="tryDirectFirstHint">Optional: attempts a direct fetch first and falls back to the persistent FlareSolverr session on Cloudflare challenge.</small>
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

        <div class="field">
          <label data-i18n="stremioMaxStreams">Stremio Max Streams</label>
          <input type="number" min="1" max="25" name="stremioMaxStreams" value="${htmlEscape(c.stremioMaxStreams || 8)}">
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
        <div class="check">
          <input id="stremioEnabled" type="checkbox" name="stremioEnabled" ${c.stremioEnabled !== false ? "checked" : ""}>
          <div>
            <label for="stremioEnabled" data-i18n="stremioEnabled">Enable built-in Stremio P2P addon</label>
            <small data-i18n="stremioEnabledHint">Exposes /stremio/&lt;apikey&gt;/manifest.json so Stremio can query EXT streams directly without an external bridge.</small>
          </div>
        </div>
        <div class="check">
          <input id="magnetEnclosures" type="checkbox" name="magnetEnclosures" ${c.magnetEnclosures ? "checked" : ""}>
          <div>
            <label for="magnetEnclosures" data-i18n="magnetEnclosures">Use cached magnets in enclosures</label>
            <small data-i18n="magnetEnclosuresHint">Optional: when a magnet is already cached, the feed enclosure points to it instead of /download. No extra upstream lookups.</small>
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
        <div class="header-actions">
          <a id="qbitPluginDownload" class="btn small secondary" href="/extto_torznab_proxy.py" download="extto_torznab_proxy.py" data-i18n="downloadQbitPlugin">qBittorrent Plugin (.py)</a>
          <a id="rssFeedOpen" class="btn small secondary" href="/api?t=search" target="_blank" data-i18n="rssOpenXml">Open XML</a>
        </div>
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
window.__EXTTO_UI__ = ${JSON.stringify({
  i18n: UI_I18N,
  supportedLangs: SUPPORTED_UI_LANGS,
  initialStatus: {
    sessionReady: Boolean(sessionReady),
    sessionMode,
    fsBusy: Boolean(fsBusy),
    warmScheduled,
    currentWarmSeconds,
    currentWarmState,
    warmAgeSeconds: lastWarmAgeSeconds,
    lastWarmDurationSeconds: lastWarm ? Number(lastWarm.durationSeconds || 0) : null,
    lastWarmDurationMs: lastWarm ? Number(lastWarm.durationMs || 0) : null,
    lastWarmState: lastWarm ? lastWarm.state : null
  }
}).replace(/<\//g, "<\\/")};
${CLIENT_SCRIPT}
</script>
</body>
</html>`;
}

module.exports = {
  settingsHtml
};
