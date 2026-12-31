const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const {
  APP_VERSION,
  stremioManifest,
  extractTrackersFromMagnet,
  setConfigForTest,
  server
} = require("../server");

test("stremioManifest and extractTrackersFromMagnet produce valid Stremio metadata", () => {
  const manifest = stremioManifest();
  assert.equal(manifest.id, "org.extto.torznab.proxy");
  assert.equal(manifest.version, APP_VERSION);
  assert.deepEqual(manifest.resources, ["stream"]);
  assert.deepEqual(manifest.types, ["movie", "series"]);
  assert.deepEqual(manifest.idPrefixes, ["tt"]);
  assert.equal(manifest.behaviorHints.p2p, true);

  const trackers = extractTrackersFromMagnet(
    "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce"
  );
  assert.deepEqual(trackers, [
    "tracker:udp://tracker.opentrackr.org:1337/announce",
    "tracker:udp://explodie.org:6969/announce"
  ]);
  assert.deepEqual(extractTrackersFromMagnet("invalid"), []);
});

test("Built-in Stremio addon: auth, CORS, disable switch, and live stream resolution work end-to-end", async () => {
  const mockUpstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      if (req.url === "/ajax/getSearchMagnet.php" && req.method === "POST") {
        const form = new URLSearchParams(body);
        const tid = form.get("torrent_id");
        const hash = tid === "7001"
          ? "08ada5a7a6183aae1e09d831df6748d566095a10"
          : "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c";
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          success: true,
          url: `magnet:?xt=urn:btih:${hash}&dn=Item-${tid}&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce`
        }));
      }

      if (req.url.startsWith("/browse/")) {
        const html = `<html><head><meta name="csrf-token" content="stremio_csrf"></head><body>
          <script>window.searchPageToken='stremio_pt';</script>
          <table class="search-table"><tbody>
            <tr>
              <td><a class="torrent-title-link" href="/dune-part-two-2024-2160p-7001/"><b>Dune.Part.Two.2024.2160p.WEB-DL.H.265-FLUX</b></a>
                <div class="related-posted">in <a href="/movies/">Movies</a> <a href="/browse/?imdb_id=tt15239678">IMDb</a></div></td>
              <td><div><span class="add-block">Size</span><span>18.4 GB</span></div></td>
              <td><div><span class="add-block">Files</span><span>2</span></div></td>
              <td><div><span class="add-block">Age</span><span>2 hours</span></div></td>
              <td><div><span class="add-block">Seeds</span><span>4,150</span></div></td>
              <td><div><span class="add-block">Leechs</span><span>120</span></div></td>
            </tr>
            <tr>
              <td><a class="torrent-title-link" href="/dune-part-two-2024-1080p-7002/"><b>Dune.Part.Two.2024.1080p.BluRay.x265-PSA</b></a>
                <div class="related-posted">in <a href="/movies/">Movies</a> <a href="/browse/?imdb_id=tt15239678">IMDb</a></div></td>
              <td><div><span class="add-block">Size</span><span>3.2 GB</span></div></td>
              <td><div><span class="add-block">Files</span><span>2</span></div></td>
              <td><div><span class="add-block">Age</span><span>1 day</span></div></td>
              <td><div><span class="add-block">Seeds</span><span>6,200</span></div></td>
              <td><div><span class="add-block">Leechs</span><span>190</span></div></td>
            </tr>
          </tbody></table></body></html>`;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise(resolve => mockUpstream.listen(0, "127.0.0.1", resolve));
  const upPort = mockUpstream.address().port;

  setConfigForTest({
    baseUrl: `http://127.0.0.1:${upPort}`,
    fallbackBaseUrls: [],
    flaresolverrUrl: `http://127.0.0.1:${upPort}/v1`,
    tryDirectFirst: true,
    apiKey: "stremio-secret-key",
    enableImdbSearch: true,
    stremioEnabled: true,
    stremioMaxStreams: 5
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    // 1. CORS preflight
    const optRes = await fetch(`http://127.0.0.1:${port}/stremio/stremio-secret-key/manifest.json`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

    // 2. Unauthorized without API key
    const unauthRes = await fetch(`http://127.0.0.1:${port}/stremio/manifest.json`);
    assert.equal(unauthRes.status, 401);

    // 3. Valid manifest with path API key
    const manRes = await fetch(`http://127.0.0.1:${port}/stremio/stremio-secret-key/manifest.json`);
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get("access-control-allow-origin"), "*");
    const manifest = await manRes.json();
    assert.equal(manifest.id, "org.extto.torznab.proxy");

    // 4. Movie streams resolved via proxy + sorted by highest seeders
    const streamRes = await fetch(`http://127.0.0.1:${port}/stremio/stremio-secret-key/stream/movie/tt15239678.json`);
    assert.equal(streamRes.status, 200);
    const data = await streamRes.json();
    assert.equal(data.streams.length, 2);
    assert.equal(data.streams[0].infoHash, "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c");
    assert.match(data.streams[0].name, /6200/);
    assert.match(data.streams[0].title, /^Dune Part Two 2024 1080p BluRay x265-PSA\n/);
    assert.deepEqual(data.streams[0].sources, ["tracker:udp://tracker.opentrackr.org:1337/announce"]);
    assert.equal(data.streams[1].infoHash, "08ada5a7a6183aae1e09d831df6748d566095a10");

    // 5. Malformed percent-encoding returns JSON 404 with CORS instead of 500
    const badEncRes = await fetch(`http://127.0.0.1:${port}/stremio/%E0%A4%A/manifest.json`);
    assert.equal(badEncRes.status, 404);
    assert.equal(badEncRes.headers.get("access-control-allow-origin"), "*");
    const badEncBody = await badEncRes.json();
    assert.ok(badEncBody.error);

    // 6. Disabled switch returns 404
    setConfigForTest({ stremioEnabled: false });
    const disRes = await fetch(`http://127.0.0.1:${port}/stremio/stremio-secret-key/manifest.json`);
    assert.equal(disRes.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => mockUpstream.close(resolve));
  }
});
