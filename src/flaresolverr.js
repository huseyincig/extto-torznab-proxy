const { getConfig, onConfigChange, parseFallbackBaseUrls } = require("./config");
const { log, warn, normalizeBaseUrl, formatFetchError } = require("./utils");
const { searchCache, magnetCache, searchTokenCache } = require("./cache");

const FAILOVER_TTL_MS = 15 * 60 * 1000;
const STATELESS_TTL_MS = 60 * 60 * 1000;
const ROOT_PROBE_TIMEOUT_MS = 2000;
// Too busy to tell anything about the solver's capabilities
const TRANSIENT_STATUSES = new Set([429, 503]);
const DIRECT_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let sessionReady = false;
let activeSessionName = "";
let pendingDestroySessionName = "";
let sessionPending = 0;
let sessionBusy = false;
let fsPending = 0;
let fsBusy = false;
let lastUsed = Date.now();
// Monotonic time of the last successful FlareSolverr fetch
let lastFetched = null;
let activeFailoverBase = "";
let activeFailoverUntil = 0;
// "unknown" | "persistent" | "stateless" (solver without sessions, e.g. Byparr)
let sessionMode = "unknown";
let statelessUntil = 0;
// Guards against async results of a previous configuration being committed
let solverEpoch = 0;

let sessionQueue = Promise.resolve();
let fsQueue = Promise.resolve();

onConfigChange((prev, next) => {
  const baseChanged = normalizeBaseUrl(prev.baseUrl) !== normalizeBaseUrl(next.baseUrl);
  const publicChanged = normalizeBaseUrl(prev.publicUrl) !== normalizeBaseUrl(next.publicUrl);
  const fallbackChanged = JSON.stringify(parseFallbackBaseUrls(prev.fallbackBaseUrls))
    !== JSON.stringify(parseFallbackBaseUrls(next.fallbackBaseUrls));

  if (
    baseChanged ||
    prev.flaresolverrUrl !== next.flaresolverrUrl ||
    prev.sessionName !== next.sessionName
  ) {
    if (prev.sessionName && prev.sessionName !== next.sessionName && activeSessionName === prev.sessionName) {
      pendingDestroySessionName = prev.sessionName;
    }
    sessionReady = false;
    lastFetched = null;
    solverEpoch++;
  }

  if (prev.flaresolverrUrl !== next.flaresolverrUrl) {
    resetSolverCapability();
  }

  if (baseChanged || fallbackChanged) {
    activeFailoverBase = "";
    activeFailoverUntil = 0;
    searchTokenCache.clear();
  }

  if (baseChanged) {
    magnetCache.clear();
  }

  if (baseChanged || publicChanged) {
    searchCache.clear();
  }
});

function getCandidateBaseUrls(cfg = getConfig()) {
  const primary = normalizeBaseUrl(cfg && cfg.baseUrl);
  const fallbacks = parseFallbackBaseUrls(cfg && cfg.fallbackBaseUrls);
  const out = [];
  const seen = new Set();

  for (const url of [primary, ...fallbacks]) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function getEffectiveBaseUrl(cfg = getConfig(), nowMs = Date.now()) {
  const candidates = getCandidateBaseUrls(cfg);
  const primary = candidates[0] || "";

  if (
    activeFailoverBase &&
    activeFailoverUntil > nowMs &&
    candidates.includes(activeFailoverBase)
  ) {
    return activeFailoverBase;
  }

  if (activeFailoverBase && activeFailoverUntil <= nowMs) {
    activeFailoverBase = "";
    activeFailoverUntil = 0;
  }

  return primary;
}

function getOrderedCandidateBaseUrls(cfg = getConfig(), nowMs = Date.now()) {
  const candidates = getCandidateBaseUrls(cfg);
  const effective = getEffectiveBaseUrl(cfg, nowMs);
  if (!effective || candidates[0] === effective) {
    return candidates;
  }
  return [effective, ...candidates.filter(u => u !== effective)];
}

function resetFailoverState() {
  activeFailoverBase = "";
  activeFailoverUntil = 0;
}

function getSessionState() {
  return {
    sessionReady,
    sessionBusy,
    fsBusy,
    lastUsed,
    lastFetched,
    sessionMode,
    statelessUntil,
    solverReady: sessionReady || (sessionMode === "stateless" && lastFetched !== null),
    activeBaseUrl: getEffectiveBaseUrl()
  };
}

function resetSolverCapability() {
  sessionMode = "unknown";
  statelessUntil = 0;
}

function latchStateless() {
  sessionMode = "stateless";
  statelessUntil = performance.now() + STATELESS_TTL_MS;
  sessionReady = false;
  activeSessionName = "";
  lastFetched = null;
  log("[solver] no session support, using stateless requests");
}

function touchLastUsed() {
  lastUsed = Date.now();
}

function withSessionLock(fn) {
  sessionPending++;
  sessionBusy = true;

  const run = sessionQueue.then(fn, fn).finally(() => {
    sessionPending = Math.max(0, sessionPending - 1);
    sessionBusy = sessionPending > 0;
  });

  sessionQueue = run.catch(() => {});

  return run;
}

function withFsLock(fn) {
  fsPending++;
  fsBusy = true;

  const run = fsQueue.then(fn, fn).finally(() => {
    fsPending = Math.max(0, fsPending - 1);
    fsBusy = fsPending > 0;
  });

  fsQueue = run.catch(() => {});

  return run;
}

async function fsCall(payload) {
  const config = getConfig();
  const url = config.flaresolverrUrl;
  const timeoutMs = Math.max(Number(config.requestTimeoutMs || 120000) + 15000, 30000);

  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw formatFetchError("FlareSolverr unreachable", url, e);
  }

  const text = await r.text();
  // An answer from the solver, as opposed to a transport failure
  const solverError = message => Object.assign(new Error(message), { solverError: true, solverStatus: r.status });

  if (!r.ok) {
    throw solverError("FlareSolverr HTTP " + r.status + ": " + text.slice(0, 300));
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!json || typeof json !== "object") {
    throw solverError("FlareSolverr bad JSON response: " + text.slice(0, 300));
  }

  if (json.status && json.status !== "ok") {
    throw solverError("FlareSolverr status " + json.status + ": " + (json.message || ""));
  }

  return json;
}

async function destroySessionUnlocked(targetName = "") {
  const config = getConfig();
  const names = [];
  if (pendingDestroySessionName) {
    names.push(pendingDestroySessionName);
    pendingDestroySessionName = "";
  }
  const primaryName = targetName || activeSessionName || config.sessionName;
  if (primaryName && !names.includes(primaryName)) {
    names.push(primaryName);
  }
  if (config.sessionName && !names.includes(config.sessionName)) {
    names.push(config.sessionName);
  }

  for (const name of names) {
    try {
      await fsCall({
        cmd: "sessions.destroy",
        session: name
      });
    } catch (e) {
      warn("[session] destroy ignored:", e.message || e);
    }
  }

  activeSessionName = "";
  sessionReady = false;
  lastFetched = null;
}

// Returns false when the configuration changed while the session was being created
async function createSessionUnlocked() {
  const epoch = solverEpoch;
  const name = getConfig().sessionName;
  await fsCall({
    cmd: "sessions.create",
    session: name
  });

  if (epoch !== solverEpoch) {
    if (name !== getConfig().sessionName) pendingDestroySessionName = name;
    return false;
  }

  activeSessionName = name;
  sessionReady = true;
  sessionMode = "persistent";
  statelessUntil = 0;
  lastUsed = Date.now();

  log("[session] created", name);
  return true;
}

// Neither answer starts a browser: Byparr redirects its root to the API docs,
// FlareSolverr greets with JSON
async function probeSolverRoot() {
  try {
    const origin = new URL(getConfig().flaresolverrUrl).origin;
    const r = await fetch(`${origin}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(ROOT_PROBE_TIMEOUT_MS)
    });
    if (r.status === 200) {
      const json = await r.json();
      return String(json?.msg || "").includes("FlareSolverr") ? "sessions" : "unknown";
    }
    await r.body?.cancel?.();
    const docs = r.status >= 300 && r.status < 400 && String(r.headers.get("location") || "").endsWith("/docs");
    return docs ? "stateless" : "unknown";
  } catch {
    return "unknown";
  }
}

// session is null for stateless requests; a usable trial request latches that mode if latchable
async function prepareSessionUnlocked() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const epoch = solverEpoch;

    if (sessionMode === "stateless") {
      if (performance.now() < statelessUntil) return { session: null, epoch };
      resetSolverCapability();
    }

    if (sessionReady) return { session: getConfig().sessionName, epoch };

    let probe = "unknown";
    if (sessionMode === "unknown") {
      probe = await probeSolverRoot();
      if (epoch !== solverEpoch) continue;
      if (probe === "stateless") return { session: null, trial: true, latchable: true, epoch };
    }

    try {
      await destroySessionUnlocked();
      if (await createSessionUnlocked()) return { session: getConfig().sessionName, epoch };
    } catch (e) {
      if (epoch !== solverEpoch) continue;
      if (!e.solverError) throw e;
      const trial = latchable => ({ session: null, trial: true, latchable, trialError: e, epoch });
      const notImplemented = e.solverStatus === 501;

      // A known session-capable solver is only downgraded by 501, or when
      // another product has taken over its URL
      if (sessionMode === "persistent" && !notImplemented) {
        const replaced = (await probeSolverRoot()) === "stateless";
        if (epoch !== solverEpoch) continue;
        if (replaced) return trial(true);
        throw e;
      }
      if (TRANSIENT_STATUSES.has(e.solverStatus)) throw e;
      // A FlareSolverr hiccup is bridged once, without giving up on sessions
      return trial(notImplemented || probe !== "sessions");
    }
  }

  throw new Error("FlareSolverr configuration changed while preparing the session");
}

async function prepareSession() {
  return await withSessionLock(prepareSessionUnlocked);
}

async function resetSession() {
  return await withSessionLock(async () => {
    log("[session] reset");
    await destroySessionUnlocked();
    return await createSessionUnlocked();
  });
}

// Manual reset: detects the solver capability again. Only positive evidence
// reports a stateless solver, so that a broken one stays visible
async function resetSolverSession() {
  return await withSessionLock(async () => {
    resetSolverCapability();
    log("[session] reset");

    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = solverEpoch;
      const probe = await probeSolverRoot();
      if (epoch !== solverEpoch) continue;

      if (probe !== "stateless") {
        try {
          await destroySessionUnlocked();
          if (await createSessionUnlocked()) return { sessionReset: true };
          continue;
        } catch (e) {
          if (epoch !== solverEpoch) continue;
          if (!e.solverError) throw e;
          if (e.solverStatus !== 501 && (await probeSolverRoot()) !== "stateless") throw e;
          if (epoch !== solverEpoch) continue;
        }
      }

      latchStateless();
      return { sessionReset: false };
    }

    throw new Error("Configuration changed during session reset");
  });
}

function cookieMatchesTarget(cookie, target) {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.value === "undefined") {
    return false;
  }
  const name = cookie.name;
  const value = String(cookie.value);

  // RFC 6265 token / cookie-octet validation
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return false;
  if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/.test(value)) return false;

  if (!target) return true;

  if (cookie.secure && target.protocol !== "https:") {
    return false;
  }

  if (typeof cookie.domain === "string" && cookie.domain.trim()) {
    const rawDomain = cookie.domain.trim().toLowerCase();
    const host = target.hostname.toLowerCase();
    const bare = rawDomain.startsWith(".") ? rawDomain.slice(1) : rawDomain;
    const matchesDomain = rawDomain.startsWith(".")
      ? host === bare || host.endsWith("." + bare)
      : host === bare;
    if (!matchesDomain) return false;
  }

  if (typeof cookie.path === "string" && cookie.path.startsWith("/")) {
    const p = cookie.path;
    const prefix = p.endsWith("/") ? p : `${p}/`;
    if (target.pathname !== p && !target.pathname.startsWith(prefix)) {
      return false;
    }
  }

  return true;
}

function cookiesToHeader(cookies, targetUrl = "") {
  if (!Array.isArray(cookies)) return "";

  let target = null;
  if (targetUrl) {
    try {
      target = new URL(targetUrl);
    } catch {
      target = null;
    }
  }

  return cookies
    .filter(c => cookieMatchesTarget(c, target))
    .map(c => `${c.name}=${c.value}`)
    .join("; ");
}

function parseSetCookieHeaders(headers, originUrl) {
  if (!headers || typeof headers.getSetCookie !== "function") return [];
  let host = "";
  try {
    host = new URL(originUrl).hostname;
  } catch {}

  const out = [];
  for (const raw of headers.getSetCookie()) {
    const parts = String(raw || "").split(";").map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf("=");
    if (eq <= 0) continue;
    const cookie = {
      name: parts[0].slice(0, eq).trim(),
      value: parts[0].slice(eq + 1).trim(),
      domain: host,
      path: "/",
      secure: false
    };
    for (let i = 1; i < parts.length; i++) {
      const seg = parts[i];
      const low = seg.toLowerCase();
      if (low === "secure") cookie.secure = true;
      else if (low.startsWith("domain=")) cookie.domain = seg.slice(7).trim();
      else if (low.startsWith("path=")) cookie.path = seg.slice(5).trim() || "/";
    }
    out.push(cookie);
  }
  return out;
}

function getUserAgent(solution) {
  return (
    solution &&
    (
      solution.userAgent ||
      solution.user_agent ||
      solution.headers?.["user-agent"] ||
      solution.headers?.["User-Agent"]
    )
  ) || "Mozilla/5.0";
}

function isCloudflareChallengeHtml(html) {
  const s = String(html || "");
  return (
    /<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(s) ||
    /\/cdn-cgi\/challenge-platform\//i.test(s) ||
    /window\._cf_chl_opt\b/i.test(s)
  );
}

function isUpstreamChallengeResponse(res, html = "") {
  if (res && res.headers && String(res.headers.get("cf-mitigated") || "").toLowerCase() === "challenge") {
    return true;
  }
  if (res && (res.status === 403 || res.status === 503) && isCloudflareChallengeHtml(html)) {
    return true;
  }
  return isCloudflareChallengeHtml(html);
}

function isAllowedUpstreamRedirect(nextUrl, allowedOrigins) {
  try {
    const parsed = new URL(nextUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

async function fetchHtmlDirect(targetUrl) {
  const config = getConfig();
  const timeoutMs = Math.min(Math.max(Number(config.requestTimeoutMs || 120000), 10000), 25000);
  lastUsed = Date.now();

  const allowedOrigins = new Set();
  for (const cand of getCandidateBaseUrls(config)) {
    try { allowedOrigins.add(new URL(cand).origin); } catch {}
  }
  try { allowedOrigins.add(new URL(targetUrl).origin); } catch {}

  let currentUrl = targetUrl;
  let r;
  for (let hop = 0; hop <= 3; hop++) {
    try {
      r = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": DIRECT_USER_AGENT,
          "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9"
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      throw formatFetchError("Direct upstream fetch failed", currentUrl, e);
    }

    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location") || "";
      await r.body?.cancel?.();
      if (!loc || hop === 3) {
        throw new Error(`Direct fetch blocked redirect: HTTP ${r.status}`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch {
        throw new Error(`Direct fetch invalid redirect target: HTTP ${r.status}`);
      }
      if (!isAllowedUpstreamRedirect(nextUrl, allowedOrigins)) {
        throw new Error(`Direct fetch cross-origin redirect blocked: HTTP ${r.status}`);
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (String(r.headers.get("cf-mitigated") || "").toLowerCase() === "challenge") {
    await r.body?.cancel?.();
    const err = new Error(`Direct fetch Cloudflare challenge: HTTP ${r.status}`);
    err.isChallenge = true;
    throw err;
  }

  const html = await r.text();

  if (isUpstreamChallengeResponse(r, html)) {
    const err = new Error(`Direct fetch Cloudflare challenge: HTTP ${r.status}`);
    err.isChallenge = true;
    throw err;
  }

  if (!r.ok) {
    const err = new Error(`Direct fetch HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }

  if (!html || !html.trim()) {
    throw new Error("empty html response");
  }

  return {
    html,
    viaDirect: true,
    solution: {
      url: r.url || targetUrl,
      status: r.status,
      response: html,
      cookies: parseSetCookieHeaders(r.headers, r.url || targetUrl),
      userAgent: DIRECT_USER_AGENT
    }
  };
}

async function fetchHtmlViaFlaresolverr(targetUrl) {
  try {
    const result = await requestViaFlaresolverr(targetUrl);
    lastFetched = performance.now();
    return result;
  } catch (e) {
    lastFetched = null;
    throw e;
  }
}

function requestPage(targetUrl, session) {
  return fsCall({
    cmd: "request.get",
    url: targetUrl,
    ...(session ? { session } : {}),
    maxTimeout: Number(getConfig().requestTimeoutMs || 120000)
  });
}

function assertPageStatus(solution) {
  if (!solution.response) {
    throw new Error("empty html response");
  }
  if (Number(solution.status) >= 400) {
    throw new Error(`upstream HTTP ${solution.status}`);
  }
}

function toPageResult(pageRes) {
  const solution = pageRes && pageRes.solution ? pageRes.solution : {};
  assertPageStatus(solution);
  const html = solution.response;

  if (isCloudflareChallengeHtml(html)) {
    throw new Error("upstream Cloudflare challenge unsolved");
  }

  return {
    html,
    viaDirect: false,
    solution
  };
}

// Stateless requests have no session to reset; a failure goes to mirror failover
async function requestStateless(targetUrl, plan) {
  try {
    const result = toPageResult(await requestPage(targetUrl, null));
    if (plan.trial && plan.latchable !== false && plan.epoch === solverEpoch) latchStateless();
    return result;
  } catch (e) {
    if (plan.trialError) throw new Error(e.message, { cause: plan.trialError });
    throw e;
  }
}

async function requestViaFlaresolverr(targetUrl) {
  const plan = await prepareSession();

  lastUsed = Date.now();

  if (!plan.session) return await requestStateless(targetUrl, plan);

  let pageRes;

  try {
    pageRes = await requestPage(targetUrl, plan.session);
    assertPageStatus((pageRes && pageRes.solution) || {});
  } catch (e) {
    warn("[retry] request.get failed, resetting session:", e.message || e);

    let session = null;
    if (plan.epoch === solverEpoch) {
      try {
        if (await resetSession()) session = getConfig().sessionName;
      } catch (resetError) {
        if (plan.epoch === solverEpoch) throw resetError;
      }
    }
    // The configuration changed: plan the retry for the current solver
    if (!session) {
      const next = await prepareSession();
      if (!next.session) return await requestStateless(targetUrl, next);
      session = next.session;
    }

    pageRes = await requestPage(targetUrl, session);
  }

  return toPageResult(pageRes);
}

async function fetchPageFromOrigin(targetUrl) {
  const config = getConfig();

  if (config.tryDirectFirst) {
    try {
      const directRes = await fetchHtmlDirect(targetUrl);
      log("[direct] fetched", targetUrl);
      return directRes;
    } catch (e) {
      warn("[direct] falling back to FlareSolverr for", targetUrl, ":", e.message || e);
    }
  }

  return await fetchHtmlViaFlaresolverr(targetUrl);
}

async function fetchPageWithFailover(relPath) {
  const config = getConfig();
  const primary = normalizeBaseUrl(config.baseUrl);
  const candidates = getOrderedCandidateBaseUrls(config);
  const cleanPath = String(relPath || "").startsWith("/") ? String(relPath) : `/${relPath}`;

  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const base = candidates[i];
    const targetUrl = base + cleanPath;

    try {
      const res = await fetchPageFromOrigin(targetUrl);
      if (base !== primary) {
        if (activeFailoverBase !== base) {
          warn("[failover] switched active mirror to", base);
        }
        activeFailoverBase = base;
        activeFailoverUntil = Date.now() + FAILOVER_TTL_MS;
      } else if (activeFailoverBase) {
        log("[failover] restored primary mirror", primary);
        activeFailoverBase = "";
        activeFailoverUntil = 0;
      }

      return {
        ...res,
        baseUrl: base,
        url: targetUrl
      };
    } catch (e) {
      lastErr = e;
      if (i + 1 < candidates.length) {
        warn("[failover] mirror failed:", base, "->", e.message || e, "| trying next mirror:", candidates[i + 1]);
      }
    }
  }

  throw lastErr || new Error("No upstream mirror available");
}

module.exports = {
  FAILOVER_TTL_MS,
  getCandidateBaseUrls,
  getEffectiveBaseUrl,
  getOrderedCandidateBaseUrls,
  resetFailoverState,
  getSessionState,
  touchLastUsed,
  withSessionLock,
  withFsLock,
  fsCall,
  destroySessionUnlocked,
  createSessionUnlocked,
  prepareSessionUnlocked,
  prepareSession,
  resetSession,
  resetSolverSession,
  cookieMatchesTarget,
  cookiesToHeader,
  getUserAgent,
  isCloudflareChallengeHtml,
  isUpstreamChallengeResponse,
  fetchHtmlDirect,
  fetchHtmlViaFlaresolverr,
  fetchPageFromOrigin,
  fetchPageWithFailover
};
