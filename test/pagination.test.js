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
