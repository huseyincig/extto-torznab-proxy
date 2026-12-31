const { getConfig, onConfigChange } = require("./config");
const { log, warn, normalizeBaseUrl, positiveInt } = require("./utils");
const { searchCache, clearExpiredCache } = require("./cache");
const { getSessionState, getEffectiveBaseUrl, withSessionLock, withFsLock, destroySessionUnlocked } = require("./flaresolverr");
const { buildBrowsePath } = require("./search-query");
const { fetchBrowse } = require("./torznab");

let lastWarm = null;
let currentWarm = null;
let warmPromise = null;
let warmIntervalHandle = null;
let timersStarted = false;
let warmTimerGen = 0;

onConfigChange((prev, next) => {
  if (
    timersStarted &&
    (Number(prev.warmIntervalMinutes) !== Number(next.warmIntervalMinutes) ||
      Boolean(prev.warmEnabled) !== Boolean(next.warmEnabled))
  ) {
    rescheduleWarmTimer();
  }
});

function getWarmSnapshot() {
  return { lastWarm, currentWarm };
}

function formatDurationView(seconds, ms) {
  if (typeof ms === "number" && ms > 0 && seconds < 1) {
    return `${ms}ms`;
  }
  return `${seconds || 0}s`;
}

function getCurrentWarmSeconds() {
  if (!currentWarm || !currentWarm.startedAt) {
    return null;
  }
  return Math.max(0, Math.floor((Date.now() - new Date(currentWarm.startedAt).getTime()) / 1000));
}

function getCurrentWarmState() {
  const config = getConfig();
  const runningSeconds = getCurrentWarmSeconds();
  if (runningSeconds === null) {
    return null;
  }
  return runningSeconds >= Number(config.coldThresholdSeconds || 30) ? "CHALLENGE" : "RUNNING";
}

// An expired latch no longer counts, so that an idle proxy probes the solver again
function isStatelessLatched(state, nowMs) {
  return state.sessionMode === "stateless" && nowMs < state.statelessUntil;
}

function isWarmScheduled() {
  return Boolean(getConfig().warmEnabled) && !isStatelessLatched(getSessionState(), performance.now());
}

function getWarmBadgeText() {
  const config = getConfig();
  if (!config.warmEnabled) {
    return "Off";
  }

  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE" ? `Challenge ${runningSeconds}s` : `Running ${runningSeconds}s`;
  }

  return isWarmScheduled() ? "On" : "Off";
}

function getWarmAgeView() {
  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE" ? `${runningSeconds}s CHALLENGE` : `${runningSeconds}s RUNNING`;
  }

  if (!lastWarm || !lastWarm.ok || !lastWarm.at) {
    return "—";
  }

  const ageSeconds = Math.max(0, Math.floor((Date.now() - new Date(lastWarm.at).getTime()) / 1000));
  return `${ageSeconds}s WARM`;
}

function getLastWarmRunView() {
  const runningSeconds = getCurrentWarmSeconds();
  const state = getCurrentWarmState();

  if (runningSeconds !== null) {
    return state === "CHALLENGE" ? `${runningSeconds}s CHALLENGE` : `${runningSeconds}s RUNNING`;
  }

  if (!lastWarm) {
    return "—";
  }

  if (!lastWarm.ok) {
    return `${formatDurationView(lastWarm.durationSeconds || 0, lastWarm.durationMs)} ERROR`;
  }

  return `${formatDurationView(lastWarm.durationSeconds || 0, lastWarm.durationMs)} ${lastWarm.state || "UNKNOWN"}`;
}

async function doWarm() {
  if (warmPromise) {
    return await warmPromise;
  }

  warmPromise = (async () => {
    const config = getConfig();
    const start = Date.now();
    const q = config.warmQuery || "warm";

    currentWarm = {
      running: true,
      query: q,
      startedAt: new Date().toISOString()
    };

    try {
      const baseUrl = getEffectiveBaseUrl(config);
      const warmCacheKey = baseUrl + buildBrowsePath(q);
      searchCache.delete(warmCacheKey);

      await fetchBrowse(q);

      const durationMs = Date.now() - start;
      const duration = Math.round(durationMs / 1000);

      lastWarm = {
        ok: true,
        query: q,
        durationSeconds: duration,
        durationMs,
        cacheBypassed: true,
        state: duration >= Number(config.coldThresholdSeconds || 30) ? "COLD_OR_CHALLENGE" : "WARM",
        at: new Date().toISOString()
      };

      log("[warm]", `query=${q}`, `duration=${duration}s`, `durationMs=${durationMs}`, `state=${lastWarm.state}`, "cacheBypassed=true");

      return lastWarm;
    } catch (e) {
      const durationMs = Date.now() - start;
      const duration = Math.round(durationMs / 1000);

      lastWarm = {
        ok: false,
        query: q,
        durationSeconds: duration,
        durationMs,
        cacheBypassed: true,
        state: "ERROR",
        error: e.message || String(e),
        at: new Date().toISOString()
      };

      warn("[warm] failed", e.message || e);

      return lastWarm;
    } finally {
      currentWarm = null;
      warmPromise = null;
    }
  })();

  return await warmPromise;
}

function runWarmTick(reason) {
  const config = getConfig();
  if (!config.warmEnabled) return Promise.resolve();

  log("[warm] scheduled", reason || "timer");

  return doWarm().catch(e => {
    warn("[warm] background failed", e.message || e);
  });
}

// Returns 0 when a warm run is due now
function computeNextWarmDelayMs(state, intervalMs, nowMs) {
  // A stateless solver keeps no session to warm
  if (isStatelessLatched(state, nowMs)) {
    return intervalMs;
  }
  if (state.fsBusy) {
    return Math.min(intervalMs, 30000);
  }
  // A recent successful request postpones the run
  if (state.sessionReady && state.lastFetched !== null) {
    const remainingMs = Math.min(state.lastFetched + intervalMs - nowMs, intervalMs);
    if (remainingMs > 50) return remainingMs;
  }
  return 0;
}

function rescheduleWarmTimer() {
  const config = getConfig();
  const gen = ++warmTimerGen;
  if (warmIntervalHandle) {
    clearTimeout(warmIntervalHandle);
    warmIntervalHandle = null;
  }

  if (!config.warmEnabled) {
    return;
  }

  // config.json may be hand-edited; setTimeout fires after 1ms on NaN or values above 2^31-1
  const intervalMs = positiveInt(config.warmIntervalMinutes, 10, 1, 1440) * 60 * 1000;
  const schedule = delayMs => {
    warmIntervalHandle = setTimeout(() => {
      const nextDelayMs = computeNextWarmDelayMs(getSessionState(), intervalMs, performance.now());
      if (nextDelayMs > 0) {
        schedule(nextDelayMs);
        return;
      }

      runWarmTick("interval")
        .catch(e => {
          warn("[warm] interval failed", e.message || e);
        })
        .finally(() => {
          // A reschedule or disable during the run owns the timer now
          if (gen === warmTimerGen) schedule(intervalMs);
        });
    }, delayMs);

    if (typeof warmIntervalHandle.unref === "function") {
      warmIntervalHandle.unref();
    }
  };

  schedule(intervalMs);
}

function startWarmTimer() {
  const startupTimer = setTimeout(() => {
    runWarmTick("startup").catch(e => {
      warn("[warm] startup failed", e.message || e);
    });
  }, 5000);

  if (typeof startupTimer.unref === "function") {
    startupTimer.unref();
  }

  rescheduleWarmTimer();
}

function startBackgroundTimers() {
  if (timersStarted) return;
  timersStarted = true;

  setInterval(() => {
    const r = clearExpiredCache();
    if (r.removedSearches > 0 || r.removedMagnets > 0) {
      log("[cache] expired removed searches=", r.removedSearches, "magnets=", r.removedMagnets);
    }
  }, 5 * 60 * 1000).unref();

  setInterval(async () => {
    try {
      const config = getConfig();
      const state = getSessionState();
      const idle = Date.now() - state.lastUsed;
      const idleTimeoutMs = Number(config.idleTimeoutMinutes || 360) * 60 * 1000;

      if (state.sessionReady && idle > idleTimeoutMs) {
        log("[idle] destroying session after", config.idleTimeoutMinutes, "minutes");
        await withFsLock(async () => {
          await withSessionLock(async () => {
            const fresh = getSessionState();
            if (fresh.sessionReady && Date.now() - fresh.lastUsed > idleTimeoutMs) {
              await destroySessionUnlocked();
            }
          });
        });
      }
    } catch (e) {
      warn("[idle] session cleanup failed:", e.message || e);
    }
  }, 60 * 1000).unref();

  startWarmTimer();
}

module.exports = {
  getWarmSnapshot,
  formatDurationView,
  getCurrentWarmSeconds,
  getCurrentWarmState,
  isWarmScheduled,
  getWarmBadgeText,
  getWarmAgeView,
  getLastWarmRunView,
  doWarm,
  runWarmTick,
  computeNextWarmDelayMs,
  rescheduleWarmTimer,
  startWarmTimer,
  startBackgroundTimers
};
