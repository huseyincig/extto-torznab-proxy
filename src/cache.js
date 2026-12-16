const searchCache = new Map();
const magnetCache = new Map();
const imdbTitleCache = new Map();
const searchTokenCache = new Map();

function setLimitedCache(map, key, value, maxItems, ttlMs) {
  const now = Date.now();

  const limit = Math.max(1, Number(maxItems) || 1);

  if (!map.has(key) && map.size >= limit) {
    for (const [k, v] of map.entries()) {
      if (now > v.expiresAt) {
        map.delete(k);
      }
    }
  }

  while (!map.has(key) && map.size >= limit) {
    let oldestKey = null;
    let oldestTime = Infinity;

    for (const [k, v] of map.entries()) {
      const t = v.lastHitAt || v.createdAt || 0;
      if (t < oldestTime) {
        oldestTime = t;
        oldestKey = k;
      }
    }

    if (oldestKey === null) break;
    map.delete(oldestKey);
  }

  map.set(key, {
    value,
    createdAt: now,
    lastHitAt: now,
    expiresAt: now + ttlMs,
    hits: 0
  });
}

function getCache(map, key) {
  const item = map.get(key);
  if (!item) return null;

  if (Date.now() > item.expiresAt) {
    map.delete(key);
    return null;
  }

  item.hits++;
  item.lastHitAt = Date.now();

  return item.value;
}

function clearExpiredCache() {
  const now = Date.now();
  let removedSearches = 0;
  let removedMagnets = 0;
  let removedImdbTitles = 0;
  let removedSearchTokens = 0;

  for (const [key, value] of searchCache.entries()) {
    if (now > value.expiresAt) {
      searchCache.delete(key);
      removedSearches++;
    }
  }

  for (const [key, value] of magnetCache.entries()) {
    if (now > value.expiresAt) {
      magnetCache.delete(key);
      removedMagnets++;
    }
  }

  for (const [key, value] of imdbTitleCache.entries()) {
    if (now > value.expiresAt) {
      imdbTitleCache.delete(key);
      removedImdbTitles++;
    }
  }

  for (const [key, value] of searchTokenCache.entries()) {
    if (now > value.expiresAt) {
      searchTokenCache.delete(key);
      removedSearchTokens++;
    }
  }

  return { removedSearches, removedMagnets, removedImdbTitles, removedSearchTokens };
}

function clearAllCaches() {
  const clearedSearches = searchCache.size;
  const clearedMagnets = magnetCache.size;
  const clearedImdbTitles = imdbTitleCache.size;
  const clearedSearchTokens = searchTokenCache.size;
  searchCache.clear();
  magnetCache.clear();
  imdbTitleCache.clear();
  searchTokenCache.clear();
  return { clearedSearches, clearedMagnets, clearedImdbTitles, clearedSearchTokens };
}

module.exports = {
  searchCache,
  magnetCache,
  imdbTitleCache,
  searchTokenCache,
  setLimitedCache,
  getCache,
  clearExpiredCache,
  clearAllCaches
};
