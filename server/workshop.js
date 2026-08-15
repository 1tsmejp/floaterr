'use strict';

/**
 * Mod discovery. The manager browses; the agent installs.
 *
 * Two public sources, neither needing an API key:
 *   - Steam Workshop: the community browse pages, plus the unauthenticated
 *     ISteamRemoteStorage details endpoint for titles, sizes and previews.
 *   - Thunderstore: the per-community package index (BepInEx games — Valheim,
 *     V Rising, Core Keeper).
 *
 * Both are cached briefly: a mod browser that hammers a third party on every
 * keystroke is a good way to get an IP blocked.
 */

const cache = new Map();

async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return value;
}

// ---------------------------------------------------------------- steam workshop
const SORT = { trend: 'trend', popular: 'totaluniquesubscribers', recent: 'mostrecent', updated: 'lastupdated' };

async function searchWorkshop(appId, { q = '', sort = 'trend', page = 1 } = {}) {
  if (!appId) throw badRequest('this game has no Workshop app-id');
  const key = `ws:${appId}:${q}:${sort}:${page}`;
  return cached(key, 5 * 60 * 1000, async () => {
    const url = new URL('https://steamcommunity.com/workshop/browse/');
    url.searchParams.set('appid', String(appId));
    url.searchParams.set('browsesort', SORT[sort] || 'trend');
    url.searchParams.set('section', 'readytouseitems');
    url.searchParams.set('p', String(page));
    if (q) url.searchParams.set('searchtext', q);

    const res = await fetch(url, {
      headers: { 'User-Agent': 'Floaterr/0.1 (+https://github.com/1tsmejp/floaterr)' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Steam Workshop returned HTTP ${res.status}`);
    const html = await res.text();

    const ids = [...new Set([...html.matchAll(/sharedfile_(\d{6,})/g)].map((m) => m[1]))];
    if (!ids.length) return { items: [], page, note: 'no results' };
    return { items: await workshopDetails(ids), page };
  });
}

/** Public, key-free details endpoint. */
async function workshopDetails(ids) {
  if (!ids.length) return [];
  const body = new URLSearchParams();
  body.set('itemcount', String(ids.length));
  ids.forEach((id, i) => body.set(`publishedfileids[${i}]`, id));

  const res = await fetch('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Steam details API returned HTTP ${res.status}`);
  const json = await res.json();
  return (json.response?.publishedfiledetails || [])
    .filter((d) => d.result === 1)
    .map((d) => ({
      source: 'workshop',
      id: String(d.publishedfileid),
      name: d.title,
      description: (d.description || '').slice(0, 400),
      preview: d.preview_url || null,
      sizeBytes: Number(d.file_size) || 0,
      subscriptions: Number(d.subscriptions) || 0,
      updated: d.time_updated ? new Date(d.time_updated * 1000).toISOString() : null,
      tags: (d.tags || []).map((t) => t.tag),
      url: `https://steamcommunity.com/sharedfiles/filedetails/?id=${d.publishedfileid}`,
    }));
}

// ---------------------------------------------------------------- thunderstore
const TS_COMMUNITY = { valheim: 'valheim', 'v-rising': 'v-rising', 'core-keeper': 'core-keeper' };

async function searchThunderstore(gameId, { q = '', limit = 40 } = {}) {
  const community = TS_COMMUNITY[gameId];
  if (!community) throw badRequest(`no Thunderstore community is mapped for "${gameId}"`);

  const all = await cached(`ts:${community}`, 30 * 60 * 1000, async () => {
    const res = await fetch(`https://thunderstore.io/c/${community}/api/v1/package/`, {
      headers: { 'User-Agent': 'Floaterr/0.1' },
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`Thunderstore returned HTTP ${res.status}`);
    return res.json();
  });

  const needle = q.toLowerCase();
  return all
    .filter((p) => !p.is_deprecated)
    .filter((p) => !needle || p.name.toLowerCase().includes(needle) ||
      (p.versions[0]?.description || '').toLowerCase().includes(needle))
    .sort((a, b) => (b.rating_score || 0) - (a.rating_score || 0))
    .slice(0, limit)
    .map((p) => {
      const v = p.versions[0] || {};
      return {
        source: 'thunderstore',
        id: p.full_name,
        namespace: p.owner,
        name: p.name,
        version: v.version_number,
        description: (v.description || '').slice(0, 400),
        preview: v.icon || null,
        sizeBytes: v.file_size || 0,
        downloads: v.downloads || 0,
        updated: p.date_updated,
        url: p.package_url,
        downloadUrl: v.download_url,
      };
    });
}

/**
 * One search entry point; the game def decides which sources apply.
 * @param {object} def game definition
 */
async function search(def, { platform, q, sort, page }) {
  const platforms = def.mods?.platforms || [];
  const chosen = platform || platforms.find((p) => p === 'workshop' || p === 'thunderstore');
  if (!chosen) return { platform: null, items: [], note: `${def.name} has no browsable mod source` };

  if (chosen === 'workshop') {
    const appId = def.mods.workshopAppId || def.steam.clientAppId;
    const r = await searchWorkshop(appId, { q, sort, page });
    return { platform: 'workshop', ...r };
  }
  if (chosen === 'thunderstore') {
    return { platform: 'thunderstore', items: await searchThunderstore(def.id, { q }) };
  }
  return { platform: chosen, items: [], note: `${chosen} mods are installed by upload, not browsing` };
}

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

module.exports = { search, searchWorkshop, searchThunderstore, workshopDetails };
