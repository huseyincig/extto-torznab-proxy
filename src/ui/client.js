(function () {
  var boot = window.__EXTTO_UI__ || {};
  var i18n = boot.i18n || {};
  var supportedLangs = boot.supportedLangs || ["en"];
  var en = i18n.en;

  if (new URLSearchParams(window.location.search).get("saved") === "1") {
    var cleanParams = new URLSearchParams(window.location.search);
    cleanParams.delete("saved");
    var nextSearch = cleanParams.toString();
    window.history.replaceState(null, "", window.location.pathname + (nextSearch ? "?" + nextSearch : ""));
  }

  function detectBrowserLang() {
    var list = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || "en"];

    for (var i = 0; i < list.length; i++) {
      var code = String(list[i] || "").trim().toLowerCase().split(/[-_]/)[0];
      if (code && supportedLangs.indexOf(code) >= 0) {
        return code;
      }
    }

    return "en";
  }

  var langCode = detectBrowserLang();
  var dict = i18n[langCode] || en;

  document.documentElement.lang = langCode;

  var initialStatus = boot.initialStatus || {};

  document.querySelectorAll("[data-i18n]").forEach(function (el) {
    var key = el.getAttribute("data-i18n");
    el.textContent = dict[key] || en[key] || el.textContent;
  });

  document.querySelectorAll("[data-i18n-title]").forEach(function (el) {
    var key = el.getAttribute("data-i18n-title");
    el.title = dict[key] || en[key] || el.title;
    el.setAttribute("aria-label", el.title);
  });

  function stateText(state) {
    if (state === "WARM") return dict.warmState || "WARM";
    if (state === "COLD_OR_CHALLENGE") return dict.coldChallengeState || "COLD/CHALLENGE";
    if (state === "ERROR") return dict.errorState || "ERROR";
    if (state === "RUNNING") return dict.runningState || "RUNNING";
    if (state === "CHALLENGE") return dict.challengeState || "CHALLENGE";
    return state || "—";
  }

  function durationText(seconds, ms) {
    seconds = Number(seconds || 0);
    ms = Number(ms || 0);
    if (seconds < 1 && ms > 0) return ms + "ms";
    return seconds + "s";
  }

  function setText(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function applyInitialStatus() {
    var sessionText = initialStatus.sessionMode === "stateless"
      ? (dict.stateless || "Stateless")
      : (initialStatus.sessionReady ? (dict.ready || "Ready") : (dict.cold || "Cold"));
    setText("sessionStatus", (dict.session || "Session") + ": " + sessionText);

    if (initialStatus.currentWarmSeconds !== null) {
      var warmRunState = initialStatus.currentWarmState === "CHALLENGE" ? (dict.challengeState || "CHALLENGE") : (dict.runningState || "RUNNING");
      setText("warmStatus", (dict.warm || "Warm") + ": " + warmRunState + " " + initialStatus.currentWarmSeconds + "s");
    } else {
      setText("warmStatus", (dict.warm || "Warm") + ": " + (initialStatus.warmScheduled ? (dict.on || "On") : (dict.off || "Off")));
    }

    setText("fsStatus", "FlareSolverr: " + (initialStatus.fsBusy ? (dict.busy || "Busy") : (dict.idle || "Idle")));

    if (initialStatus.currentWarmSeconds !== null) {
      var currentStateText = initialStatus.currentWarmState === "CHALLENGE" ? (dict.challengeState || "CHALLENGE") : (dict.runningState || "RUNNING");
      setText("warmAgeVal", initialStatus.currentWarmSeconds + "s " + currentStateText);
      setText("lastWarmRunVal", initialStatus.currentWarmSeconds + "s " + currentStateText);
    } else {
      setText("warmAgeVal", initialStatus.warmAgeSeconds === null ? "—" : initialStatus.warmAgeSeconds + "s " + (dict.warmState || "WARM"));
      setText("lastWarmRunVal", initialStatus.lastWarmState ? durationText(initialStatus.lastWarmDurationSeconds, initialStatus.lastWarmDurationMs) + " " + stateText(initialStatus.lastWarmState) : "—");
    }
  }

  applyInitialStatus();

  var torznabUrl = document.getElementById("torznabUrl");
  if (torznabUrl && !torznabUrl.textContent.trim()) {
    torznabUrl.textContent = window.location.origin;
  }

  function updateRssBuilderUrl() {
    var base = (torznabUrl && torznabUrl.textContent.trim()) || window.location.origin;
    while (base.slice(-1) === "/") {
      base = base.slice(0, -1);
    }

    var userNickEl = document.getElementById("rssUserNick");
    var keywordEl = document.getElementById("rssKeyword");
    var extCatEl = document.getElementById("rssExtCat");
    var ageEl = document.getElementById("rssAge");
    var sortEl = document.getElementById("rssSort");
    var orderEl = document.getElementById("rssOrder");
    var apiKeyEl = document.getElementById("apiKeyInput");
    var feedUrlEl = document.getElementById("rssFeedUrl");
    var feedOpenEl = document.getElementById("rssFeedOpen");

    if (!feedUrlEl) return;

    var params = ["t=search"];
    var qVal = keywordEl ? keywordEl.value.trim() : "";
    var nickVal = userNickEl ? userNickEl.value.trim() : "";
    var catVal = extCatEl ? extCatEl.value.trim() : "";
    var ageVal = ageEl ? ageEl.value.trim() : "";
    var sortVal = sortEl ? sortEl.value.trim() : "";
    var orderVal = orderEl ? orderEl.value.trim() : "";
    var keyVal = apiKeyEl ? apiKeyEl.value.trim() : "";

    if (qVal) params.push("q=" + encodeURIComponent(qVal).replace(/%20/g, "+"));
    if (nickVal) params.push("user_nick=" + encodeURIComponent(nickVal));
    if (catVal) params.push("ext_cat=" + encodeURIComponent(catVal));
    if (ageVal !== "") params.push("age=" + encodeURIComponent(ageVal));
    if (sortVal) params.push("sort=" + encodeURIComponent(sortVal));
    if (orderVal) params.push("order=" + encodeURIComponent(orderVal));
    if (keyVal) params.push("apikey=" + encodeURIComponent(keyVal));

    var fullUrl = base + "/api?" + params.join("&");
    feedUrlEl.textContent = fullUrl;
    if (feedOpenEl) {
      feedOpenEl.href = "/api?" + params.join("&");
    }

    var quickApiKeyEl = document.getElementById("apiKey");
    if (quickApiKeyEl && apiKeyEl) {
      quickApiKeyEl.textContent = keyVal;
    }

    var stremioUrlEl = document.getElementById("stremioManifestUrl");
    var stremioInstallEl = document.getElementById("stremioInstallBtn");
    var stremioPath = keyVal ? ("/stremio/" + encodeURIComponent(keyVal) + "/manifest.json") : "/stremio/manifest.json";
    var stremioFullUrl = base + stremioPath;
    if (stremioUrlEl) {
      stremioUrlEl.textContent = stremioFullUrl;
    }
    if (stremioInstallEl) {
      var stremioNoProto = stremioFullUrl.indexOf("https://") === 0
        ? stremioFullUrl.slice(8)
        : (stremioFullUrl.indexOf("http://") === 0 ? stremioFullUrl.slice(7) : stremioFullUrl);
      stremioInstallEl.href = "stremio://" + stremioNoProto;
      stremioInstallEl.removeAttribute("target");
    }
  }

  ["rssUserNick", "rssKeyword", "rssExtCat", "rssAge", "rssSort", "rssOrder", "apiKeyInput"].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", updateRssBuilderUrl);
      el.addEventListener("change", updateRssBuilderUrl);
      if (id === "rssUserNick" || id === "rssKeyword") {
        el.addEventListener("keydown", function (e) {
          if (e.key === "Enter") {
            e.preventDefault();
            updateRssBuilderUrl();
          }
        });
      }
    }
  });

  updateRssBuilderUrl();

  function fallbackCopyText(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();

    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }

    document.body.removeChild(ta);
    return ok;
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }

    return fallbackCopyText(text);
  }

  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    var resetTimer = null;
    btn.addEventListener("click", async function () {
      var id = btn.getAttribute("data-copy");
      var el = document.getElementById(id);
      if (!el) return;

      if (!btn.dataset.originalText) {
        btn.dataset.originalText = btn.textContent;
      }

      var text = el.textContent.trim();
      var ok = await copyText(text);

      if (ok) {
        btn.textContent = dict.copied || "Copied";
      } else {
        btn.textContent = dict.copyFailed || "Failed";
      }

      if (resetTimer) {
        clearTimeout(resetTimer);
      }
      resetTimer = setTimeout(function () {
        btn.textContent = btn.dataset.originalText || dict.copy || "Copy";
        resetTimer = null;
      }, 1200);
    });
  });

  var toast = document.getElementById("actionToast");

  function showToast(text, kind) {
    if (!toast) return;
    toast.hidden = false;
    toast.className = "toast " + (kind || "");
    toast.textContent = text;
  }

  function setBusy(btn, busy) {
    if (!btn) return;
    if (busy) {
      btn.dataset.oldText = btn.textContent;
      btn.textContent = dict.running || "Running...";
      btn.disabled = true;
      btn.style.opacity = ".72";
      btn.style.cursor = "wait";
    } else {
      btn.textContent = btn.dataset.oldText || btn.textContent;
      btn.disabled = false;
      btn.style.opacity = "";
      btn.style.cursor = "";
    }
  }

  async function callJson(url, options) {
    options = options || {};
    options.cache = "no-store";
    var r = await fetch(url, options);
    var text = await r.text();
    var json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (!r.ok) {
      throw new Error((json && (json.error || json.message)) || text || ("HTTP " + r.status));
    }
    return json || { ok: true, text: text };
  }

  function showApiKeyConfirm() {
    var overlay = document.getElementById("apiKeyConfirmOverlay");
    var okBtn = document.getElementById("apiKeyConfirmOk");
    var cancelBtn = document.getElementById("apiKeyConfirmCancel");

    if (!overlay || !okBtn || !cancelBtn) {
      return Promise.resolve(window.confirm(dict.apiKeyRotateConfirm || "Generate new API key?"));
    }

    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    overlay.hidden = false;
    okBtn.focus();

    return new Promise(function (resolve) {
      function close(value) {
        overlay.hidden = true;
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        overlay.removeEventListener("click", onOverlay);
        document.removeEventListener("keydown", onKey);
        if (!value) {
          armRefresh();
        }
        resolve(value);
      }

      function onOk() { close(true); }
      function onCancel() { close(false); }
      function onOverlay(e) { if (e.target === overlay) close(false); }
      function onKey(e) { if (e.key === "Escape") close(false); }

      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      overlay.addEventListener("click", onOverlay);
      document.addEventListener("keydown", onKey);
    });
  }

  window.copyApiKeyFromInput = async function () {
    var input = document.getElementById("apiKeyInput");
    if (!input) return;

    var ok = await copyText(input.value.trim());

    if (ok) {
      showToast(dict.apiKeyCopied || "API key copied", "ok");
    } else {
      showToast(dict.apiKeyCopyFailed || "API key copy failed", "err");
    }
  };

  window.regenerateApiKey = async function (btn) {
    var input = document.getElementById("apiKeyInput");
    if (!input) return;

    var confirmed = await showApiKeyConfirm();
    if (!confirmed) return;

    try {
      actionBusy = true;
      pauseRefresh();
      setBusy(btn, true);
      showToast(dict.running || "Running...", "");

      var j = await callJson("/api-key/regenerate", { method: "POST" });
      if (!j || !j.apiKey) throw new Error("No API key returned");

      input.value = j.apiKey;
      var quickApiKey = document.getElementById("apiKey");
      if (quickApiKey) quickApiKey.textContent = j.apiKey;
      updateRssBuilderUrl();

      var ok = await copyText(j.apiKey);

      if (ok) {
        showToast(dict.apiKeyGenerated || "New API key generated and copied.", "ok");
      } else {
        showToast((dict.apiKeyGenerated || "New API key generated.") + " " + (dict.apiKeyCopyFailed || "Copy failed."), "err");
      }
    } catch (e) {
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
    } finally {
      actionBusy = false;
      setBusy(btn, false);
      armRefresh();
    }
  };

  window.manualWarmAction = async function (btn) {
    try {
      actionBusy = true;
      pauseRefresh();
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /warm", "");

      var j = await callJson("/warm", { method: "POST" });

      showToast((dict.warmOk || "Warm completed") + ": " + (j.durationSeconds || 0) + "s " + (j.state || ""), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      actionBusy = false;
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
      armRefresh();
    } finally {
      setBusy(btn, false);
    }
  };

  window.clearCacheAction = async function (btn) {
    try {
      actionBusy = true;
      pauseRefresh();
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /cache/clear", "");

      var j = await callJson("/cache/clear", { method: "POST" });

      showToast((dict.cacheClearOk || "Cache cleared") + ": search=" + (j.clearedSearches || 0) + ", magnet=" + (j.clearedMagnets || 0), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      actionBusy = false;
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
      armRefresh();
    } finally {
      setBusy(btn, false);
    }
  };

  // Manual Warm and Clear Cache actions are attached inline with onclick
  // to keep them reliable even after page refresh / browser cache quirks.

  window.sessionResetAction = async function (btn) {
    try {
      actionBusy = true;
      pauseRefresh();
      setBusy(btn, true);
      showToast((dict.running || "Running...") + " /session/reset", "");

      var j = await callJson("/session/reset", { method: "POST" });

      showToast(j.sessionReset === false
        ? (dict.sessionResetStateless || "Stateless solver: there is no session to reset")
        : (dict.sessionResetOk || "Session reset completed"), "ok");

      setTimeout(function () {
        window.location.reload();
      }, 900);
    } catch (e) {
      actionBusy = false;
      showToast((dict.actionFailed || "Action failed") + ": " + e.message, "err");
      armRefresh();
    } finally {
      setBusy(btn, false);
    }
  };

  var refreshEnabled = document.getElementById("autoRefreshEnabled");
  var refreshSeconds = document.getElementById("autoRefreshSeconds");
  var refreshTimer = null;
  var formDirty = false;
  var actionBusy = false;

  function pauseRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function getRefreshSeconds() {
    var n = parseInt(refreshSeconds && refreshSeconds.value ? refreshSeconds.value : "10", 10);
    if (!isFinite(n) || n < 3) n = 3;
    if (n > 3600) n = 3600;
    return n;
  }

  function saveRefreshPrefs() {
    try {
      localStorage.setItem("extto:autoRefresh", refreshEnabled && refreshEnabled.checked ? "1" : "0");
      localStorage.setItem("extto:autoRefreshSeconds", String(getRefreshSeconds()));
    } catch (_) {}
  }

  function armRefresh() {
    pauseRefresh();

    saveRefreshPrefs();

    if (!refreshEnabled || !refreshEnabled.checked || formDirty || actionBusy) return;

    refreshTimer = setTimeout(function () {
      window.location.reload();
    }, getRefreshSeconds() * 1000);
  }

  var settingsForm = document.querySelector('form[action="/settings"]');
  if (settingsForm) {
    settingsForm.addEventListener("input", function (e) {
      if (e.target && e.target.name) {
        formDirty = true;
        pauseRefresh();
      }
    });
    settingsForm.addEventListener("change", function (e) {
      if (e.target && e.target.name) {
        formDirty = true;
        pauseRefresh();
      }
    });
  }

  try {
    var savedEnabled = localStorage.getItem("extto:autoRefresh");
    var savedSeconds = localStorage.getItem("extto:autoRefreshSeconds");

    if (refreshSeconds && savedSeconds) {
      refreshSeconds.value = savedSeconds;
    }

    if (refreshEnabled) {
      refreshEnabled.checked = savedEnabled === "1";
    }
  } catch (_) {}

  if (refreshEnabled) {
    refreshEnabled.addEventListener("change", armRefresh);
  }

  if (refreshSeconds) {
    refreshSeconds.addEventListener("change", armRefresh);
    refreshSeconds.addEventListener("input", function () {
      saveRefreshPrefs();
    });
  }

  armRefresh();
})();
