const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const srv = require("../server.js");

test("normalizeImdbId: normalizes tt-prefixed, unprefixed, and short IMDb IDs to tt + 7+ digits", () => {
  assert.equal(srv.normalizeImdbId("tt1533395"), "tt1533395");
  assert.equal(srv.normalizeImdbId("1533395"), "tt1533395");
  assert.equal(srv.normalizeImdbId("111161"), "tt0111161");
  assert.equal(srv.normalizeImdbId("  TT0111161 "), "tt0111161");
  assert.equal(srv.normalizeImdbId("tt12345678"), "tt12345678");
  assert.equal(srv.normalizeImdbId(""), "");
  assert.equal(srv.normalizeImdbId("0"), "");
  assert.equal(srv.normalizeImdbId("tt0000000"), "");
  assert.equal(srv.normalizeImdbId("invalid"), "");
});

test("buildSearchQuery and buildBrowsePath: handles imdbid with and without q or season/ep without falling back to warm", () => {
  // Movie search by IMDb ID only (no q)
  const movieParams = new URLSearchParams("t=movie&imdbid=1533395");
  const qMovie = srv.buildSearchQuery(movieParams);
  assert.equal(qMovie, "");
  assert.equal(srv.buildBrowsePath(qMovie, "tt1533395"), "/browse/?imdb_id=tt1533395&with_adult=1");

  // TV search by IMDb ID + season + ep (no q)
  const tvParams = new URLSearchParams("t=tvsearch&imdbid=tt1533395&season=1&ep=2");
  const qTv = srv.buildSearchQuery(tvParams);
  assert.equal(qTv, "S01E02");
  assert.equal(srv.buildBrowsePath(qTv, "tt1533395"), "/browse/?q=S01E02&imdb_id=tt1533395&with_adult=1");

  // Standard empty search (RSS Sync) routes to latest uploads instead of q=warm
  const rssParams = new URLSearchParams("t=search");
  const rssInput = srv.extractSearchInputs(rssParams);
  assert.equal(rssInput.q, "");
  assert.equal(rssInput.isRssSync, true);
  assert.equal(srv.buildBrowsePath(rssInput.q, "", rssInput.filters), "/browse/?age=0&sort=age&order=desc&with_adult=1");

  // Direct warm path used by doWarm() still queries q=warm
  assert.equal(srv.buildBrowsePath("warm", ""), "/browse/?q=warm&with_adult=1");
});

test("buildSearchQuery: respects stripSeasonFromSearch=false", () => {
  const prev = srv.getConfig().stripSeasonFromSearch;
  try {
    srv.setConfigForTest({ stripSeasonFromSearch: false });
    const params = new URLSearchParams("t=tvsearch&q=Show+Season+2+Ep+4");
    const q = srv.buildSearchQuery(params);
    assert.equal(q, "Show Season 2 Ep 4");

    srv.setConfigForTest({ stripSeasonFromSearch: true });
    const qNorm = srv.buildSearchQuery(params);
    assert.equal(qNorm, "Show S02E04");
  } finally {
    srv.setConfigForTest({ stripSeasonFromSearch: prev });
  }
});

test("buildSearchQuery: upgrades season-only token in q to SxxExx when season and ep params are provided", () => {
  const params = new URLSearchParams("t=tvsearch&q=Show+Season+2&season=2&ep=4");
  assert.equal(srv.buildSearchQuery(params), "Show S02E04");

  const prev = srv.getConfig().stripSeasonFromSearch;
  try {
    srv.setConfigForTest({ stripSeasonFromSearch: false });
    assert.equal(srv.buildSearchQuery(params), "Show Season 2 S02E04");
  } finally {
    srv.setConfigForTest({ stripSeasonFromSearch: prev });
  }
});

test("buildSearchQuery: formats Sonarr daily episode season=YYYY and ep=MM/DD into YYYY.MM.DD", () => {
  const dailyParams = new URLSearchParams("t=tvsearch&q=The+Daily+Show&season=2026&ep=11/18");
  assert.equal(srv.buildSearchQuery(dailyParams), "The Daily Show 2026.11.18");

  const dailyImdbParams = new URLSearchParams("t=tvsearch&imdbid=tt0115147&season=2026&ep=03/05");
  assert.equal(srv.buildSearchQuery(dailyImdbParams), "2026.03.05");
});

test("extractSearchInputs: extracts IMDb ID from Prowlarr {ImdbId:...} or tt-prefixed q tokens without misclassifying numeric titles", () => {
  // Prowlarr {ImdbId:tt...} token in q
  const p1 = srv.extractSearchInputs(new URLSearchParams("t=search&q=%7BImdbId%3Att0903747%7D"));
  assert.equal(p1.imdbId, "tt0903747");
  assert.equal(p1.rawQ, "");
  assert.equal(p1.q, "");

  // Prowlarr {ImdbId:digits} with episode token in q
  const p2 = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&q=%7BImdbId%3A903747%7D+Season+1+Ep+2"));
  assert.equal(p2.imdbId, "tt0903747");
  assert.equal(p2.q, "S01E02");

  // Raw tt1234567 in q + season/ep params
  const p3 = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&q=tt0903747&season=1&ep=3"));
  assert.equal(p3.imdbId, "tt0903747");
  assert.equal(p3.rawQ, "");
  assert.equal(p3.q, "S01E03");

  // Numeric movie/show titles like "90210" or "1917" must NOT be mistaken for IMDb IDs
  const p4 = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&q=90210&season=1"));
  assert.equal(p4.imdbId, "");
  assert.equal(p4.rawQ, "90210");
  assert.equal(p4.q, "90210 S01");

  const p5 = srv.extractSearchInputs(new URLSearchParams("t=movie&q=1917"));
  assert.equal(p5.imdbId, "");
  assert.equal(p5.rawQ, "1917");
  assert.equal(p5.q, "1917");
});

test("extractBrowseFilters and buildBrowsePath: supports user_nick, sort, order, age, ext_cat, sub_cat, page, and with_adult without requiring q", () => {
  // 1. Keywordless uploader + sort + order query (Issue #5 example)
  const p1 = new URLSearchParams("t=search&user_nick=PSA&sort=age&order=desc");
  const in1 = srv.extractSearchInputs(p1);
  assert.equal(in1.q, "");
  assert.equal(in1.filters.userNick, "PSA");
  assert.equal(in1.filters.sort, "age");
  assert.equal(in1.filters.order, "desc");
  assert.equal(
    srv.buildBrowsePath(in1.q, in1.imdbId, in1.filters),
    "/browse/?user_nick=PSA&sort=age&order=desc&with_adult=1"
  );

  // 2. Sort aliases (seeders -> seed) + age + ext_cat + sub_cat + page + with_adult override
  const p2 = new URLSearchParams("t=search&uploader=QxR&sort=seeders&order=asc&age=0&ext_cat=2&sub_cat=72&page=2&with_adult=0");
  const in2 = srv.extractSearchInputs(p2);
  assert.equal(in2.q, "");
  assert.equal(
    srv.buildBrowsePath(in2.q, in2.imdbId, in2.filters),
    "/browse/?user_nick=QxR&cat=2&sub_cat=72&age=0&sort=seed&order=asc&page=2&with_adult=0"
  );

  // 3. Combined keyword + uploader + sort
  const p3 = new URLSearchParams("t=tvsearch&q=Breaking+Bad&season=1&user_nick=MeGusta&sort=size&order=desc");
  const in3 = srv.extractSearchInputs(p3);
  assert.equal(in3.q, "Breaking Bad S01");
  assert.equal(
    srv.buildBrowsePath(in3.q, in3.imdbId, in3.filters),
    "/browse/?q=Breaking+Bad+S01&user_nick=MeGusta&sort=size&order=desc&with_adult=1"
  );

  // 4. Invalid filter values are ignored and empty query falls back to RSS Sync latest uploads
  const p4 = new URLSearchParams("t=search&sort=invalid_field&order=sideways&age=99&page=0");
  const in4 = srv.extractSearchInputs(p4);
  assert.equal(in4.isRssSync, true);
  assert.equal(in4.q, "");
  assert.equal(
    srv.buildBrowsePath(in4.q, in4.imdbId, in4.filters),
    "/browse/?age=0&sort=age&order=desc&with_adult=1"
  );
});

test("extractSearchInputs and buildBrowsePath: routes Sonarr/Radarr/Prowlarr RSS Sync to latest uploads instead of q=warm", () => {
  // Radarr RSS Sync (Movies only)
  const radarr = srv.extractSearchInputs(new URLSearchParams("t=movie&cat=2000&extended=1&offset=0&limit=100"));
  assert.equal(radarr.isRssSync, true);
  assert.equal(srv.buildBrowsePath(radarr.q, radarr.imdbId, radarr.filters), "/browse/?cat=1&sort=age&order=desc&with_adult=1");

  // Sonarr TV RSS Sync (TV only)
  const sonarrTv = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&cat=5000&extended=1"));
  assert.equal(sonarrTv.isRssSync, true);
  assert.equal(srv.buildBrowsePath(sonarrTv.q, sonarrTv.imdbId, sonarrTv.filters), "/browse/?cat=2&sort=age&order=desc&with_adult=1");

  // Sonarr Anime RSS Sync (Anime only)
  const sonarrAnime = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&cat=5070&extended=1"));
  assert.equal(sonarrAnime.isRssSync, true);
  assert.equal(srv.buildBrowsePath(sonarrAnime.q, sonarrAnime.imdbId, sonarrAnime.filters), "/browse/?cat=7&sort=age&order=desc&with_adult=1");

  // Sonarr TV + Anime RSS Sync (multi-cat -> age=0 latest 24h)
  const sonarrBoth = srv.extractSearchInputs(new URLSearchParams("t=tvsearch&cat=5000,5070&extended=1"));
  assert.equal(sonarrBoth.isRssSync, true);
  assert.equal(srv.buildBrowsePath(sonarrBoth.q, sonarrBoth.imdbId, sonarrBoth.filters), "/browse/?age=0&sort=age&order=desc&with_adult=1");

  // Prowlarr multi-category RSS Sync
  const prowlarr = srv.extractSearchInputs(new URLSearchParams("t=search&cat=2000,5000,5070&extended=1"));
  assert.equal(prowlarr.isRssSync, true);
  assert.equal(srv.buildBrowsePath(prowlarr.q, prowlarr.imdbId, prowlarr.filters), "/browse/?age=0&sort=age&order=desc&with_adult=1");

  // Unsupported external ID only must NOT trigger RSS Sync
  const tmdbOnly = srv.extractSearchInputs(new URLSearchParams("t=movie&tmdbid=12345"));
  assert.equal(tmdbOnly.unsupportedIdOnly, true);
  assert.equal(tmdbOnly.isRssSync, false);

  // Disabled {ImdbId:...} brace token must NOT fall into RSS Sync
  const prevImdb = srv.getConfig().enableImdbSearch;
  try {
    srv.setConfigForTest({ enableImdbSearch: false });
    const braceDisabled = srv.extractSearchInputs(new URLSearchParams("t=movie&q={ImdbId:tt0903747}"));
    assert.equal(braceDisabled.unsupportedIdOnly, true);
    assert.equal(braceDisabled.isRssSync, false);
  } finally {
    srv.setConfigForTest({ enableImdbSearch: prevImdb });
  }

  // sort without order defaults order to desc, and with_adult counts as a filter
  const sortOnly = srv.extractBrowseFilters(new URLSearchParams("t=search&sort=seed"));
  assert.equal(sortOnly.order, "desc");
  const adultOnly = srv.extractBrowseFilters(new URLSearchParams("t=search&with_adult=0"));
  assert.equal(adultOnly.hasFilters, true);
});
