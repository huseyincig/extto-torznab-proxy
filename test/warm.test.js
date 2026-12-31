const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");
const { computeNextWarmDelayMs, rescheduleWarmTimer, startBackgroundTimers, getWarmSnapshot, getWarmBadgeText } = require("../src/warm");
const { getSessionState, fetchHtmlViaFlaresolverr, resetSession, withFsLock } = require("../src/flaresolverr");
const { clearAllCaches } = require("../src/cache");

const MINUTE = 60 * 1000;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
};

async function withFlareSolverr(run) {
  const prev = { ...srv.getConfig() };
  const mode = { fail: false, onGet: null };
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ msg: "FlareSolverr is ready!" }));
    let body = "";
    for await (const chunk of req) body += chunk;
    const { cmd } = JSON.parse(body);
    if (cmd === "request.get") {
      if (mode.onGet) mode.onGet();
      if (mode.fail) {
        res.writeHead(500);
        return res.end(JSON.stringify({ status: "error", message: "mock" }));
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", solution: { status: 200, response: "<html>ok</html>" } }));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  srv.setConfigForTest({ flaresolverrUrl: `http://127.0.0.1:${server.address().port}/v1`, sessionName: "warm_test" });

  try {
    await run(mode);
  } finally {
    await new Promise(r => { server.close(r); server.closeAllConnections(); });
    // Leave no mocked timer handle behind for the next test to clear
    srv.setConfigForTest({ ...prev, warmEnabled: false });
  }
}

test("computeNextWarmDelayMs: defers for recent success or busy queue only", () => {
  const interval = 10 * MINUTE;
  const state = { sessionReady: true, fsBusy: false, lastFetched: 1000 };

  assert.equal(computeNextWarmDelayMs(state, interval, 1000 + 4 * MINUTE), 6 * MINUTE);
  assert.equal(computeNextWarmDelayMs(state, interval, 1000 + interval - 50), 0);
  assert.equal(computeNextWarmDelayMs(state, interval, 1000 + interval + 1), 0);
  assert.equal(computeNextWarmDelayMs({ ...state, fsBusy: true }, interval, 1000 + interval), 30000);
  assert.equal(computeNextWarmDelayMs({ ...state, fsBusy: true }, 10000, 1000), 10000);
  assert.equal(computeNextWarmDelayMs({ ...state, sessionReady: false }, interval, 1000), 0);
  assert.equal(computeNextWarmDelayMs({ ...state, lastFetched: null }, interval, 1000), 0);
  // A clock that is behind the stored time never delays more than one interval
  assert.equal(computeNextWarmDelayMs({ ...state, lastFetched: 2 ** 40 }, interval, 0), interval);
});

test("computeNextWarmDelayMs: skips a stateless solver only until its latch expires", () => {
  const interval = 10 * MINUTE;
  const state = { sessionMode: "stateless", statelessUntil: 5000, sessionReady: false, fsBusy: false, lastFetched: null };

  assert.equal(computeNextWarmDelayMs(state, interval, 4999), interval);
  assert.equal(computeNextWarmDelayMs(state, interval, 5000), 0);
});

test("warm badge and /health: warm is scheduled again once the stateless latch expires", async t => {
  const prev = { ...srv.getConfig() };
  let clock = 1000;
  t.mock.method(performance, "now", () => clock);
  const solver = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(301, { location: "/docs" });
      return res.end();
    }
    res.end(JSON.stringify({ status: "ok", solution: { status: 200, response: "<html>ok</html>" } }));
  });
  await new Promise(r => solver.listen(0, "127.0.0.1", r));
  await new Promise(r => srv.server.listen(0, "127.0.0.1", r));
  const get = async path => (await fetch(`http://127.0.0.1:${srv.server.address().port}${path}`)).text();

  try {
    srv.setConfigForTest({ flaresolverrUrl: `http://127.0.0.1:${solver.address().port}/v1`, warmEnabled: true });
    await fetchHtmlViaFlaresolverr("http://upstream.invalid/a");
    assert.equal(getWarmBadgeText(), "Off");
    assert.equal(JSON.parse(await get("/health")).warmScheduled, false);

    clock += 60 * MINUTE;
    assert.equal(getWarmBadgeText(), "On");
    assert.equal(JSON.parse(await get("/health")).warmScheduled, true);
    assert.match(await get("/"), /"warmScheduled":true/);
  } finally {
    await new Promise(r => { srv.server.close(r); srv.server.closeAllConnections(); });
    await new Promise(r => { solver.close(r); solver.closeAllConnections(); });
    srv.setConfigForTest({ ...prev, warmEnabled: false });
  }
});

test("fetchHtmlViaFlaresolverr: lastFetched lifecycle", async t => {
  await withFlareSolverr(async mode => {
    let clock = 5000;
    t.mock.method(performance, "now", () => clock);
    assert.equal(getSessionState().lastFetched, null);

    await fetchHtmlViaFlaresolverr("http://upstream.invalid/a");
    assert.equal(getSessionState().lastFetched, 5000);

    let inFlight;
    mode.onGet = () => { inFlight = getSessionState().lastFetched; };
    clock = 6000;
    await fetchHtmlViaFlaresolverr("http://upstream.invalid/b");
    assert.equal(inFlight, 5000);
    assert.equal(getSessionState().lastFetched, 6000);
    mode.onGet = null;

    mode.fail = true;
    await assert.rejects(fetchHtmlViaFlaresolverr("http://upstream.invalid/c"));
    assert.equal(getSessionState().lastFetched, null);

    mode.fail = false;
    await fetchHtmlViaFlaresolverr("http://upstream.invalid/d");
    await resetSession();
    assert.equal(getSessionState().lastFetched, null);

    await fetchHtmlViaFlaresolverr("http://upstream.invalid/e");
    srv.setConfigForTest({ sessionName: "warm_test_renamed" });
    assert.equal(getSessionState().sessionReady, false);
    assert.equal(getSessionState().lastFetched, null);
  });
});

test("rescheduleWarmTimer: postpones, follows config changes and stops when disabled", async t => {
  await withFlareSolverr(async () => {
    let clock = 0;
    let warmRuns = 0;
    let hold = null;
    t.mock.method(performance, "now", () => clock);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, opts) => {
      if (!String(url).startsWith("http://warm.invalid")) return realFetch(url, opts);
      warmRuns++;
      if (hold) await hold;
      return new Response("<html>ok</html>");
    });

    const advance = async ms => {
      clock += ms;
      t.mock.timers.tick(ms);
      await flush();
    };

    clearAllCaches();
    srv.setConfigForTest({
      baseUrl: "http://warm.invalid",
      fallbackBaseUrls: [],
      tryDirectFirst: true,
      warmEnabled: true,
      warmIntervalMinutes: 10
    });
    startBackgroundTimers();
    await advance(5000);
    assert.equal(warmRuns, 1);

    // A successful request 4 minutes in moves the run to 10 minutes after it
    await advance(4 * MINUTE - 5000);
    await fetchHtmlViaFlaresolverr("http://upstream.invalid/a");
    await advance(6 * MINUTE);
    assert.equal(warmRuns, 1);
    await advance(4 * MINUTE);
    assert.equal(warmRuns, 2);

    srv.setConfigForTest({ warmIntervalMinutes: 20 });
    await advance(19 * MINUTE);
    assert.equal(warmRuns, 2);
    await advance(MINUTE);
    assert.equal(warmRuns, 3);

    srv.setConfigForTest({ warmEnabled: false });
    await advance(60 * MINUTE);
    assert.equal(warmRuns, 3);

    // Disabling while a run is in flight must not leave a timer behind
    let release;
    srv.setConfigForTest({ warmEnabled: true, warmIntervalMinutes: 10 });
    hold = new Promise(r => { release = r; });
    await advance(10 * MINUTE);
    assert.equal(warmRuns, 4);
    srv.setConfigForTest({ warmEnabled: false });
    release();
    await flush();
    hold = null;
    await advance(60 * MINUTE);
    assert.equal(warmRuns, 4);

    // Rescheduling while a run is in flight leaves exactly one timer chain
    srv.setConfigForTest({ warmEnabled: true });
    hold = new Promise(r => { release = r; });
    await advance(10 * MINUTE);
    assert.equal(warmRuns, 5);
    rescheduleWarmTimer();
    release();
    await flush();
    hold = null;
    assert.equal(getWarmSnapshot().currentWarm, null);
    await advance(10 * MINUTE);
    assert.equal(warmRuns, 6);
    await advance(10 * MINUTE);
    assert.equal(warmRuns, 7);

    srv.setConfigForTest({ warmEnabled: false });
  });
});

function mockWarmRuns(t) {
  let clock = 0;
  const state = { runs: 0 };
  t.mock.method(performance, "now", () => clock);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (!String(url).startsWith("http://warm.invalid")) return realFetch(url, opts);
    state.runs++;
    return new Response("<html>ok</html>");
  });
  state.advance = async ms => {
    clock += ms;
    t.mock.timers.tick(ms);
    await flush();
  };
  clearAllCaches();
  return state;
}

const warmConfig = warmIntervalMinutes => ({
  baseUrl: "http://warm.invalid",
  fallbackBaseUrls: [],
  tryDirectFirst: true,
  warmEnabled: true,
  warmIntervalMinutes
});

test("rescheduleWarmTimer: clamps a hand-edited warmIntervalMinutes", async t => {
  await withFlareSolverr(async () => {
    const warm = mockWarmRuns(t);

    // [configured value, effective minutes]
    for (const [value, minutes] of [[1e9, 1440], ["abc", 10], ["10m", 10]]) {
      srv.setConfigForTest(warmConfig(value));
      rescheduleWarmTimer();
      warm.runs = 0;
      await warm.advance(1);
      await warm.advance((minutes - 1) * MINUTE);
      assert.equal(warm.runs, 0, `early run for ${value}`);
      await warm.advance(MINUTE);
      assert.equal(warm.runs, 1, `missing run for ${value}`);
      srv.setConfigForTest({ warmEnabled: false });
      rescheduleWarmTimer();
    }
  });
});

test("rescheduleWarmTimer: defers while the FlareSolverr lock is held", async t => {
  await withFlareSolverr(async () => {
    const warm = mockWarmRuns(t);
    srv.setConfigForTest(warmConfig(10));
    rescheduleWarmTimer();

    let release;
    const held = withFsLock(() => new Promise(r => { release = r; }));
    await flush();
    assert.equal(getSessionState().fsBusy, true);

    await warm.advance(10 * MINUTE);
    await warm.advance(30000);
    assert.equal(warm.runs, 0);

    release();
    await held;
    assert.equal(getSessionState().fsBusy, false);
    await warm.advance(29999);
    assert.equal(warm.runs, 0);
    await warm.advance(1);
    assert.equal(warm.runs, 1);
    await warm.advance(MINUTE);
    assert.equal(warm.runs, 1);

    srv.setConfigForTest({ warmEnabled: false });
    rescheduleWarmTimer();
  });
});
