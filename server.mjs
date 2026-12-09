import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { openWatchlist, WatchlistError } from './watchlist.mjs';
import { dmarketQuoteBatches, MarketError, setSteamRequestInterval, steamListingQuote, steamQuote, steamRateLimited, steamUrl, waitForSteamSlot } from './markets.mjs';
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
const pausedRuns = [];
let startedAt = null;
let completedAt = null;
let stopped = false;
let inventoryLookup = null;
let inventoryRevision = 0;

function marketError(error, fallback) {
  return error.name === 'Error' && 'status' in error ? error.message : fallback;
}

async function refreshDmarket(queue, signal, checked) {
  for await (const { quotes, errors } of dmarketQuoteBatches(queue, signal, { consume: true })) {
    if (signal.aborted) return;
    const at = new Date().toISOString();
    for (const [name, quote] of quotes) {
      dmarket.set(name, { ...quote, currency: 'USD', at });
      dmarketErrors.delete(name);
    }
    for (const [name, error] of errors) dmarketErrors.set(name, error);
    for (const name of quotes.keys()) checked(name);
    for (const name of errors.keys()) checked(name);
  }
}

async function refreshSteam(queue, rowsByName, signal, checked) {
  const now = Date.now();
  for (const [name, retryAt] of iconRetryAt) {
    if (retryAt <= now) iconRetryAt.delete(name);
  }
  const waitForInventory = () => inventoryLookup;
  while (queue.length) {
    try {
      // Choose the next skin after the pacing wait so a click during the wait counts.
      await waitForSteamSlot(waitForInventory, signal);
    } catch (error) {
      if (signal.aborted) break;
      if (error.status !== 429) throw error;
      markSteamLimited(queue);
      break;
    }
    const name = queue.shift();
    const row = rowsByName.get(name);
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
        markSteamLimited([name, ...queue]);
        break;
      }
      steamErrors.set(name, marketError(error, 'Steam returned an unreadable response.'));
    }
    checked(name);

  }
}

function markSteamLimited(rows) {
  for (const name of rows) steamErrors.set(name, 'Steam rate limited this refresh.');
}

const skinChecks = new Map();
const queuedSkins = new Set();

function prioritize(queue, name) {
  const index = queue.indexOf(name);
  if (index > 0) queue.unshift(...queue.splice(index, 1));
}

function finishSkin(row) {
  const failed = [
    steamErrors.has(row.name) && 'Steam',
    dmarketErrors.has(row.name) && 'DMarket',
    row.open > 0 && (targets.quote(row, 0).error || targets.status().issue) && 'DMarket ladder',
  ].filter(Boolean);
  skinChecks.set(row.id, { status: failed.length ? 'error' : 'done',
    message: failed.length ? `Could not refresh: ${failed.join(', ')}` : 'Prices refreshed', at: Date.now() });
}

function requestSkin(row) {
  if (active?.progress.stopping) return false;
  if (skinChecks.get(row.id)?.status === 'pending') return true;
  skinChecks.set(row.id, { status: 'pending', message: 'Waiting for price checks' });
  if (active?.rows.get(row.name)?.id === row.id) {
    active.requested.add(row.name);
    for (const [source, queue] of Object.entries(active.queues)) {
      if (source === 'ladder' && !row.open) continue;
      if (active.remaining[source].has(row.name)) {
        prioritize(queue, row.name);
      } else {
        active.remaining[source].add(row.name);
        queue.unshift(row.name);
      }
    }
    active.startWorkers();
    return true;
  }
  queuedSkins.add(row.id);
  if (!active) startQueuedSkins();
  return true;
}

function startQueuedSkins() {
  if (!queuedSkins.size) return;
  const rows = watchlist.items().filter(row => queuedSkins.has(row.id));
  queuedSkins.clear();
  void refresh(rows).catch(error => console.error('Skin refresh failed:', error.message));
}

function unfinishedQueue(queue, remaining) {
  // A worker removes its in-flight request from the queue before it finishes.
  const waiting = new Set(queue);
  return [...remaining].filter(name => !waiting.has(name)).concat(queue.filter(name => remaining.has(name)));
}

function resumeQueue(source, names, rows, checkpoint) {
  const previous = checkpoint.rows;
  const current = new Map(rows.map(row => [row.name, row]));
  const eligible = new Set(names);
  const sameRow = name => previous.has(name) && previous.get(name).id === current.get(name)?.id;
  const pending = unfinishedQueue(checkpoint.queues[source], checkpoint.remaining[source]);
  return pending.filter(name => eligible.has(name) && sameRow(name)).concat(names.filter(name =>
    !sameRow(name) || (source === 'ladder' && !previous.get(name).open)));
}

async function refresh(selected, checkpoint) {
  const rows = selected ?? watchlist.items();
  if (active || !rows.length) return;
  const names = rows.map(row => row.name);
  const oldest = source => names.toSorted((left, right) =>
    (source.get(left)?.at ?? '').localeCompare(source.get(right)?.at ?? ''));
  const queues = { steam: oldest(steam), dmarket: oldest(dmarket), ladder: targets.orderedNames(rows) };
  if (checkpoint) {
    for (const source of Object.keys(queues)) queues[source] = resumeQueue(source, queues[source], rows, checkpoint);
  }
  const remaining = Object.fromEntries(Object.entries(queues).map(([source, queue]) => [source, new Set(queue)]));
  const countedSteam = new Set(names.filter(name => !remaining.steam.has(name)));
  const controller = new AbortController();
  const { signal } = controller;
  const progress = { total: names.length, completed: names.length - queues.steam.length, single: Boolean(selected), runAt: new Date().toISOString() };
  const job = { controller, progress, queues, remaining, rows: new Map(rows.map(row => [row.name, row])),
    requested: new Set(selected ? names : []) };
  if (!selected) {
    if (!checkpoint) startedAt = progress.runAt;
    stopped = false;
  }
  active = job;
  function checked(source, name) {
    remaining[source].delete(name);
    for (const paused of pausedRuns) {
      if (paused.rows.get(name)?.id === job.rows.get(name)?.id) paused.remaining[source].delete(name);
    }
    if (!signal.aborted && job.requested.has(name) && !Object.values(remaining).some(set => set.has(name))) {
      finishSkin(job.rows.get(name));
      job.requested.delete(name);
    }
  }
  const workers = {
    dmarket: done => refreshDmarket(queues.dmarket, signal, done),
    steam: done => refreshSteam(queues.steam, job.rows, signal, name => {
      countedSteam.add(name);
      progress.completed = countedSteam.size;
      done(name);
    }),
    ladder: done => targets.refresh(rows, signal, queues.ladder, done),
  };
  const running = new Map();
  async function run(source) {
    try {
      await workers[source](name => checked(source, name));
    } catch (error) {
      if (!signal.aborted) {
        const errors = source === 'steam' ? steamErrors : dmarketErrors;
        for (const name of remaining[source]) errors.set(name, 'Price check failed.');
        console.error('Price check failed:', error.message);
      }
    } finally {
      if (!signal.aborted) {
        queues[source].length = 0;
        for (const name of remaining[source]) checked(source, name);
      }
      running.delete(source);
    }
  }
  // A click may add fresh work for a market that has already drained its queue.
  job.startWorkers = () => {
    for (const source of Object.keys(workers)) {
      if (queues[source].length && !running.has(source)) running.set(source, run(source));
    }
  };
  try {
    job.startWorkers();
    while (running.size) await Promise.race(running.values());
  } finally {
    if (active === job) {
      if (!selected) {
        stopped = signal.aborted;
        completedAt = new Date().toISOString();
      }
      if (signal.aborted) {
        if (Object.values(remaining).some(set => set.size)) pausedRuns.push(job);
        for (const [id, check] of skinChecks) {
          if (check.status === 'pending') skinChecks.set(id, { status: 'stopped', message: 'Refresh stopped', at: Date.now() });
        }
        queuedSkins.clear();
      }
      active = null;
      startQueuedSkins();
    }
  }
}

function resetRefresh() {
  pausedRuns.length = 0;
  queuedSkins.clear();
  skinChecks.clear();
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
  for (const [id, check] of skinChecks) {
    if (check.at && now - check.at >= 12_000) skinChecks.delete(id);
  }
  return {
    rows: watchlist.items().map(({ tradeLocks, ...row }) => {
      const lockedQuantity = lockedUnits(activeTradeLocks(tradeLocks, now));
      return { ...row, skinCheck: skinChecks.get(row.id) ?? null, iconPath: localIconPath(row.iconUrl), lockedQuantity, steamUrl: steamUrl(row.name), steam: steam.get(row.name) ?? null,
        dmarket: dmarket.get(row.name) ?? null, steamError: steamErrors.get(row.name) ?? null,
        dmarketError: dmarketErrors.get(row.name) ?? null,
        target: targets.quote(row, lockedQuantity) };
    }),
    steamRateLimited: steamRateLimited(),
    startedAt, completedAt, stopped, pausedAt: pausedRuns.at(-1)?.progress.runAt ?? null, active: active?.progress ?? null, targets: targets.status(),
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
  const skinRefresh = request.url.match(/^\/api\/refresh\/([\da-f-]{36})$/);
  if (request.method === 'POST' && skinRefresh) {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Refresh from the dashboard page.' });
    const row = watchlist.items().find(item => item.id === skinRefresh[1]);
    if (!row) return json(response, 404, { error: 'Skin is no longer tracked.' });
    if (!requestSkin(row)) return json(response, 409, { error: 'Refresh is stopping. Try again shortly.' });
    return json(response, 202, { accepted: true });
  }
  if (request.method === 'DELETE' && request.url === '/api/refresh') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Stop the refresh from the dashboard page.' });
    if (active && request.headers['x-refresh-started-at'] === active.progress.runAt) {
      active.progress.stopping = true;
      active.controller.abort();
    }
    return json(response, 200, { stopping: Boolean(active?.progress.stopping) });
  }
  if (request.method === 'POST' && request.url === '/api/refresh') {
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Refresh from the dashboard page.' });
    if (active) return json(response, 409, { error: 'A refresh is already running.' });
    const checkpoint = pausedRuns.at(-1);
    if ((request.headers['x-continue-refresh'] ?? null) !== (checkpoint?.progress.runAt ?? null)) {
      return json(response, 409, { error: 'Refresh state changed. Reload the current status.' });
    }
    pausedRuns.pop();
    const selected = checkpoint?.progress.single
      ? watchlist.items().filter(row => checkpoint.rows.get(row.name)?.id === row.id)
      : undefined;
    void refresh(selected, checkpoint).catch(error => { console.error('Refresh failed:', error.message); });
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
