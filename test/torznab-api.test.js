const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");

test("APP_VERSION is 1.1.3", () => {
  assert.equal(srv.APP_VERSION, "1.1.3");
});

test("torznabCapsXml: exposes only Movies (2000), TV (5000), and Anime (5070) and respects enableImdbSearch toggle", () => {
  const prev = srv.getConfig().enableImdbSearch;
  try {
    srv.setConfigForTest({ enableImdbSearch: true });
    const xml = srv.torznabCapsXml();
    assert.match(xml, /<category\s+id="2000"\s+name="Movies"\s*\/>/);
    assert.match(xml, /<category\s+id="5000"\s+name="TV"\s*\/>/);
    assert.match(xml, /<category\s+id="5070"\s+name="Anime"\s*\/>/);
    assert.doesNotMatch(xml, /id="7000"/);
    assert.match(xml, /<movie-search\s+available="yes"\s+supportedParams="q,imdbid"\s*\/>/);
    assert.match(xml, /<tv-search\s+available="yes"\s+supportedParams="q,season,ep,imdbid"\s*\/>/);

    srv.setConfigForTest({ enableImdbSearch: false });
    const xmlDisabled = srv.torznabCapsXml();
    assert.match(xmlDisabled, /<movie-search\s+available="yes"\s+supportedParams="q"\s*\/>/);
    assert.match(xmlDisabled, /<tv-search\s+available="yes"\s+supportedParams="q,season,ep"\s*\/>/);
  } finally {
    srv.setConfigForTest({ enableImdbSearch: prev });
  }
});

test("torznabResultsXml: includes both numeric imdb and tt-prefixed imdbid attributes when imdbId is provided", () => {
  const items = [
    {
      id: "999",
      title: "Life 2009 S01E01 1080p",
      downloadUrl: "http://localhost:8998/download?id=999&path=%2Flife-999%2F",
      commentsUrl: "https://extranet.torrentbay.st/life-999/",
      pubDate: "Wed, 18 Nov 2026 12:00:00 GMT",
      category: 5000,
      size: 1024,
      seeders: 10,
      leechers: 2
    }
  ];

  const xmlWithImdb = srv.torznabResultsXml(items, "tt1533395");
  assert.match(xmlWithImdb, /<torznab:attr\s+name="imdb"\s+value="1533395"\s*\/>/);
  assert.match(xmlWithImdb, /<torznab:attr\s+name="imdbid"\s+value="tt1533395"\s*\/>/);

  const xmlWithoutImdb = srv.torznabResultsXml(items, "");
  assert.doesNotMatch(xmlWithoutImdb, /name="imdb"/);
  assert.doesNotMatch(xmlWithoutImdb, /name="imdbid"/);
});

test("/api: returns Torznab error 201 on invalid imdbid parameter", async () => {
  const prevKey = srv.getConfig().apiKey;
  srv.setConfigForTest({ apiKey: "" });
  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api?t=movie&imdbid=not_an_imdb_id`);
    assert.equal(res.status, 400);
    const body = await res.text();
    assert.match(body, /<error\s+code="201"\s+description="Incorrect parameter \(imdbid\)"\s*\/>/);
  } finally {
    await new Promise((r) => server.close(r));
    srv.setConfigForTest({ apiKey: prevKey });
  }
});

test("fsCall: surfaces underlying ECONNREFUSED cause and URL when FlareSolverr is unreachable", async () => {
  const prevUrl = srv.getConfig().flaresolverrUrl;
  // Find an unused ephemeral port
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const deadUrl = `http://127.0.0.1:${deadPort}/v1`;
  srv.setConfigForTest({ flaresolverrUrl: deadUrl });

  try {
    await assert.rejects(
      () => srv.fsCall({ cmd: "sessions.create", session: "test" }),
      (err) => {
        assert.match(err.message, /FlareSolverr unreachable/i);
        assert.match(err.message, /ECONNREFUSED/);
        assert.ok(err.message.includes(deadUrl));
        return true;
      }
    );
  } finally {
    srv.setConfigForTest({ flaresolverrUrl: prevUrl });
  }
});

test("handleDownload: rejects invalid id or protocol-relative/traversal path with 400", async () => {
  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/download?id=abc&path=/movie-123/`);
    assert.equal(r1.status, 400);

    const r2 = await fetch(`http://127.0.0.1:${port}/download?id=123&path=//evil.com/`);
    assert.equal(r2.status, 400);

    const r3 = await fetch(`http://127.0.0.1:${port}/download?id=123&path=/../etc/`);
    assert.equal(r3.status, 400);
    const badPath2 = await fetch(`http://127.0.0.1:${port}/download?id=123&path=%2F%252e%252e%2Fsecret%2F`);
    assert.equal(badPath2.status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("Security & Config hardening: 192-bit API key, bounded parseForm, CSRF guard, and while-loop cache eviction", async () => {
  const key = srv.randomApiKey();
  assert.equal(key.length, 48, "192-bit hex key must be 48 chars");

  const prev = { ...srv.getConfig() };
  try {
    srv.setConfigForTest({ apiKey: "existing_secret_key", baseUrl: "https://extranet.torrentbay.st" });
    const parsed = srv.parseForm("baseUrl=javascript%3Aalert(1)&apiKey=&warmIntervalMinutes=999999999&requestTimeoutMs=500&stremioMaxStreams=99");
    assert.equal(parsed.baseUrl, "https://extranet.torrentbay.st");
    assert.equal(parsed.apiKey, "existing_secret_key", "Empty apiKey form submit must not clear existing key");
    assert.equal(parsed.warmIntervalMinutes, 1440);
    assert.equal(parsed.requestTimeoutMs, 15000);
    assert.equal(parsed.stremioMaxStreams, 25);

    const m = new Map();
    for (let i = 0; i < 5; i++) {
      m.set(`k${i}`, { value: i, createdAt: i, lastHitAt: i, expiresAt: Date.now() + 60000, hits: 0 });
    }
    srv.setLimitedCache(m, "new", 99, 2, 60000);
    assert.equal(m.size, 2, "setLimitedCache must shrink oversized maps to maxItems");

    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    const port = srv.server.address().port;
    try {
      const csrfRes = await fetch(`http://127.0.0.1:${port}/cache/clear`, {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" }
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      await new Promise((r) => srv.server.close(r));
    }
  } finally {
    srv.setConfigForTest(prev);
  }
});

test("setLimitedCache: does not evict other keys when updating an existing key", () => {
  const map = new Map();
  srv.setLimitedCache(map, "a", "1", 2, 60000);
  srv.setLimitedCache(map, "b", "2", 2, 60000);
  srv.setLimitedCache(map, "a", "1-updated", 2, 60000);

  assert.equal(map.size, 2);
  assert.equal(map.has("a"), true);
  assert.equal(map.has("b"), true);
});

test("torznabCapsXml: sets limits default=100 max=100 and paginateItems slices by offset and limit", () => {
  const xml = srv.torznabCapsXml();
  assert.match(xml, /<limits\s+max="100"\s+default="100"\s*\/>/);

  const items = Array.from({ length: 25 }, (_, i) => ({ id: String(i + 1) }));
  const page1 = srv.paginateItems(items, new URLSearchParams("offset=0&limit=10"));
  assert.equal(page1.length, 10);
  assert.equal(page1[0].id, "1");
  assert.equal(page1[9].id, "10");

  const page2 = srv.paginateItems(items, new URLSearchParams("offset=20&limit=10"));
  assert.equal(page2.length, 5);
  assert.equal(page2[0].id, "21");

  const page3 = srv.paginateItems(items, new URLSearchParams("offset=50&limit=50"));
  assert.equal(page3.length, 0);
});

test("torznabResultsXml: includes downloadvolumefactor=0 and uploadvolumefactor=1 for public tracker freeleech compatibility", () => {
  const items = [
    {
      id: "101",
      title: "Movie Name 2026 1080p",
      downloadUrl: "http://localhost:8998/download?id=101&path=%2Fmovie-101%2F",
      commentsUrl: "https://extranet.torrentbay.st/movie-101/",
      pubDate: "Wed, 18 Nov 2026 12:00:00 GMT",
      category: 2000,
      size: 1024,
      seeders: 10,
      leechers: 2
    }
  ];

  const xml = srv.torznabResultsXml(items);
  assert.match(xml, /<torznab:attr\s+name="downloadvolumefactor"\s+value="0"\s*\/>/);
  assert.match(xml, /<torznab:attr\s+name="uploadvolumefactor"\s+value="1"\s*\/>/);
});

test("/api and /cache/clear: returns empty feed on unsupported ID-only queries (tmdbid/tvdbid or disabled imdbid) instead of warm results, and accepts POST on /cache/clear", async () => {
  const prevKey = srv.getConfig().apiKey;
  const prevImdb = srv.getConfig().enableImdbSearch;
  srv.setConfigForTest({ apiKey: "", enableImdbSearch: false });

  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    // 1. imdbid-only query while enableImdbSearch is false must return empty <channel> without calling FlareSolverr for "warm"
    const r1 = await fetch(`http://127.0.0.1:${port}/api?t=movie&imdbid=tt15239678`);
    assert.equal(r1.status, 200);
    const xml1 = await r1.text();
    assert.doesNotMatch(xml1, /<item>/);

    // 2. tmdbid-only or tvdbid-only query without q/imdbid must return empty <channel>
    srv.setConfigForTest({ enableImdbSearch: true });
    const r2 = await fetch(`http://127.0.0.1:${port}/api?t=tvsearch&tvdbid=81189&season=1`);
    assert.equal(r2.status, 200);
    const xml2 = await r2.text();
    assert.doesNotMatch(xml2, /<item>/);

    // 3. POST /cache/clear must succeed with 200
    const r3 = await fetch(`http://127.0.0.1:${port}/cache/clear`, { method: "POST" });
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.equal(j3.ok, true);
  } finally {
    await new Promise((r) => server.close(r));
    srv.setConfigForTest({ apiKey: prevKey, enableImdbSearch: prevImdb });
  }
});

test("extractDetailTokens and extractAjaxMagnet: supports meta csrf-token, inline magnet fallback, and json.url responses", () => {
  const metaPage = `<html><head><meta name="csrf-token" content="meta_csrf_123"></head>
    <body><script>window.pageToken = 'pt_abc_999';</script></body></html>`;
  const tokens1 = srv.extractDetailTokens(metaPage);
  assert.equal(tokens1.pageToken, "pt_abc_999");
  assert.equal(tokens1.csrf, "meta_csrf_123");
  assert.equal(tokens1.inlineMagnet, "");

  const inlinePage = `<html><body><a href="magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&amp;dn=Test">Magnet</a></body></html>`;
  const tokens2 = srv.extractDetailTokens(inlinePage);
  assert.equal(tokens2.inlineMagnet, "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Test");

  assert.equal(
    srv.extractAjaxMagnet({ success: true, magnet: "magnet:?xt=urn:btih:aaaa" }),
    "magnet:?xt=urn:btih:aaaa"
  );
  assert.equal(
    srv.extractAjaxMagnet({ success: true, url: "magnet:?xt=urn:btih:bbbb" }),
    "magnet:?xt=urn:btih:bbbb"
  );
  assert.equal(
    srv.extractAjaxMagnet({ url: "magnet:?xt=urn:btih:cccc" }),
    "magnet:?xt=urn:btih:cccc"
  );
  assert.throws(() => srv.extractAjaxMagnet({ success: false, error: "denied" }), /denied/);
});

test("extractInfoHashFromMagnet, torznabResultsXml, and o=json: emits cached infohash and supports Torznab JSON format", async () => {
  const { magnetCache, setLimitedCache } = require("../src/cache");

  // Hex & base32 infohash extraction
  const hexHash = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(srv.extractInfoHashFromMagnet(`magnet:?xt=urn:btih:${hexHash.toUpperCase()}&dn=Test`), hexHash);
  // Base32 of 20 zero bytes = 32 'A's -> 40 '0's hex
  assert.equal(srv.extractInfoHashFromMagnet("magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), "0".repeat(40));

  setLimitedCache(magnetCache, "55555", `magnet:?xt=urn:btih:${hexHash}&dn=Cached`, 100, 60000);
  try {
    const sample = [{
      id: "55555",
      title: "Cached Movie 2026 1080p",
      downloadUrl: "http://localhost:8998/download?id=55555&path=%2Fcached-55555%2F",
      commentsUrl: "https://extranet.torrentbay.st/cached-55555/",
      pubDate: "Wed, 16 Dec 2026 05:00:00 GMT",
      category: 2000,
      size: 2147483648,
      seeders: 120,
      leechers: 15,
      imdbId: "tt15239678"
    }];

    const xml = srv.torznabResultsXml(sample);
    assert.match(xml, new RegExp(`<torznab:attr name="infohash" value="${hexHash}" />`));
    assert.match(xml, new RegExp(`<torznab:attr name="magneturl" value="magnet:\\?xt=urn:btih:${hexHash}&amp;dn=Cached" />`));

    const json = srv.torznabResultsJson(sample);
    assert.equal(json.channel.item.length, 1);
    const attrs = json.channel.item[0].attr.map(a => a["@attributes"]);
    assert.ok(attrs.some(a => a.name === "infohash" && a.value === hexHash));
    assert.ok(attrs.some(a => a.name === "magneturl" && a.value === `magnet:?xt=urn:btih:${hexHash}&dn=Cached`));
    assert.ok(attrs.some(a => a.name === "imdbid" && a.value === "tt15239678"));
  } finally {
    magnetCache.delete("55555");
  }

  // HTTP /api?t=caps&o=json
  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const rCaps = await fetch(`http://127.0.0.1:${port}/api?t=caps&o=json`);
    assert.equal(rCaps.status, 200);
    assert.match(rCaps.headers.get("content-type") || "", /application\/json/);
    const jCaps = await rCaps.json();
    assert.equal(jCaps.server["@attributes"].version, srv.APP_VERSION);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

const ENCLOSURE_HASH = "0123456789abcdef0123456789abcdef01234567";
const ENCLOSURE_ITEM = {
  id: "66666",
  title: "Enclosure Movie 2026 1080p",
  downloadUrl: "http://localhost:8998/download?id=66666&path=%2Fenclosure-66666%2F",
  commentsUrl: "https://extranet.torrentbay.st/enclosure-66666/",
  pubDate: "Wed, 16 Dec 2026 05:00:00 GMT",
  category: 2000,
  size: 1024,
  seeders: 5,
  leechers: 1
};

function renderEnclosureFeeds(enabled, cachedMagnet) {
  const { magnetCache, setLimitedCache } = require("../src/cache");
  const prev = srv.getConfig().magnetEnclosures;
  magnetCache.delete(ENCLOSURE_ITEM.id);
  if (cachedMagnet) setLimitedCache(magnetCache, ENCLOSURE_ITEM.id, cachedMagnet, 100, 60000);
  try {
    srv.setConfigForTest({ magnetEnclosures: enabled });
    return {
      xml: srv.torznabResultsXml([ENCLOSURE_ITEM]),
      json: srv.torznabResultsJson([ENCLOSURE_ITEM]).channel.item[0]
    };
  } finally {
    srv.setConfigForTest({ magnetEnclosures: prev });
    magnetCache.delete(ENCLOSURE_ITEM.id);
  }
}

const enclosureTag = (url) => `<enclosure url="${srv.xmlEscape(url)}" length="1024" type="application/x-bittorrent" />`;
const withoutEnclosure = (xml) => xml.replace(/<enclosure [^>]*\/>/, "");
const magnetAttrs = (json) => json.attr.filter(a => ["magneturl", "infohash"].includes(a["@attributes"].name));

test("magnetEnclosures disabled (default): a cached magnet keeps the /download enclosure", () => {
  const { DEFAULT_CONFIG } = require("../src/config");
  assert.equal(DEFAULT_CONFIG.magnetEnclosures, false);

  const { xml, json } = renderEnclosureFeeds(false, `magnet:?xt=urn:btih:${ENCLOSURE_HASH}&dn=Cached`);
  assert.ok(xml.includes(enclosureTag(ENCLOSURE_ITEM.downloadUrl)));
  assert.deepEqual(json.enclosure["@attributes"], {
    url: ENCLOSURE_ITEM.downloadUrl,
    length: "1024",
    type: "application/x-bittorrent"
  });
});

test("magnetEnclosures enabled: a cached magnet changes only the enclosure URL in XML and JSON", () => {
  const magnet = `magnet:?xt=urn:btih:${ENCLOSURE_HASH}&dn=Cached`;
  const off = renderEnclosureFeeds(false, magnet);
  const on = renderEnclosureFeeds(true, magnet);

  assert.ok(on.xml.includes(enclosureTag(magnet)));
  assert.ok(on.xml.includes(`<enclosure url="magnet:?xt=urn:btih:${ENCLOSURE_HASH}&amp;dn=Cached"`));
  assert.ok(on.xml.includes(`<link>${srv.xmlEscape(ENCLOSURE_ITEM.downloadUrl)}</link>`));
  assert.equal(withoutEnclosure(on.xml), withoutEnclosure(off.xml));

  assert.equal(on.json.enclosure["@attributes"].url, magnet);
  assert.equal(on.json.link, ENCLOSURE_ITEM.downloadUrl);
  assert.equal(magnetAttrs(on.json).length, 2);
  assert.deepEqual({ ...on.json, enclosure: null }, { ...off.json, enclosure: null });
});

test("magnetEnclosures enabled: a cold cache keeps /download and triggers no magnet lookup", (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected upstream request");
  });
  const { magnetCache } = require("../src/cache");

  const { xml, json } = renderEnclosureFeeds(true, "");
  assert.ok(xml.includes(enclosureTag(ENCLOSURE_ITEM.downloadUrl)));
  assert.equal(json.enclosure["@attributes"].url, ENCLOSURE_ITEM.downloadUrl);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(magnetCache.has(ENCLOSURE_ITEM.id), false);
});

test("magnetEnclosures enabled: an invalid cached value falls back to /download without throwing", () => {
  const { xml, json } = renderEnclosureFeeds(true, "https://evil.example/not-a-magnet");
  assert.ok(xml.includes(enclosureTag(ENCLOSURE_ITEM.downloadUrl)));
  assert.equal(json.enclosure["@attributes"].url, ENCLOSURE_ITEM.downloadUrl);
});

test("magnetEnclosures enabled: control and non-ASCII characters are normalized in the enclosure only", () => {
  const dirty = `magnet:?xt=urn:btih:${ENCLOSURE_HASH}&dn=Caf\u00e9\r\n \u{1F3AC}\u0007`;
  const clean = `magnet:?xt=urn:btih:${ENCLOSURE_HASH}&dn=Caf%C3%A9%20%F0%9F%8E%AC`;
  const off = renderEnclosureFeeds(false, dirty);
  const on = renderEnclosureFeeds(true, dirty);

  assert.ok(on.xml.includes(enclosureTag(clean)));
  assert.equal(on.json.enclosure["@attributes"].url, clean);
  assert.equal(withoutEnclosure(on.xml), withoutEnclosure(off.xml));
  assert.deepEqual(magnetAttrs(on.json), magnetAttrs(off.json));
});

test("cookiesToHeader: enforces domain, path, secure, and RFC 6265 character safety", () => {
  const cookies = [
    { name: "cf_clearance", value: "abc_123", domain: ".ext.to", path: "/", secure: true },
    { name: "other_site", value: "leak", domain: "evil.com", path: "/", secure: true },
    { name: "wrong_path", value: "nope", domain: "ext.to", path: "/admin", secure: false },
    { name: "bad\r\nname", value: "x", domain: "ext.to", path: "/" },
    { name: "bad_val", value: "a; b", domain: "ext.to", path: "/" },
    { name: "plain_mock", value: "ok1" }
  ];

  const httpsHeader = srv.cookiesToHeader(cookies, "https://ext.to/ajax/getTorrentMagnet.php");
  assert.equal(httpsHeader, "cf_clearance=abc_123; plain_mock=ok1");

  const httpHeader = srv.cookiesToHeader(cookies, "http://ext.to/ajax/getTorrentMagnet.php");
  assert.equal(httpHeader, "plain_mock=ok1");
});

test("Mirror failover, tryDirectFirst, and fast getSearchMagnet.php with detail-page fallback work end-to-end", async () => {
  const { clearAllCaches } = require("../src/cache");
  const prev = { ...srv.getConfig() };
  clearAllCaches();
  srv.resetFailoverState();

  let fastMagnetCalls = 0;
  let detailMagnetCalls = 0;
  let fastShouldFail = false;

  // Primary mirror (always 502) and Backup mirror (serves search + fast magnet + detail magnet)
  const primaryMirror = http.createServer((req, res) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("Bad Gateway");
  });

  const backupMirror = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      if (req.url.startsWith("/browse/")) {
        if (req.headers["x-test-force-cf"]) {
          res.writeHead(403, { "cf-mitigated": "challenge" });
          return res.end("Just a moment...");
        }
        res.writeHead(200, { "content-type": "text/html", "set-cookie": "cf_clearance=ok_direct; Path=/" });
        return res.end(`<html><script>window.searchPageToken='spt_fast_1';window.csrfToken='csrf_fast_1';</script>
          <table class="search-table"><tbody><tr>
            <td><a class="torrent-title-link" href="/failover-movie-2026-424242/">Failover.Movie.2026.1080p</a><a href="/movies/">Movies</a></td>
            <td><span class="add-block">Size</span><span>4.2 GB</span></td>
            <td>1</td>
            <td><span class="add-block">Age</span><span title="16 December 2026">15 minutes</span></td>
            <td><span class="add-block">Seeds</span><span>999</span></td>
            <td><span class="add-block">Leechs</span><span>12</span></td>
          </tr></tbody></table></html>`);
      }

      if (req.url === "/ajax/getSearchMagnet.php" && req.method === "POST") {
        fastMagnetCalls++;
        if (fastShouldFail) {
          res.writeHead(403, { "cf-mitigated": "challenge" });
          return res.end("challenge");
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          success: true,
          url: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111&dn=FastMagnet"
        }));
      }

      if (req.url === "/failover-movie-2026-424243/") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<html><script>window.pageToken='pt_detail_2';window.csrfToken='csrf_detail_2';</script></html>`);
      }

      if (req.url === "/ajax/getTorrentMagnet.php" && req.method === "POST") {
        detailMagnetCalls++;
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          success: true,
          magnet: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222&dn=DetailFallback"
        }));
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  // Mock FlareSolverr that forwards to the requested mirror URL
  const mockFs = http.createServer((req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ msg: "FlareSolverr is ready!" }));
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", async () => {
      const payload = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      if (payload.cmd === "sessions.create" || payload.cmd === "sessions.destroy") {
        return res.end(JSON.stringify({ status: "ok", session: payload.session }));
      }
      const upstream = await fetch(payload.url);
      const html = await upstream.text();
      return res.end(JSON.stringify({
        status: "ok",
        solution: {
          url: payload.url,
          status: upstream.status,
          response: html,
          cookies: [{ name: "cf_clearance", value: "fs_ok", path: "/" }],
          userAgent: "Mozilla/5.0"
        }
      }));
    });
  });

  await Promise.all([
    new Promise(r => primaryMirror.listen(0, "127.0.0.1", r)),
    new Promise(r => backupMirror.listen(0, "127.0.0.1", r)),
    new Promise(r => mockFs.listen(0, "127.0.0.1", r)),
    new Promise(r => srv.server.listen(0, "127.0.0.1", r))
  ]);

  const primaryUrl = `http://127.0.0.1:${primaryMirror.address().port}`;
  const backupUrl = `http://127.0.0.1:${backupMirror.address().port}`;
  const fsUrl = `http://127.0.0.1:${mockFs.address().port}/v1`;
  const proxyPort = srv.server.address().port;

  srv.setConfigForTest({
    baseUrl: primaryUrl,
    fallbackBaseUrls: [backupUrl],
    flaresolverrUrl: fsUrl,
    apiKey: "",
    tryDirectFirst: true
  });

  try {
    // 1. Search hits primary (502) -> automatically fails over to backup via direct HTTP!
    const rSearch = await fetch(`http://127.0.0.1:${proxyPort}/api?t=search&q=Failover&o=json`);
    assert.equal(rSearch.status, 200);
    const jSearch = await rSearch.json();
    assert.equal(jSearch.channel.item.length, 1);
    assert.equal(jSearch.channel.item[0].title, "Failover.Movie.2026.1080p");
    assert.equal(srv.getEffectiveBaseUrl(), backupUrl);

    // 2. /health exposes activeBaseUrl = backupUrl
    const health = await (await fetch(`http://127.0.0.1:${proxyPort}/health`)).json();
    assert.equal(health.activeBaseUrl, backupUrl);
    assert.equal(health.tryDirectFirst, true);

    // 3. Fast search-token magnet resolution succeeds WITHOUT calling detail page!
    const rFast = await fetch(`http://127.0.0.1:${proxyPort}/download?id=424242&path=%2Ffailover-movie-2026-424242%2F`, { redirect: "manual" });
    assert.equal(rFast.status, 302);
    assert.match(rFast.headers.get("location") || "", /1111111111111111111111111111111111111111/);
    assert.equal(fastMagnetCalls, 1);
    assert.equal(detailMagnetCalls, 0);

    // 4. Subsequent search automatically includes cached infohash!
    const rSearch2 = await fetch(`http://127.0.0.1:${proxyPort}/api?t=search&q=Failover`);
    const xml2 = await rSearch2.text();
    assert.match(xml2, /<torznab:attr name="infohash" value="1111111111111111111111111111111111111111" \/>/);

    // 5. When fast search magnet fails (e.g. Cloudflare challenge), seamlessly falls back to detail page!
    fastShouldFail = true;
    const rFallback = await fetch(`http://127.0.0.1:${proxyPort}/download?id=424243&path=%2Ffailover-movie-2026-424243%2F`, { redirect: "manual" });
    assert.equal(rFallback.status, 302);
    assert.match(rFallback.headers.get("location") || "", /2222222222222222222222222222222222222222/);
    assert.equal(fastMagnetCalls, 2);
    assert.equal(detailMagnetCalls, 1);
  } finally {
    await Promise.all([
      new Promise(r => srv.server.close(r)),
      new Promise(r => primaryMirror.close(r)),
      new Promise(r => backupMirror.close(r)),
      new Promise(r => mockFs.close(r))
    ]);
    srv.setConfigForTest(prev);
    srv.resetFailoverState();
    clearAllCaches();
  }
});

test("FlareSolverr HTTP 429 failover, cross-origin direct redirect blocking, and /session/reset + old sessionName cleanup", async () => {
  const { clearAllCaches } = require("../src/cache");
  const prev = { ...srv.getConfig() };
  clearAllCaches();
  srv.resetFailoverState();

  const fsCommands = [];
  let redirectTarget = "";

  // Primary mirror returns HTTP 429 on FlareSolverr path and cross-origin 302 on direct path
  const primaryMirror = http.createServer((req, res) => {
    if (req.url.startsWith("/redirect-test")) {
      res.writeHead(302, { location: redirectTarget });
      return res.end();
    }
    if (req.url === "/same-origin-ok") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html><body>Same Origin OK</body></html>");
    }
    res.writeHead(429, { "content-type": "text/html" });
    res.end("<html><body>Rate Limited 429</body></html>");
  });

  // Unrelated external origin that must NEVER be followed by fetchHtmlDirect
  let externalHitCount = 0;
  const externalOrigin = http.createServer((req, res) => {
    externalHitCount++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>INTERNAL SECRET</body></html>");
  });

  // Healthy backup mirror
  const backupMirror = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><table class="search-table"><tbody><tr>
      <td><a class="torrent-title-link" href="/rate-limit-failover-2026-99001/">Rate.Limit.Failover.2026.1080p</a><a href="/movies/">Movies</a></td>
      <td><span class="add-block">Size</span><span>2.5 GB</span></td>
      <td>1</td>
      <td><span class="add-block">Age</span><span title="16 December 2026">5 minutes</span></td>
      <td><span class="add-block">Seeds</span><span>42</span></td>
      <td><span class="add-block">Leechs</span><span>3</span></td>
    </tr></tbody></table></html>`);
  });

  // Mock FlareSolverr that records session commands and returns upstream HTTP status verbatim
  const mockFs = http.createServer((req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ msg: "FlareSolverr is ready!" }));
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", async () => {
      const payload = JSON.parse(body || "{}");
      fsCommands.push({ cmd: payload.cmd, session: payload.session, url: payload.url });
      res.writeHead(200, { "content-type": "application/json" });
      if (payload.cmd === "sessions.create" || payload.cmd === "sessions.destroy") {
        return res.end(JSON.stringify({ status: "ok", session: payload.session }));
      }
      const upstream = await fetch(payload.url);
      const html = await upstream.text();
      return res.end(JSON.stringify({
        status: "ok",
        solution: {
          url: payload.url,
          status: upstream.status,
          response: html,
          cookies: [],
          userAgent: "Mozilla/5.0"
        }
      }));
    });
  });

  await Promise.all([
    new Promise(r => primaryMirror.listen(0, "127.0.0.1", r)),
    new Promise(r => externalOrigin.listen(0, "127.0.0.1", r)),
    new Promise(r => backupMirror.listen(0, "127.0.0.1", r)),
    new Promise(r => mockFs.listen(0, "127.0.0.1", r)),
    new Promise(r => srv.server.listen(0, "127.0.0.1", r))
  ]);

  const primaryUrl = `http://127.0.0.1:${primaryMirror.address().port}`;
  const externalUrl = `http://127.0.0.1:${externalOrigin.address().port}`;
  const backupUrl = `http://127.0.0.1:${backupMirror.address().port}`;
  const fsUrl = `http://127.0.0.1:${mockFs.address().port}/v1`;
  const proxyPort = srv.server.address().port;

  const { fetchHtmlDirect } = require("../src/flaresolverr");

  try {
    // 1. FlareSolverr HTTP 429 on primary mirror MUST fail over to backup mirror (and never cache 429 error page)
    srv.setConfigForTest({
      baseUrl: primaryUrl,
      fallbackBaseUrls: [backupUrl],
      flaresolverrUrl: fsUrl,
      sessionName: "sess_alpha",
      apiKey: "",
      tryDirectFirst: false
    });

    const r429 = await fetch(`http://127.0.0.1:${proxyPort}/api?t=search&q=RateLimitTest&o=json`);
    assert.equal(r429.status, 200);
    const j429 = await r429.json();
    assert.equal(j429.channel.item.length, 1);
    assert.equal(j429.channel.item[0].title, "Rate.Limit.Failover.2026.1080p");
    assert.equal(srv.getEffectiveBaseUrl(), backupUrl);

    // 2. fetchHtmlDirect MUST block cross-origin 302 redirects and NEVER hit externalOrigin
    redirectTarget = `${externalUrl}/secret`;
    await assert.rejects(
      () => fetchHtmlDirect(`${primaryUrl}/redirect-test`),
      /cross-origin redirect blocked/i
    );
    assert.equal(externalHitCount, 0);

    // 3. fetchHtmlDirect MUST allow same-origin 302 redirects
    redirectTarget = "/same-origin-ok";
    const sameRes = await fetchHtmlDirect(`${primaryUrl}/redirect-test`);
    assert.match(sameRes.html, /Same Origin OK/);

    // 4. Changing sessionName and calling POST /session/reset MUST destroy old sessionName AND create new sessionName
    fsCommands.length = 0;
    srv.setConfigForTest({
      baseUrl: primaryUrl,
      fallbackBaseUrls: [backupUrl],
      flaresolverrUrl: fsUrl,
      sessionName: "sess_beta",
      apiKey: "",
      tryDirectFirst: false
    });

    const rReset = await fetch(`http://127.0.0.1:${proxyPort}/session/reset`, { method: "POST" });
    assert.equal(rReset.status, 200);
    const jReset = await rReset.json();
    assert.equal(jReset.ok, true);
    assert.equal(jReset.sessionReset, true);
    const healthAfterReset = await (await fetch(`http://127.0.0.1:${proxyPort}/health`)).json();
    assert.equal(healthAfterReset.sessionReady, true);
    assert.equal(healthAfterReset.sessionName, "sess_beta");

    const destroyed = fsCommands.filter(c => c.cmd === "sessions.destroy").map(c => c.session);
    const created = fsCommands.filter(c => c.cmd === "sessions.create").map(c => c.session);
    assert.ok(destroyed.includes("sess_alpha"), `expected old sess_alpha to be destroyed, got: ${JSON.stringify(destroyed)}`);
    assert.ok(created.includes("sess_beta"), `expected new sess_beta to be created, got: ${JSON.stringify(created)}`);
  } finally {
    await Promise.all([
      new Promise(r => srv.server.close(r)),
      new Promise(r => primaryMirror.close(r)),
      new Promise(r => externalOrigin.close(r)),
      new Promise(r => backupMirror.close(r)),
      new Promise(r => mockFs.close(r))
    ]);
    srv.setConfigForTest(prev);
    srv.resetFailoverState();
    clearAllCaches();
  }
});
