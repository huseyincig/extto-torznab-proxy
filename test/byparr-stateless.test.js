const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");
const {
  fsCall,
  getSessionState,
  fetchHtmlViaFlaresolverr,
  destroySessionUnlocked
} = require("../src/flaresolverr");
const { computeNextWarmDelayMs, rescheduleWarmTimer, doWarm } = require("../src/warm");
const { clearAllCaches } = require("../src/cache");

const MINUTE = 60 * 1000;
const PAGE = "http://upstream.invalid/a";
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

let instance = 0;

// mode.root: "byparr" | "fs" | "other"; mode.create: null (supported), "drop" or [status, body]
async function withSolver(options, run) {
  const prev = { ...srv.getConfig() };
  const mode = {
    root: "fs",
    create: null,
    get: null,
    solution: { status: 200, response: "<html>ok</html>" },
    holdCreate: null,
    holdGet: null,
    ...options
  };
  const calls = [];
  const names = () => calls.map(c => c.cmd || c.method);

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      calls.push({ method: "probe" });
      if (mode.root === "byparr") {
        res.writeHead(301, { location: "/docs" });
        return res.end();
      }
      if (mode.root === "other") return json(res, 404, {});
      return json(res, 200, { msg: "FlareSolverr is ready!" });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    calls.push(payload);

    if (payload.cmd === "sessions.destroy") return json(res, 200, { status: "ok" });
    if (payload.cmd === "sessions.create") {
      if (mode.holdCreate) await mode.holdCreate();
      if (mode.create === "drop") return req.socket.destroy();
      if (mode.create) return json(res, ...mode.create);
      return json(res, 200, { status: "ok" });
    }
    if (mode.holdGet) await mode.holdGet();
    if (mode.get) return json(res, ...mode.get);
    return json(res, 200, { status: "ok", solution: mode.solution });
  });

  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/v1/${++instance}`;
  clearAllCaches();
  srv.resetFailoverState();
  srv.setConfigForTest({ flaresolverrUrl: url, sessionName: "s1", tryDirectFirst: false, warmEnabled: false });

  try {
    await run({ mode, calls, names, url });
  } finally {
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
    srv.setConfigForTest({ ...prev, warmEnabled: false });
    clearAllCaches();
    srv.resetFailoverState();
  }
}

const sessionModeNow = () => getSessionState().sessionMode;

function gate() {
  let entered;
  let release;
  const reached = new Promise(r => { entered = r; });
  const released = new Promise(r => { release = r; });
  return { reached, release, hold: () => { entered(); return released; } };
}

test("fsCall: marks solver answers, not transport failures", async () => {
  await withSolver({}, async ({ mode }) => {
    for (const [reply, message] of [
      [[500, "Internal Server Error"], /^FlareSolverr HTTP 500: Internal/],
      [[501, ""], /^FlareSolverr HTTP 501/],
      [[200, "<html>"], /^FlareSolverr bad JSON response/],
      [[200, "null"], /^FlareSolverr bad JSON response/],
      [[200, { status: "error", message: "nope" }], /^FlareSolverr status error: nope/]
    ]) {
      mode.create = reply;
      await assert.rejects(fsCall({ cmd: "sessions.create" }), e => {
        assert.match(e.message, message);
        assert.deepEqual([e.solverError, e.solverStatus], [true, reply[0]]);
        return true;
      });
    }
    mode.create = "drop";
    await assert.rejects(fsCall({ cmd: "sessions.create" }), e => !e.solverError && /unreachable/.test(e.message));
  });
});

test("Byparr root probe: skips sessions.create and latches stateless after a usable page", async () => {
  await withSolver({ root: "byparr" }, async ({ calls, names }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.deepEqual(names(), ["probe", "request.get"]);
    assert.equal("session" in calls[1], false);
    assert.deepEqual(
      [sessionModeNow(), getSessionState().sessionReady, getSessionState().solverReady],
      ["stateless", false, true]
    );

    calls.length = 0;
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.deepEqual(names(), ["request.get"]);
  });
});

for (const [label, reply] of [
  ["500 JSON", [500, { detail: "boom" }]],
  ["500 plain text", [500, "Internal Server Error"]],
  ["502 JSON", [502, { detail: "Could not reach the target" }]],
  ["422", [422, { detail: [] }]],
  ["501 empty body", [501, ""]]
]) {
  test(`refused sessions.create (${label}) falls back to stateless requests`, async () => {
    await withSolver({ root: "other", create: reply }, async ({ calls, names }) => {
      await fetchHtmlViaFlaresolverr(PAGE);
      assert.deepEqual(names(), ["probe", "sessions.destroy", "sessions.create", "request.get"]);
      assert.equal("session" in calls[3], false);
      assert.equal(sessionModeNow(), "stateless");
    });
  });
}

test("failed or unusable trial requests keep the mode unknown and preserve the create error", async () => {
  await withSolver({ create: [500, "create refused"] }, async ({ mode, names, calls }) => {
    for (const solution of [
      { status: 200, response: "" },
      { status: 503, response: "<html>x</html>" },
      { status: 200, response: "<title>Just a moment...</title>" }
    ]) {
      mode.solution = solution;
      calls.length = 0;
      await assert.rejects(fetchHtmlViaFlaresolverr(PAGE), e => /create refused/.test(e.cause.message));
      assert.equal(sessionModeNow(), "unknown");
      // No reset-and-retry without a persistent session
      assert.equal(names().filter(n => n === "request.get").length, 1);
    }
  });
});

test("stateless request failures are not retried", async () => {
  await withSolver({ root: "byparr" }, async ({ mode, names, calls }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    mode.get = [502, "gone"];
    calls.length = 0;
    await assert.rejects(fetchHtmlViaFlaresolverr(PAGE), /FlareSolverr HTTP 502/);
    assert.deepEqual(names(), ["request.get"]);
    assert.deepEqual([sessionModeNow(), getSessionState().solverReady], ["stateless", false]);
  });
});

test("persistent mode: 500 on a later create is thrown, 501 downgrades", async () => {
  await withSolver({}, async ({ mode, calls, names }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.equal(sessionModeNow(), "persistent");
    assert.equal(calls.at(-1).session, "s1");
    await destroySessionUnlocked();

    mode.create = [500, "transient"];
    calls.length = 0;
    await assert.rejects(fetchHtmlViaFlaresolverr(PAGE), /FlareSolverr HTTP 500: transient/);
    assert.deepEqual(names(), ["sessions.destroy", "sessions.create", "probe"]);
    assert.equal(sessionModeNow(), "persistent");

    mode.create = [501, ""];
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.equal(sessionModeNow(), "stateless");
  });
});

test("transport errors on create are rethrown without changing the mode", async () => {
  await withSolver({ create: "drop" }, async ({ names }) => {
    await assert.rejects(fetchHtmlViaFlaresolverr(PAGE), /FlareSolverr unreachable/);
    assert.equal(sessionModeNow(), "unknown");
    assert.ok(!names().includes("request.get"));
  });
});

test("a flaresolverrUrl change during a trial request does not latch the old result", async () => {
  await withSolver({ root: "byparr" }, async ({ mode, url }) => {
    const g = gate();
    mode.holdGet = g.hold;
    const pending = fetchHtmlViaFlaresolverr(PAGE);
    await g.reached;
    srv.setConfigForTest({ flaresolverrUrl: `${url}-next` });
    g.release();
    await pending;
    assert.equal(sessionModeNow(), "unknown");
  });
});

test("a flaresolverrUrl change during sessions.create re-probes the new solver", async () => {
  await withSolver({}, async ({ mode, url, names }) => {
    const g = gate();
    mode.holdCreate = g.hold;
    const pending = fetchHtmlViaFlaresolverr(PAGE);
    await g.reached;
    srv.setConfigForTest({ flaresolverrUrl: `${url}-next` });
    mode.root = "byparr";
    g.release();
    await pending;
    assert.deepEqual(names(), ["probe", "sessions.destroy", "sessions.create", "probe", "request.get"]);
    assert.deepEqual([sessionModeNow(), getSessionState().sessionReady], ["stateless", false]);
  });
});

test("stateless mode survives sessionName/baseUrl changes, not a flaresolverrUrl change", async () => {
  await withSolver({ root: "byparr" }, async ({ url }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    srv.setConfigForTest({ sessionName: "s2" });
    srv.setConfigForTest({ baseUrl: "http://other.invalid" });
    assert.equal(sessionModeNow(), "stateless");
    srv.setConfigForTest({ flaresolverrUrl: `${url}-next` });
    assert.equal(sessionModeNow(), "unknown");
  });
});

test("stateless mode is re-probed after 60 minutes", async t => {
  await withSolver({ root: "other", create: [500, "refused"] }, async ({ mode, names, calls }) => {
    let clock = 1000;
    t.mock.method(performance, "now", () => clock);
    await fetchHtmlViaFlaresolverr(PAGE);

    clock += 60 * MINUTE - 1;
    calls.length = 0;
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.deepEqual(names(), ["request.get"]);

    clock += 1;
    mode.create = null;
    calls.length = 0;
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.deepEqual(names(), ["probe", "sessions.destroy", "sessions.create", "request.get"]);
    assert.equal(sessionModeNow(), "persistent");
  });
});

async function withProxy(run) {
  await new Promise(r => srv.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const get = async path => {
    const r = await fetch(base + path);
    const text = await r.text();
    return { status: r.status, text, json: () => JSON.parse(text) };
  };
  try {
    await run(get);
  } finally {
    await new Promise(r => { srv.server.close(r); srv.server.closeAllConnections(); });
  }
}

test("/session/reset, /health and Web UI in stateless mode", async () => {
  await withSolver({ root: "byparr" }, async ({ names, calls }) => {
    await withProxy(async get => {
      const reset = await get("/session/reset");
      assert.equal(reset.status, 200);
      assert.deepEqual(reset.json(), { ok: true, sessionReset: false, sessionMode: "stateless" });
      assert.deepEqual(names(), ["probe"]);

      await fetchHtmlViaFlaresolverr(PAGE);
      srv.setConfigForTest({ warmEnabled: true });
      const health = (await get("/health")).json();
      assert.deepEqual(
        [health.sessionReady, health.sessionMode, health.solverReady, health.warmScheduled],
        [false, "stateless", true, false]
      );

      const html = (await get("/")).text;
      assert.match(html, /id="sessionDot" class="dot "><\/span><span id="sessionStatus">Session: Stateless/);
      assert.match(html, /"sessionMode":"stateless"/);
      assert.match(html, /id="warmDot" class="dot off"><\/span><span id="warmStatus">Warm: Off</);
      assert.match(html, /"warmScheduled":false/);
      srv.setConfigForTest({ warmEnabled: false });
    });
    assert.ok(calls.every(c => !c.cmd || c.cmd === "request.get"));
  });
});

test("/session/reset: a broken solver is an error, never a fake stateless success", async () => {
  await withSolver({}, async ({ mode }) => {
    await withProxy(async get => {
      assert.deepEqual((await get("/session/reset")).json(), { ok: true, sessionReset: true, sessionMode: "persistent" });

      for (const root of ["fs", "other"]) {
        for (const reply of [[500, "broken"], [502, "broken"], [422, "broken"], [503, "busy"], [429, "busy"], "drop"]) {
          mode.root = root;
          mode.create = null;
          await get("/session/reset");
          mode.create = reply;
          // Once after a working session, once again from the unknown mode
          for (let i = 0; i < 2; i++) {
            assert.equal((await get("/session/reset")).status, 500, `${root} ${reply}`);
            assert.equal((await get("/health")).json().sessionMode, "unknown");
          }
        }
      }

      mode.create = [501, ""];
      const r = await get("/session/reset");
      assert.deepEqual(r.json(), { ok: true, sessionReset: false, sessionMode: "stateless" });
    });
  });
});

test("/session/reset: a follow-up probe that finds Byparr reports stateless", async () => {
  await withSolver({ create: [500, "boom"] }, async ({ mode, names }) => {
    mode.holdCreate = async () => { mode.root = "byparr"; };
    await withProxy(async get => {
      assert.equal((await get("/session/reset")).json().sessionMode, "stateless");
      assert.deepEqual(names(), ["probe", "sessions.destroy", "sessions.create", "probe"]);
    });
  });
});

test("/session/reset: a config change mid-reset is retried, a repeated one is an error", async () => {
  await withSolver({}, async ({ mode, names }) => {
    let renames = 0;
    let limit = 1;
    mode.holdCreate = async () => {
      if (renames < limit) srv.setConfigForTest({ sessionName: `renamed${++renames}` });
    };
    await withProxy(async get => {
      assert.equal((await get("/session/reset")).json().sessionReset, true);
      assert.equal(names().filter(n => n === "sessions.create").length, 2);
      assert.equal(getSessionState().sessionReady, true);

      limit = 3;
      const r = await get("/session/reset");
      assert.equal(r.status, 500);
      assert.match(r.text, /Configuration changed during session reset/);
      assert.equal(getSessionState().sessionReady, false);
    });
  });
});

test("persistent solver swapped for Byparr at the same URL switches to stateless", async () => {
  await withSolver({}, async ({ mode, names, calls }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    await destroySessionUnlocked();
    mode.root = "byparr";
    mode.create = [502, "Could not reach the target"];
    calls.length = 0;
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.deepEqual(names(), ["sessions.destroy", "sessions.create", "probe", "request.get"]);
    assert.equal(sessionModeNow(), "stateless");
  });
});

test("a FlareSolverr startup hiccup is bridged without latching stateless", async () => {
  await withSolver({ create: [500, "starting"] }, async ({ mode, calls }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.equal("session" in calls.at(-1), false);
    assert.equal(sessionModeNow(), "unknown");

    mode.create = null;
    await fetchHtmlViaFlaresolverr(PAGE);
    assert.equal(calls.at(-1).session, "s1");
    assert.equal(sessionModeNow(), "persistent");
  });
});

test("429 and 503 on sessions.create are never trialled or latched", async () => {
  for (const root of ["fs", "other"]) {
    for (const status of [429, 503]) {
      await withSolver({ root, create: [status, "busy"] }, async ({ names }) => {
        await assert.rejects(fetchHtmlViaFlaresolverr(PAGE), new RegExp(`FlareSolverr HTTP ${status}`));
        assert.ok(!names().includes("request.get"));
        assert.equal(sessionModeNow(), "unknown");
      });
    }
  }
});

test("persistent retry is re-planned when the solver URL changes mid-request", async () => {
  await withSolver({}, async ({ mode, url, calls, names }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    const g = gate();
    mode.holdGet = g.hold;
    mode.get = [500, "old solver"];
    const pending = fetchHtmlViaFlaresolverr(PAGE);
    await g.reached;
    srv.setConfigForTest({ flaresolverrUrl: `${url}-next` });
    mode.root = "byparr";
    mode.holdGet = async () => { mode.get = null; };
    calls.length = 0;
    g.release();
    await pending;
    assert.deepEqual(names(), ["probe", "request.get"]);
    assert.equal("session" in calls[1], false);
  });
});

test("warm: no interval runs while stateless, manual warm still works", async t => {
  const state = { sessionMode: "stateless", statelessUntil: 1, sessionReady: false, fsBusy: false, lastFetched: null };
  assert.equal(computeNextWarmDelayMs(state, 10 * MINUTE, 0), 10 * MINUTE);
  assert.equal(computeNextWarmDelayMs({ ...state, sessionMode: "unknown" }, 10 * MINUTE, 0), 0);

  await withSolver({ root: "byparr" }, async ({ calls }) => {
    await fetchHtmlViaFlaresolverr(PAGE);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    srv.setConfigForTest({ baseUrl: "http://warm.invalid", fallbackBaseUrls: [], warmEnabled: true, warmIntervalMinutes: 10 });
    rescheduleWarmTimer();
    calls.length = 0;
    for (let i = 0; i < 3; i++) t.mock.timers.tick(10 * MINUTE);
    srv.setConfigForTest({ warmEnabled: false });
    rescheduleWarmTimer();
    t.mock.timers.reset();
    assert.equal(calls.length, 0);

    assert.equal((await doWarm()).ok, true);
    assert.equal(calls.length, 1);
  });
});

test("magnet resolution uses the stateless solver's cookies and user agent", async () => {
  let ajax = null;
  const upstream = http.createServer((req, res) => {
    ajax = req.headers;
    json(res, 200, { success: true, magnet: "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10" });
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));
  const solution = {
    status: 200,
    response: `<meta name="csrf-token" content="c"><script>window.pageToken='p';</script>`,
    cookies: [{ name: "cf_clearance", value: "byparr_ok", domain: "127.0.0.1", path: "/" }],
    userAgent: "ByparrUA/1.0"
  };

  try {
    await withSolver({ root: "byparr", solution }, async () => {
      srv.setConfigForTest({ baseUrl: `http://127.0.0.1:${upstream.address().port}`, fallbackBaseUrls: [] });
      await withProxy(async get => {
        const base = `http://127.0.0.1:${srv.server.address().port}`;
        const r = await fetch(`${base}/download?id=5&path=%2Fitem-5%2F`, { redirect: "manual" });
        assert.equal(r.status, 302);
        assert.equal((await get("/health")).json().sessionMode, "stateless");
      });
      assert.equal(ajax.cookie, "cf_clearance=byparr_ok");
      assert.equal(ajax["user-agent"], "ByparrUA/1.0");
    });
  } finally {
    await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); });
  }
});
