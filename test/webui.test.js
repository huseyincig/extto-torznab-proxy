const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");

test("UI_I18N and resolveUiLang: supports automatic browser language detection across 8 languages with complete key parity", () => {
  const expectedLangs = ["en", "tr", "es", "ru", "pt", "fr", "de", "pl"];
  assert.deepEqual(srv.SUPPORTED_UI_LANGS, expectedLangs);

  assert.equal(srv.resolveUiLang(["tr-TR", "en-US"]), "tr");
  assert.equal(srv.resolveUiLang(["es-MX", "en"]), "es");
  assert.equal(srv.resolveUiLang(["ru-RU"]), "ru");
  assert.equal(srv.resolveUiLang(["pt-BR", "pt"]), "pt");
  assert.equal(srv.resolveUiLang(["fr-CA"]), "fr");
  assert.equal(srv.resolveUiLang(["de-AT"]), "de");
  assert.equal(srv.resolveUiLang(["pl-PL"]), "pl");
  assert.equal(srv.resolveUiLang(["ja-JP", "pt-PT"]), "pt");
  assert.equal(srv.resolveUiLang(["ja-JP"]), "en");
  assert.equal(srv.resolveUiLang(""), "en");

  const enKeys = Object.keys(srv.UI_I18N.en).sort();
  assert.ok(enKeys.length >= 60);

  for (const code of expectedLangs) {
    assert.ok(srv.UI_I18N[code], `Missing UI_I18N dictionary for ${code}`);
    const langKeys = Object.keys(srv.UI_I18N[code]).sort();
    assert.deepEqual(langKeys, enKeys, `Key mismatch in UI_I18N.${code}`);
    for (const k of enKeys) {
      assert.ok(typeof srv.UI_I18N[code][k] === "string" && srv.UI_I18N[code][k].trim().length > 0, `Empty translation for ${code}.${k}`);
    }
  }
});

test("applyEnvOverrides: applies FLARESOLVERR_URL, BASE_URL, PUBLIC_URL, SESSION_NAME, and API_KEY environment variables", () => {
  const base = {
    baseUrl: "https://extranet.torrentbay.st",
    publicUrl: "",
    flaresolverrUrl: "http://flaresolverr:8191/v1",
    sessionName: "extto_persistent",
    apiKey: "defaultkey"
  };

  const overridden = srv.applyEnvOverrides(base, {
    FLARESOLVERR_URL: " http://byparr:8191/v1 ",
    BASE_URL: "https://ext.to/",
    FALLBACK_BASE_URLS: "https://extranet.torrentbay.st/, https://search.extto.com",
    PUBLIC_URL: "http://192.168.1.50:8998/",
    SESSION_NAME: " custom_session ",
    API_KEY: " env_api_key ",
    TRY_DIRECT_FIRST: "true",
    STREMIO_ENABLED: "false",
    STREMIO_MAX_STREAMS: "12"
  });

  assert.equal(overridden.flaresolverrUrl, "http://byparr:8191/v1");
  assert.equal(overridden.baseUrl, "https://ext.to");
  assert.deepEqual(overridden.fallbackBaseUrls, ["https://extranet.torrentbay.st", "https://search.extto.com"]);
  assert.equal(overridden.publicUrl, "http://192.168.1.50:8998");
  assert.equal(overridden.sessionName, "custom_session");
  assert.equal(overridden.apiKey, "env_api_key");
  assert.equal(overridden.tryDirectFirst, true);
  assert.equal(overridden.stremioEnabled, false);
  assert.equal(overridden.stremioMaxStreams, 12);

  // Empty env leaves config unchanged
  const unchanged = srv.applyEnvOverrides(base, {});
  assert.deepEqual(unchanged, base);
});

test("magnetEnclosures: MAGNET_ENCLOSURES env override and settings form checkbox", () => {
  for (const [raw, expected] of [["true", true], [" TRUE ", true], ["1", true]]) {
    assert.equal(srv.applyEnvOverrides({ magnetEnclosures: false }, { MAGNET_ENCLOSURES: raw }).magnetEnclosures, expected, raw);
  }
  for (const raw of ["false", "0"]) {
    assert.equal(srv.applyEnvOverrides({ magnetEnclosures: true }, { MAGNET_ENCLOSURES: raw }).magnetEnclosures, false, raw);
  }
  for (const raw of ["yes", "", "  "]) {
    assert.equal(srv.applyEnvOverrides({ magnetEnclosures: true }, { MAGNET_ENCLOSURES: raw }).magnetEnclosures, true, raw);
    assert.equal(srv.applyEnvOverrides({ magnetEnclosures: false }, { MAGNET_ENCLOSURES: raw }).magnetEnclosures, false, raw);
  }

  assert.equal(srv.parseForm("magnetEnclosures=on").magnetEnclosures, true);
  assert.equal(srv.parseForm("").magnetEnclosures, false);
});

test("magnetEnclosures: Web UI checkbox state, /health field and 131 i18n keys per language", async () => {
  for (const code of srv.SUPPORTED_UI_LANGS) {
    const dict = srv.UI_I18N[code];
    assert.equal(Object.keys(dict).length, 131, code);
    assert.ok(dict.magnetEnclosures && dict.magnetEnclosuresHint, code);
  }

  const prev = srv.getConfig().magnetEnclosures;
  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    for (const enabled of [false, true]) {
      srv.setConfigForTest({ magnetEnclosures: enabled });
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const input = html.match(/<input id="magnetEnclosures" type="checkbox" name="magnetEnclosures"[^>]*>/);
      assert.ok(input, "Expected magnetEnclosures checkbox in Web UI");
      assert.equal(input[0].includes("checked"), enabled);
      assert.ok(html.includes('data-i18n="magnetEnclosures"'));
      assert.ok(html.includes('data-i18n="magnetEnclosuresHint"'));

      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert.equal(health.magnetEnclosures, enabled);
    }
  } finally {
    await new Promise((r) => server.close(r));
    srv.setConfigForTest({ magnetEnclosures: prev });
  }
});

test("GET / Web UI: inline <script> parses cleanly, preserves custom baseUrl, and contains RSS URL builder before sticky actions", async () => {
  const vm = require("node:vm");
  const prevBase = srv.getConfig().baseUrl;
  srv.setConfigForTest({ baseUrl: "https://custom-mirror.example.org" });
  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch, "Expected inline <script> in Web UI HTML");
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]), "Inline Web UI script must not have syntax errors");

    const rssIdx = html.indexOf('id="rssFeedUrl"');
    const actionsIdx = html.indexOf('class="actions"');
    assert.ok(rssIdx > 0 && actionsIdx > rssIdx, "RSS builder section must appear above sticky .actions bar");
    assert.ok(html.includes('value="https://custom-mirror.example.org" selected'), "Custom baseUrl must be preserved as selected option");
    assert.ok(html.includes('name="fallbackBaseUrls"'), "Expected fallbackBaseUrls field in Web UI");
    assert.ok(html.includes('name="tryDirectFirst"'), "Expected tryDirectFirst checkbox in Web UI");
    assert.ok(html.includes('name="stremioEnabled"'), "Expected stremioEnabled checkbox in Web UI");
    assert.ok(html.includes('id="stremioManifestUrl"'), "Expected Stremio manifest URL copy line in Web UI");
    assert.ok(html.includes('href="/extto_torznab_proxy.py"'), "Expected qBittorrent plugin download link in Web UI");
  } finally {
    await new Promise((r) => server.close(r));
    srv.setConfigForTest({ baseUrl: prevBase });
  }
});

test("GET /extto_torznab_proxy.py and /qbittorrent-plugin.py redirect: serves working Python 3 plugin with download_torrent", async () => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const execFileAsync = promisify(execFile);
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const prev = { apiKey: srv.getConfig().apiKey, publicUrl: srv.getConfig().publicUrl };
  srv.setConfigForTest({ apiKey: "qbit_test_key_123", publicUrl: "http://192.168.1.99:8998" });

  const server = srv.server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const mockRedirect = http.createServer((req, res) => {
    res.writeHead(302, { Location: "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Demo" });
    res.end();
  });
  await new Promise((r) => mockRedirect.listen(0, "127.0.0.1", r));
  const mockPort = mockRedirect.address().port;

  try {
    // Legacy alias redirects to canonical /extto_torznab_proxy.py for qBittorrent Web-link installs
    const aliasRes = await fetch(`http://127.0.0.1:${port}/qbittorrent-plugin.py`, { redirect: "manual" });
    assert.equal(aliasRes.status, 302);
    assert.equal(aliasRes.headers.get("location"), "/extto_torznab_proxy.py");

    const res = await fetch(`http://127.0.0.1:${port}/extto_torznab_proxy.py`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition") || "", /extto_torznab_proxy\.py/);
    const py = await res.text();
    assert.match(py, /PROXY_URL = "http:\/\/192\.168\.1\.99:8998"/);
    assert.match(py, /API_KEY = "qbit_test_key_123"/);
    assert.match(py, /class extto_torznab_proxy/);
    assert.match(py, /def download_torrent\(self, info\)/);
    assert.match(py, /class _NoRedirectHandler/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "extto_qbit_"));
    const tmpFile = path.join(tmpDir, "extto_torznab_proxy.py");
    fs.writeFileSync(tmpFile, py);
    try {
      await execFileAsync("python3", ["-m", "py_compile", tmpFile]);
      const { stdout } = await execFileAsync("python3", ["-c", `
import sys; sys.path.insert(0, ${JSON.stringify(tmpDir)})
from extto_torznab_proxy import extto_torznab_proxy
extto_torznab_proxy().download_torrent("http://127.0.0.1:${mockPort}/download?id=1&path=/a-1/")
`]);
      const parts = stdout.trim().split(" ");
      assert.equal(parts.length, 2);
      assert.equal(parts[0], "magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Demo");

      // qBittorrent v5.3+ novaprinter rejects unescaped '|' in link/desc_link/engine_url
      assert.match(py, /"link": link\.replace\("\|", "%7C"\)/);
      assert.match(py, /"desc_link": comments\.replace\("\|", "%7C"\)/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => mockRedirect.close(r));
    srv.setConfigForTest(prev);
  }
});
