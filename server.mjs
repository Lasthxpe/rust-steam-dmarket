import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { openWatchlist, WatchlistError } from './watchlist.mjs';
import { dmarketQuoteBatches, MarketError, setSteamRequestInterval, steamListingQuote, steamQuote, steamRateLimited, steamUrl } from './markets.mjs';
import { steamInventory } from './steam-inventory.mjs';
import { createTargetTracker } from './target-tracker.mjs';
import { activeTradeLocks, lockedUnits } from './trade-locks.mjs';
import { createIconCache } from './icon-cache.mjs';
import { createVolumeLookup } from './scmm-volume.mjs';
import { localIconPath, steamIconUrl } from './steam-listing.mjs';

const args = process.argv.slice(2);
const dataPath = resolve(process.env.RUST_WATCHLIST_PATH ?? join(homedir(), '.rust-skin-dashboard', 'watchlist.json'));
const watchlist = await openWatchlist(dataPath);
setSteamRequestInterval(watchlist.steamRequestInterval());
const port = Number(process.env.RUST_DASHBOARD_PORT ?? 4180);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a valid RUST_DASHBOARD_PORT.');
const host = '127.0.0.1';
const origin = `http://${host}:${port}`;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/highlight-watch.mjs', ['highlight-watch.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/favicon.ico', ['art/favicon.ico', 'image/vnd.microsoft.icon']],
  ['/art/tracker-logo.png', ['art/tracker-logo.png', 'image/png']],
  ['/art/market-crate.webp', ['art/market-crate.webp', 'image/webp']],
]);
const steam = new Map();
const getIcon = createIconCache();
const salesVolume = createVolumeLookup('DMarket');
const steamVolume = createVolumeLookup('SteamCommunityMarket');
const iconRetryAt = new Map();
const dmarket = new Map();
const steamErrors = new Map();
const dmarketErrors = new Map();
const targets = createTargetTracker();
let active = null;
let startedAt = null;
let completedAt = null;
let stopped = false;
let inventoryLookup = null;
let inventoryRevision = 0;

function marketError(error, fallback) {
  return error.name === 'Error' && 'status' in error ? error.message : fallback;
}

async function refreshDmarket(names, signal) {
  const queue = names.toSorted((left, right) =>
    (dmarket.get(left)?.at ?? '').localeCompare(dmarket.get(right)?.at ?? ''));
  for await (const { quotes, errors } of dmarketQuoteBatches(queue, signal)) {
    if (signal.aborted) return;
    const at = new Date().toISOString();
    for (const [name, quote] of quotes) {
      dmarket.set(name, { ...quote, currency: 'USD', at });
      dmarketErrors.delete(name);
    }
    for (const [name, error] of errors) dmarketErrors.set(name, error);
  }
}

async function refreshSteam(rows, signal, progress) {
  const now = Date.now();
  for (const [name, retryAt] of iconRetryAt) {
    if (retryAt <= now) iconRetryAt.delete(name);
  }
  const queue = rows.toSorted((left, right) =>
    (steam.get(left.name)?.at ?? '').localeCompare(steam.get(right.name)?.at ?? ''));
  const waitForInventory = () => inventoryLookup;
  for (const [index, row] of queue.entries()) {
    const { name } = row;
    if (signal.aborted) break;
    if (steamRateLimited()) {
      markSteamLimited(queue.slice(index));
      break;
    }
    try {
      let listing;
      if (!row.iconUrl && !iconRetryAt.has(name)) {
        listing = await steamListingQuote(name, waitForInventory, signal);
        if (signal.aborted) break;
        if (listing.iconUrl) {
          await watchlist.saveIcon(row.id, name, listing.iconUrl).catch(() => {
            console.error('Could not save a Steam thumbnail to the watchlist.');
          });
        } else {
          const retryMinutes = listing.quote ? 24 * 60 : 15;
          iconRetryAt.set(name, Date.now() + retryMinutes * 60_000);
        }
      }
      const quote = await steamQuote(name, waitForInventory, signal, listing?.quote);
      if (signal.aborted) break;
      steam.set(name, quote);
      steamErrors.delete(name);
    } catch (error) {
      if (signal.aborted) break;
      if (error.status === 429) {
        markSteamLimited(queue.slice(index));
        break;
      }
      steamErrors.set(name, marketError(error, 'Steam returned an unreadable response.'));
    }
    progress.completed += 1;
  }
}

function markSteamLimited(rows) {
  for (const row of rows) steamErrors.set(row.name, 'Steam rate limited this refresh.');
}

async function refresh() {
  const rows = watchlist.items();
  if (active || !rows.length) return;
  const names = rows.map(row => row.name);
  const controller = new AbortController();
  const { signal } = controller;
  const progress = { total: names.length, completed: 0 };
  const job = { controller, progress };
  startedAt = new Date().toISOString();
  stopped = false;
  active = job;
  try {
    const results = await Promise.allSettled([
      refreshDmarket(names, signal), refreshSteam(rows, signal, progress), targets.refresh(rows, signal),
    ]);
    const failure = results.find(result => result.status === 'rejected');
    if (failure && !signal.aborted) throw failure.reason;
  } finally {
    if (active === job) {
      stopped = signal.aborted;
      completedAt = new Date().toISOString();
      active = null;
    }
  }
}

function resetRefresh() {
  active?.controller.abort();
  active = null;
  startedAt = null;
  completedAt = null;
  stopped = false;
  steam.clear();
  iconRetryAt.clear();
  steamErrors.clear();
  dmarket.clear();
  dmarketErrors.clear();
  targets.reset();
}

function snapshot() {
  const now = Date.now();
  return {
    rows: watchlist.items().map(({ tradeLocks, ...row }) => {
      const lockedQuantity = lockedUnits(activeTradeLocks(tradeLocks, now));
      return { ...row, iconPath: localIconPath(row.iconUrl), lockedQuantity, steamUrl: steamUrl(row.name), steam: steam.get(row.name) ?? null,
        dmarket: dmarket.get(row.name) ?? null, steamError: steamErrors.get(row.name) ?? null,
        dmarketError: dmarketErrors.get(row.name) ?? null,
        target: targets.quote(row, lockedQuantity) };
    }),
    steamRateLimited: steamRateLimited(),
    startedAt, completedAt, stopped, active: active?.progress ?? null, targets: targets.status(),
    steamRequestIntervalMs: watchlist.steamRequestInterval(),
    steamAccount: watchlist.steamAccount(),
    preferences: watchlist.preferences(),
  };
}

function json(response, status, result) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(result));
}

async function readJson(request, maxBytes = 4096) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new WatchlistError('Use a JSON request body.', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  }
  if (size > maxBytes) throw new WatchlistError('Request is too large.', 413);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new WatchlistError('Could not read the watchlist request.', 400);
  }
}

async function updateWatchlist(request, response, id) {
  if (request.headers.origin !== origin) return json(response, 403, { error: 'Edit the watchlist from the dashboard page.' });
  try {
    if (request.method === 'DELETE') {
      if (id === null) {
        inventoryRevision++;
        await watchlist.reset();
        resetRefresh();
      } else {
        await watchlist.remove(id);
      }
      response.writeHead(204).end();
      return;
    }
    const input = await readJson(request);
    const item = id ? await watchlist.update(id, input) : await watchlist.add(input);
    return json(response, id ? 200 : 201, item);
  } catch (error) {
    if (error instanceof WatchlistError) return json(response, error.status, { error: error.message });
    return json(response, 500, { error: 'Could not save the local watchlist.' });
  }
}

async function updateSettings(request, response) {
  if (request.headers.origin !== origin) return json(response, 403, { error: 'Edit settings from the dashboard page.' });
  try {
    const input = await readJson(request);
    const keys = Object.keys(input ?? {});
    if (keys.length !== 1) throw new WatchlistError('Choose one settings update.', 400);
    const [key] = keys;
    if (key === 'preferences' || key === 'initialPreferences') {
      const preferences = await watchlist.setPreferences(input[key], { onlyMissing: key === 'initialPreferences' });
      if (!preferences.showSalesVolume) salesVolume.clear();
      if (!preferences.showSteamVolume) steamVolume.clear();
      return json(response, 200, { preferences });
    }
    if (key !== 'steamRequestIntervalMs') throw new WatchlistError('Unknown dashboard setting.', 400);
    const steamRequestIntervalMs = await watchlist.setSteamRequestInterval(input.steamRequestIntervalMs);
    setSteamRequestInterval(steamRequestIntervalMs);
    return json(response, 200, { steamRequestIntervalMs });
  } catch (error) {
    if (error instanceof WatchlistError) return json(response, error.status, { error: error.message });
    return json(response, 500, { error: 'Could not save settings.' });
  }
}

async function previewInventory(request, response) {
  try {
    const input = await readJson(request);
    const syncing = request.url === '/api/watchlist/sync-inventory';
    const revision = inventoryRevision;
    const profile = syncing ? input?.profile ?? watchlist.steamAccount() : input?.profile;
    if (syncing && !profile) return json(response, 400, { error: 'Save a Steam account first.' });
    if (inventoryLookup) return json(response, 409, { error: 'A Steam inventory lookup is already running.' });
    const lookup = steamInventory(profile).then(async inventory => {
      if (!syncing) return inventory;
      if (revision !== inventoryRevision) throw new WatchlistError('The watchlist changed. Refresh inventory again.', 409);
      return watchlist.syncInventory(inventory);
    }).finally(() => { inventoryLookup = null; });
    // A failed inventory lookup should still let price requests resume.
    inventoryLookup = lookup.catch(() => {});
    const result = await lookup;
    if (syncing) return json(response, 200, result);
    const { items, unverifiedCount, rateLimited } = result;
    const tracked = new Set(watchlist.items().map(row => row.name));
    return json(response, 200, {
      items: items.map(item => ({ ...item, iconPath: localIconPath(item.iconUrl), tracked: tracked.has(item.name) })),
      unverifiedCount, rateLimited,
    });
  } catch (error) {
    if (error instanceof WatchlistError || error instanceof MarketError) {
      return json(response, error.status ?? 502, { error: error.message });
    }
    return json(response, 502, { error: 'Could not read the public Steam inventory.' });
  }
}

async function saveInventory(request, response) {
  const updatingLocks = request.method === 'PATCH';
  try {
    const input = await readJson(request, 2 * 1024 * 1024);
    const result = updatingLocks
      ? await watchlist.updateTradeLocks(input?.items)
      : await watchlist.import(input?.items);
    return json(response, 200, result);
  } catch (error) {
    if (error instanceof WatchlistError) return json(response, error.status, { error: error.message });
    return json(response, 500, { error: updatingLocks ? 'Could not update trade locks.' : 'Could not save the imported skins.' });
  }
}

async function serveIcon(key, response) {
  const source = steamIconUrl(key);
  if (!source) return json(response, 404, { error: 'Unknown skin icon.' });
  try {
    const { bytes, type } = await getIcon(source);
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' });
    response.end(bytes);
  } catch (error) {
    if (error.code) console.warn('Skin icon cache:', error.code);
    json(response, 502, { error: 'Could not load the skin icon.' });
  }
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader('Referrer-Policy', 'no-referrer');
  if (request.headers.host !== `${host}:${port}`) return json(response, 403, { error: 'Open the printed dashboard address.' });
  if (request.method === 'GET' && request.url === '/api/dashboard') return json(response, 200, snapshot());
  if (request.method === 'GET' && request.url.startsWith('/api/sales-volume/')) {
    const preferences = watchlist.preferences();
    const url = new URL(request.url, origin);
    const market = url.searchParams.get('market') ?? 'dmarket';
    if (market !== 'steam' && market !== 'dmarket') return json(response, 400, { error: 'Unknown volume market.' });
    const enabled = market === 'steam' ? preferences.showSteamVolume : preferences.showSalesVolume;
    if (!enabled) return json(response, 403, { error: 'Sales volume is switched off.' });
    const row = watchlist.items().find(item => item.id === url.pathname.slice('/api/sales-volume/'.length));
    if (!row) return json(response, 404, { error: 'Skin is no longer tracked.' });
    const period = preferences.salesVolumePeriod ?? '7d';
    try {
      return json(response, 200, { period, sales: await (market === 'steam' ? steamVolume : salesVolume).get(row.name, period) });
    } catch {
      return json(response, 502, { error: 'SCMM sales volume is unavailable.' });
    }
  }
  if (request.method === 'GET' && request.url.startsWith('/skin-icons/')) {
    return serveIcon(request.url.slice('/skin-icons/'.length), response);
  }
  if (request.method === 'PATCH' && request.url === '/api/settings') return updateSettings(request, response);
  if (request.method === 'DELETE' && request.url === '/api/steam-account') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Manage the account from the dashboard page.' });
    inventoryRevision++;
    try { await watchlist.forgetAccount(); }
    catch { return json(response, 500, { error: 'Could not forget the saved account.' }); }
    return json(response, 200, {});
  }
  if (request.method === 'POST' && ['/api/steam-inventory', '/api/watchlist/sync-inventory', '/api/watchlist/import'].includes(request.url)) {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Import inventory from the dashboard page.' });
    return request.url === '/api/watchlist/import' ? saveInventory(request, response) : previewInventory(request, response);
  }
  if (request.method === 'PATCH' && request.url === '/api/watchlist/trade-locks') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Update trade locks from the dashboard page.' });
    return saveInventory(request, response);
  }
  if (request.url === '/api/watchlist' && ['POST', 'DELETE'].includes(request.method)) {
    return updateWatchlist(request, response, null);
  }
  const watchlistId = request.url?.match(/^\/api\/watchlist\/([\da-f-]{36})$/)?.[1];
  if (watchlistId && ['PATCH', 'DELETE'].includes(request.method)) return updateWatchlist(request, response, watchlistId);
  if (request.method === 'DELETE' && request.url === '/api/refresh') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Stop the refresh from the dashboard page.' });
    if (active && request.headers['x-refresh-started-at'] === startedAt) {
      active.progress.stopping = true;
      active.controller.abort();
    }
    return json(response, 200, { stopping: Boolean(active?.progress.stopping) });
  }
  if (request.method === 'POST' && request.url === '/api/refresh') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Refresh from the dashboard page.' });
    if (active) return json(response, 409, { error: 'A refresh is already running.' });
    void refresh().catch(error => { console.error('Refresh failed:', error.message); });
    return json(response, 202, snapshot());
  }
  const asset = assets.get(request.url);
  if (request.method !== 'GET' || !asset) return json(response, 404, { error: 'Page not found.' });
  try {
    const content = await readFile(new URL(asset[0], import.meta.url));
    response.writeHead(200, { 'Content-Type': asset[1] });
    response.end(content);
  } catch {
    json(response, 500, { error: 'Dashboard file could not be read.' });
  }
});
server.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. If the dashboard is running, open ${origin}.`);
    console.error('To start on a different port, set RUST_DASHBOARD_PORT to an available port.');
  } else {
    console.error(`Could not start the dashboard at ${origin}: ${error.message}`);
  }
  process.exitCode = 1;
});

server.listen(port, host, () => {
  console.log(`Rust Skin Dashboard is ready at ${origin}`);
  if (args.includes('--open')) {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', origin], { windowsHide: true });
  }
  void refresh().catch(error => { console.error('Refresh failed:', error.message); });
});
