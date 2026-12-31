const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");
const { attr, extractRowImdbId, hasBrowsePage, formatReadableTitle, normalizeTitle } = require("../src/parser");
const { searchTorznabItems } = require("../src/torznab");
const { clearAllCaches } = require("../src/cache");

const parseTitle = inner => {
  const html = `<table class="search-table"><tr><td><a class="torrent-title-link" href="/item-101/">${inner}</a></td></tr></table>`;
  return srv.parseResults(html, { headers: { host: "x" } }).map(i => i.title);
};

test("extractRowImdbId: reads only real anchor hrefs, never escaped title text", () => {
  const genuine = '<a href="/browse/?sort=age&amp;imdb_id=tt7654321">IMDb</a>';
  const spoofs = [
    "Movie href=&quot;/?imdb_id=tt1234567&quot;",
    "Movie &lt;a href=&quot;/?imdb_id=tt1234567&quot;&gt;",
    'Movie href="/?imdb_id=tt1234567"'
  ];
  for (const spoof of spoofs) {
    assert.equal(extractRowImdbId(`<td><a href="/item-1/">${spoof}</a>${genuine}</td>`), "tt7654321");
    assert.equal(extractRowImdbId(`<td><a href="/item-1/">${spoof}</a></td>`), "");
  }
  assert.equal(extractRowImdbId('<a data-href="/?imdb_id=tt1234567" href="/x/">x</a>'), "");
  assert.equal(extractRowImdbId('<a href="/?imdb_id=tt7654321#top">x</a>'), "tt7654321");
  assert.equal(extractRowImdbId('<a href="/?imdb_id=tt7654321&#38;a=1">x</a>'), "tt7654321");
  assert.equal(extractRowImdbId('<a href="/?imdb_id=tt7654321abc">x</a>'), "");
});

test("hasBrowsePage: encoded quotes and angle brackets do not break or fake the pager link", () => {
  for (const q of ["&quot;x&quot;", "&#039;x&#039;", "a&gt;b"]) {
    assert.equal(hasBrowsePage(`<a title="${q}" href="/browse/?q=${q}&amp;page=2">2</a>`, 2), true, q);
  }
  assert.equal(hasBrowsePage("Title &lt;a href=&quot;/browse/?page=2&quot;&gt;", 2), false);
  assert.equal(hasBrowsePage('<a href="/x/">href=&quot;/browse/?page=2&quot;</a>', 2), false);
});

test("attr and anchor matching are quote-aware", () => {
  const spoof = `<a title="Movie href='/?imdb_id=tt1234567&page=2'" href="/item-1/">x</a>`;
  assert.equal(attr(spoof, "href"), "/item-1/");
  assert.equal(extractRowImdbId(spoof), "");
  assert.equal(hasBrowsePage(spoof, 2), false);

  const bracket = `<a title='a > b "c"' href="/browse/?page=2&amp;imdb_id=tt7654321">2</a>`;
  assert.equal(extractRowImdbId(bracket), "tt7654321");
  assert.equal(hasBrowsePage(bracket, 2), true);
  assert.equal(attr(bracket, "TITLE"), 'a > b "c"');

  assert.equal(attr('<a href="/x/">href="/y/"</a>', "title"), "");
  assert.equal(attr('<a>href="/y/"</a>', "href"), "");
  assert.equal(attr('<a title="open href=/y/', "href"), "");
  assert.equal(attr("<a download href=/x/>", "href"), "/x/");

  const html = `<table class="search-table"><tr><td>
    <a title="1 > 0 class='torrent-title-link'" class="torrent-title-link" href="/item-101/">Movie</a></td></tr></table>`;
  assert.deepEqual(srv.parseResults(html, { headers: { host: "x" } }).map(i => [i.id, i.title]), [["101", "Movie"]]);
});

test("xmlEscape: strips XML 1.0 non-characters and unpaired surrogates", () => {
  assert.equal(srv.xmlEscape("a\uFFFEb\uFFFFc\uD800d\uDFFFe\uDC00\uD800"), "abcde");
  assert.equal(srv.xmlEscape("ok \u{1F600} \uFFFD"), "ok \u{1F600} \uFFFD");
});

test("parseResults: line breaks, blocks, whitespace entities and control characters", () => {
  const cases = [
    ["Movie.2026<br>PROPER", "Movie.2026 PROPER"],
    ["Movie.2026<br />PROPER<BR class=\"x\">REPACK", "Movie.2026 PROPER REPACK"],
    ["<div>Movie.2026</div><p>1080p</p><li>x265</li>", "Movie.2026 1080p x265"],
    ["Movie&#10;2026&#160;&nbsp; 1080p&#127;x&#1;y", "Movie 2026 1080p x y"],
    ["Show_Name.[S01]<span>.</span>E02", "Show_Name.[S01].E02"],
    ["<b>Sev</b>erance.<span>S02</span>E10", "Severance.S02E10"]
  ];
  for (const [inner, expected] of cases) {
    assert.deepEqual(parseTitle(inner), [expected]);
  }
  assert.deepEqual(parseTitle("&nbsp;&#160;&#10;"), []);
});

test("formatReadableTitle: keeps decoded angle brackets and still detects TV releases", () => {
  assert.equal(formatReadableTitle("Tom & Jerry <3> 2026"), "Tom & Jerry <3> 2026");
  assert.equal(formatReadableTitle("Show <S01E02> 1080p"), "Show <S01E02> 1080p");
  assert.equal(formatReadableTitle("A &amp; B"), "A &amp; B");
  assert.equal(normalizeTitle("<b>Movie.Name</b> &amp; Co"), "Movie Name & Co");
  assert.equal(srv.resolveItemCategories([{ title: "Show <S01E02> 1080p", category: 7000 }])[0].category, 5000);
});

async function withUpstream(browseRows, run) {
  const prev = { ...srv.getConfig() };
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/ajax/getSearchMagnet.php") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ success: true, url: "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10" }));
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<meta name="csrf-token" content="c"><script>window.searchPageToken='t';</script>
      <table class="search-table">${browseRows(u.searchParams)}</table>`);
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));
  clearAllCaches();
  srv.resetFailoverState();
  srv.setConfigForTest({
    baseUrl: `http://127.0.0.1:${upstream.address().port}`,
    fallbackBaseUrls: [],
    tryDirectFirst: true,
    stremioEnabled: true,
    apiKey: ""
  });
  try {
    await run();
  } finally {
    await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); });
    srv.setConfigForTest(prev);
    srv.resetFailoverState();
    clearAllCaches();
  }
}

const row = (id, title, links = "") => `<tr><td><a class="torrent-title-link" href="/item-${id}/">${title}</a>${links}</td>
  <td>1 GB</td><td>1</td><td>1 day</td><td>5</td><td>1</td></tr>`;

test("Stremio: stream titles keep <...> that belongs to the release name", async () => {
  await withUpstream(() => row(9101, "Tom &amp; Jerry &lt;3&gt; 2026"), async () => {
    await new Promise(r => srv.server.listen(0, "127.0.0.1", r));
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => (String(url).includes("imdb.com") ? Promise.reject(new Error("offline")) : realFetch(url, opts));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.server.address().port}/stremio/stream/movie/tt1234567.json`);
      const { streams } = await res.json();
      assert.equal(streams[0].title.split("\n")[0], "Tom & Jerry <3> 2026");
    } finally {
      globalThis.fetch = realFetch;
      await new Promise(r => { srv.server.close(r); srv.server.closeAllConnections(); });
    }
  });
});

test("hybrid IMDb search: title rows keep only their own linked IMDb ID", async () => {
  const imdbLink = id => `<a href="/browse/?sort=age&amp;imdb_id=${id}">IMDb</a>`;
  const rows = params => (params.get("imdb_id")
    ? row(1, "Primary", imdbLink("tt0000001"))
    : row(2, "Linked", imdbLink("tt7654321")) + row(3, "Spoof href=&quot;/?imdb_id=tt1234567&quot;"));

  await withUpstream(rows, async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => (String(url).includes("imdb.com")
      ? Promise.resolve(Response.json({ d: [{ id: "tt1234567", l: "Some Movie", y: 2026 }] }))
      : realFetch(url, opts));
    try {
      const items = await searchTorznabItems({ headers: { host: "x" } }, new URLSearchParams("t=movie&imdbid=tt1234567"));
      assert.deepEqual(items.map(i => [i.id, i.imdbId]), [["1", "tt1234567"], ["2", "tt7654321"], ["3", ""]]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
