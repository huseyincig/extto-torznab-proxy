const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");
const { hasBrowsePage } = require("../src/parser");
const { searchTorznabItems } = require("../src/torznab");
const { clearAllCaches } = require("../src/cache");

const TOTAL_ROWS = 450;

function browseHtml(page, size, params) {
  const start = (page - 1) * size;
  const mixed = params.get("q") === "mixed";
  // Category pages contain only movies (even ids)
  const step = params.get("cat") === "1" ? 2 : 1;
  let ids = Array.from({ length: Math.min(size, TOTAL_ROWS - start) }, (_, i) => 1000 + (start + i) * step);
  // Season pack lookup: 40 items of the first page and 10 new ones
  if (params.get("imdb_id") && !params.get("q")) ids = ids.map(id => (id < 1040 ? id : id + 8000));

  const rows = ids.map(id => {
    const cat = mixed && id % 2 ? "tv" : "movies";
    return `<tr><td><a class="torrent-title-link" href="/item-${id}/">Item ${id}</a><a href="/${cat}/">${cat}</a></td>
      <td>1 GB</td><td>1</td><td>1 day</td><td>5</td><td>1</td></tr>`;
  }).join("");
  const next = start + size < TOTAL_ROWS ? `<a href="/browse/?page=${page + 1}&amp;q=x">${page + 1}</a>` : "";
  return `<table class="search-table"><tbody>${rows}</tbody></table><ul class="pages">${next}</ul>`;
}

async function withUpstream(run) {
  const prev = { ...srv.getConfig() };
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => (String(url).includes("imdb.com") ? Promise.reject(new Error("offline")) : realFetch(url, opts));
  const failPages = new Set();
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const size = Number(u.searchParams.get("page_size") || 50);
    const page = Math.min(Math.ceil(TOTAL_ROWS / size), Number(u.searchParams.get("page") || 1));
    requests.push(`${page}x${size}${u.searchParams.has("cat") ? `:cat${u.searchParams.get("cat")}` : ""}`);
    if (failPages.has(page)) {
      res.writeHead(502);
      return res.end("Bad Gateway");
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(browseHtml(page, size, u.searchParams));
  });
  // FlareSolverr mock always fails, so only direct fetches succeed
  const fs = http.createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "error", message: "mock" }));
  });
  await Promise.all([upstream, fs].map(s => new Promise(r => s.listen(0, "127.0.0.1", r))));

  clearAllCaches();
  srv.resetFailoverState();
  srv.setConfigForTest({
    baseUrl: `http://127.0.0.1:${upstream.address().port}`,
    fallbackBaseUrls: [],
    flaresolverrUrl: `http://127.0.0.1:${fs.address().port}/v1`,
    tryDirectFirst: true
  });

  const search = async query => {
    requests.length = 0;
    clearAllCaches();
    const items = await searchTorznabItems({ headers: { host: "localhost" } }, new URLSearchParams(query));
    return { ids: items.map(i => Number(i.id)), pages: [...requests] };
  };

  try {
    await run({ search, failPages });
  } finally {
    globalThis.fetch = realFetch;
    await Promise.all([upstream, fs].map(s => new Promise(r => { s.close(r); s.closeAllConnections(); })));
    srv.setConfigForTest(prev);
    srv.resetFailoverState();
    clearAllCaches();
  }
}

// Upstream where rowsFor(params, page) decides every page and a next link is always present
async function withRows(rowsFor, run, suggestion = null) {
  const prev = { ...srv.getConfig() };
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    if (!String(url).includes("imdb.com")) return realFetch(url, opts);
    return suggestion ? Promise.resolve(Response.json({ d: [suggestion] })) : Promise.reject(new Error("offline"));
  };
  const upstream = http.createServer(async (req, res) => {
    const params = new URL(req.url, "http://x").searchParams;
    const page = Number(params.get("page") || 1);
    requests.push(`${page}${params.has("cat") ? `:cat${params.get("cat")}` : ""}`);
    const rows = (await rowsFor(params, page)).map(({ id, cat = "movies" }) =>
      `<tr><td><a class="torrent-title-link" href="/item-${id}/">Item ${id}</a><a href="/${cat}/">${cat}</a></td>
        <td>1 GB</td><td>1</td><td>1 day</td><td>5</td><td>1</td></tr>`).join("");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<table class="search-table"><tbody>${rows}</tbody></table><a href="/browse/?page=${page + 1}">next</a>`);
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));

  srv.resetFailoverState();
  srv.setConfigForTest({
    baseUrl: `http://127.0.0.1:${upstream.address().port}`,
    fallbackBaseUrls: [],
    tryDirectFirst: true
  });

  const search = async (query, req = {}) => {
    requests.length = 0;
    clearAllCaches();
    const items = await searchTorznabItems({ headers: { host: "localhost" }, ...req }, new URLSearchParams(query));
    return { items, ids: items.map(i => Number(i.id)), pages: [...requests] };
  };

  try {
    await run(search, requests);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); });
    srv.setConfigForTest(prev);
    srv.resetFailoverState();
    clearAllCaches();
  }
}

const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);
const rows = (ids, cat) => ids.map(id => ({ id, cat }));
const endless = (_, page) => rows(range(page * 1000, 100));

test("search pagination: caps follow-up pages and skips offsets beyond the window", async () => {
  await withRows(endless, async search => {
    let r = await search("t=search&q=x&offset=1099");
    assert.deepEqual([r.pages, r.ids.length], [range(1, 11).map(String), 1]);

    for (const offset of [1100, 999999999]) {
      r = await search(`t=search&q=x&offset=${offset}`);
      assert.deepEqual([r.pages, r.ids], [["1"], []]);
    }
  });
});

test("search pagination: stops when the follow-up time budget is spent", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const slow = (params, page) => {
    clock += 25000;
    return endless(params, page);
  };
  await withRows(slow, async search => {
    // Follow-up fetches start at 0s, 25s and 50s of the 60s budget
    assert.deepEqual((await search("t=search&q=x&offset=900")).pages, ["1", "2", "3", "4"]);
  });
});

test("search pagination: stops on a follow-up page without new items", async () => {
  await withRows(() => rows(range(1000, 100)), async search => {
    const r = await search("t=search&q=x&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1", "2"], []]);
  });
});

test("search pagination: a repeated first single-category page does not stop the search", async () => {
  await withRows(endless, async search => {
    const r = await search("t=search&q=x&cat=2000&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1", "1:cat1", "2:cat1"], range(2000, 100)]);
  });
});

test("search pagination: stops early when follow-up pages do not match the category", async () => {
  await withRows((_, page) => rows(range(page * 1000, 100), "tv"), async search => {
    let r = await search("t=search&q=x&cat=3000");
    assert.deepEqual([r.pages, r.ids], [["1", "2", "3"], []]);

    r = await search("t=search&q=x&ext_cat=2&cat=2000");
    assert.deepEqual([r.pages, r.ids], [["1:cat2", "2:cat2", "3:cat2"], []]);
  });
});

test("search pagination: stops follow-up fetches for a disconnected client", async () => {
  await withRows(endless, async search => {
    for (const req of [{ destroyed: true }, { aborted: true }]) {
      assert.deepEqual((await search("t=search&q=x&offset=300", req)).pages, ["1"]);
    }
  });
});

test("/api: a client disconnect during page 1 stops follow-up fetches", async () => {
  let pageOneStarted;
  let releasePageOne;
  const rowsFor = async (params, page) => {
    if (page === 1) {
      pageOneStarted();
      await new Promise(r => { releasePageOne = r; });
    }
    return endless(params, page);
  };

  await withRows(rowsFor, async (_, requests) => {
    srv.setConfigForTest({ apiKey: "disconnect-key" });
    await new Promise(r => srv.server.listen(0, "127.0.0.1", r));
    try {
      const started = new Promise(r => { pageOneStarted = r; });
      let disconnected;
      let handled;
      const closed = new Promise(r => { disconnected = r; });
      const finished = new Promise(r => { handled = r; });
      srv.server.once("request", (req, res) => {
        res.once("close", disconnected);
        const end = res.end.bind(res);
        res.end = (...args) => {
          handled();
          return end(...args);
        };
      });

      const client = http.get(`http://127.0.0.1:${srv.server.address().port}/api?t=search&q=x&offset=300&apikey=disconnect-key`);
      client.on("error", () => {});
      await started;
      client.destroy();
      await closed;
      releasePageOne();
      await finished;
      assert.deepEqual(requests, ["1"]);
    } finally {
      await new Promise(r => { srv.server.close(r); srv.server.closeAllConnections(); });
    }
  });
});

test("search pagination: hybrid IMDb first page reserves 50/25/25 slots", async () => {
  let titleRows = 50;
  const rowsFor = params => {
    if (!params.get("imdb_id")) return rows(range(3000, titleRows));
    return params.get("q") ? rows(range(1000, 100)) : rows(range(2000, 50));
  };

  await withRows(rowsFor, async search => {
    const query = "t=tvsearch&imdbid=tt1234567&season=2";
    let r = await search(query);
    assert.deepEqual(r.ids, [...range(1000, 50), ...range(2000, 25), ...range(3000, 25)]);
    assert.ok(r.items.every(i => (Number(i.id) < 3000 ? i.imdbId === "tt1234567" : !i.imdbId)));

    titleRows = 0;
    r = await search(query);
    assert.deepEqual(r.ids, [...range(1000, 50), ...range(2000, 25), ...range(1050, 25)]);
  }, { id: "tt1234567", l: "Some Show", y: 2020 });
});

test("hasBrowsePage: matches only a pager link to the exact page", () => {
  assert.equal(hasBrowsePage('<a href="/browse/?page=2&amp;q=x">2</a>', 2), true);
  assert.equal(hasBrowsePage('<a href="/browse/?q=x&amp;page=2">2</a>', 2), true);
  assert.equal(hasBrowsePage('<a href="/browse/?page=20&amp;q=x">20</a>', 2), false);
  assert.equal(hasBrowsePage('<a href="/browse/?page=1&amp;q=x">1</a>', 2), false);
  assert.equal(hasBrowsePage("", 2), false);
});

test("search pagination: loads further upstream pages only while offset+limit is not covered", async () => {
  await withUpstream(async ({ search, failPages }) => {
    const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

    let r = await search("t=search&q=x");
    assert.deepEqual([r.pages, r.ids], [["1x100"], range(1000, 100)]);

    r = await search("t=search&q=x&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1x100", "2x100"], range(1100, 100)]);

    // Stops at the last upstream page
    r = await search("t=search&q=x&offset=400");
    assert.deepEqual([r.pages, r.ids], [["1x100", "2x100", "3x100", "4x100", "5x100"], range(1400, 50)]);
    r = await search("t=search&q=x&offset=900");
    assert.deepEqual([r.pages.length, r.ids], [5, []]);

    // A single category is filled up from its own pages, several ones are not
    const movies = Array.from({ length: 200 }, (_, i) => 1000 + i * 2);
    r = await search("t=search&q=mixed&cat=2000");
    assert.deepEqual([r.pages, r.ids], [["1x100", "1x100:cat1"], movies.slice(0, 100)]);
    r = await search("t=search&q=mixed&cat=2000&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1x100", "1x100:cat1", "2x100:cat1"], movies.slice(100)]);
    r = await search("t=search&q=mixed&cat=2000,5000&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1x100", "2x100"], range(1100, 100)]);

    // Secondary IMDb results stay in the first 100 and duplicates do not count
    const imdb = "t=tvsearch&imdbid=tt1234567&season=2";
    const merged = [...range(1000, 50), ...range(9040, 10), ...range(1050, 150)];
    r = await search(imdb);
    assert.deepEqual([r.pages, r.ids], [["1x100", "1x50"], merged.slice(0, 100)]);
    r = await search(`${imdb}&offset=100`);
    assert.deepEqual([r.pages, r.ids], [["1x100", "1x50", "2x100"], merged.slice(100, 200)]);

    // Explicit page and RSS Sync
    assert.deepEqual((await search("t=search&q=x&page=2")).pages, ["2x50"]);
    assert.deepEqual((await search("t=search&cat=2000&offset=100")).pages, ["1x100:cat1"]);


    // Native EXT category
    r = await search("t=search&q=x&cat=1&offset=100");
    assert.deepEqual([r.pages, r.ids], [["1x100:cat1", "2x100:cat1"], movies.slice(100)]);

    // Failing follow-up page keeps earlier results
    failPages.add(2);
    assert.equal((await search("t=search&q=x&offset=50")).ids.length, 50);
    failPages.add(1);
    await assert.rejects(search("t=search&q=x"));
  });
});
