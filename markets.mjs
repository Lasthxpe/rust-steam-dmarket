import { setTimeout as delay } from 'node:timers/promises';
import { steamCurrency, usdRate } from './currency.mjs';
import { DEFAULT_STEAM_REQUEST_INTERVAL_MS } from './settings.mjs';
import { STEAM_APP, itemIcon, listingData, listingQueries } from './steam-listing.mjs';

const DMARKET_PATH = '/marketplace-api/v1/aggregated-prices';
const TARGET_DEPTH_URL = 'https://api.dmarket.com/order-book/v1/market-depth';
let steamRequestIntervalMs = DEFAULT_STEAM_REQUEST_INTERVAL_MS;
let lastSteamRequestAt = -Infinity;
let intervalChange = new AbortController();
let steamCooldownUntil = 0;

export const steamRateLimited = () => Date.now() < steamCooldownUntil;

export function setSteamRequestInterval(intervalMs) {
  if (steamRequestIntervalMs === intervalMs) return;
  steamRequestIntervalMs = intervalMs;
  intervalChange.abort();
  intervalChange = new AbortController();
}

export const steamUrl = name => `https://steamcommunity.com/market/listings/${STEAM_APP}/${encodeURIComponent(name)}`;

export class MarketError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function marketFetch(url, label, options = {}) {
  const timeout = AbortSignal.timeout(12_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(url, { ...options, redirect: 'error', signal }).catch(() => {
    options.signal?.throwIfAborted();
    throw new MarketError(`${label} could not be reached.`);
  });
  if ([401, 403].includes(response.status) && label === 'DMarket') {
    throw new MarketError('DMarket denied access to its public price feed.', response.status);
  }
  if (response.status === 429) throw new MarketError(`${label} is rate limiting. Wait a few minutes before refreshing.`, 429);
  if (!response.ok) throw new MarketError(`${label} returned HTTP ${response.status}.`, response.status);
  return response;
}

function cents(value) {
  if (typeof value !== 'number' && !/^\d+$/.test(value ?? '')) return null;
  const int = Number(value);
  return Number.isSafeInteger(int) && int > 0 ? int / 100 : null;
}

export function parseSteam(payload, now = new Date()) {
  const result = payload?.data;
  if (result?.success === false) return { ask: null, bid: null, currency: 'USD', at: now.toISOString() };
  const book = result?.data;
  if (result?.success !== true || !Number.isSafeInteger(book?.cSellOrders) || book.cSellOrders < 0 ||
      !Number.isSafeInteger(book?.cBuyOrders) || book.cBuyOrders < 0) {
    throw new MarketError('Steam returned an unrecognized order book.');
  }
  const ask = book.cSellOrders > 0 ? cents(book.amtMinSellOrder) : null;
  const bid = book.cBuyOrders > 0 ? cents(book.amtMaxBuyOrder) : null;
  if ((book.cSellOrders > 0 && ask === null) || (book.cBuyOrders > 0 && bid === null)) {
    throw new MarketError('Steam returned an unrecognized order price.');
  }
  const currency = steamCurrency(book.eCurrency);
  if (!currency && (ask !== null || bid !== null)) {
    throw new MarketError('Steam returned an unrecognized quote currency.');
  }
  return { ask, bid, currency, at: now.toISOString() };
}

async function waitForSharedWork(work, signal) {
  if (!signal) return work;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function waitForSteamSlot(waitForInventory, refreshSignal, reserve = false) {
  // Reserve each request at dispatch, including the first one in a later refresh.
  while (!steamRateLimited()) {
    refreshSignal?.throwIfAborted();
    const inventory = waitForInventory?.();
    if (inventory) {
      await waitForSharedWork(inventory, refreshSignal);
      continue;
    }
    const now = performance.now();
    const remaining = Math.ceil(steamRequestIntervalMs - (now - lastSteamRequestAt));
    if (remaining <= 0) {
      if (reserve) lastSteamRequestAt = now;
      break;
    }
    const pacingSignal = intervalChange.signal;
    const signal = refreshSignal ? AbortSignal.any([refreshSignal, pacingSignal]) : pacingSignal;
    try {
      await delay(remaining, undefined, { signal });
    } catch (error) {
      refreshSignal?.throwIfAborted();
      if (!pacingSignal.aborted) throw error;
    }
  }
  refreshSignal?.throwIfAborted();
  if (steamRateLimited()) throw new MarketError('Steam is rate limiting requests. Try again in a few minutes.', 429);
}

export async function steamFetch(url, options, waitForInventory) {
  await waitForSteamSlot(waitForInventory, options?.signal, true);
  options?.signal?.throwIfAborted();
  try {
    return await marketFetch(url, 'Steam', options);
  } catch (error) {
    if (error.status === 429) steamCooldownUntil = Date.now() + 5 * 60_000;
    throw error;
  }
}

export async function steamListingQuote(name, waitForInventory, signal) {
  let iconUrl;
  try {
    const response = await steamFetch(steamUrl(name), { signal }, waitForInventory);
    const queries = listingQueries(await response.text());
    const item = listingData(queries, 'description', name);
    if (item?.market_hash_name === name && Number(item.appid) === STEAM_APP) iconUrl = itemIcon(item);
    const book = listingData(queries, 'orderbook', name);
    return { iconUrl, quote: parseSteam({ data: { success: true, data: book } }) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error.status === 429) throw error;
    // An unavailable listing or changed page format can still have a working order book.
    return { iconUrl };
  }
}

async function steamOrderBook(name, waitForInventory, signal) {
  const url = new URL('https://steamcommunity.com/market/orderbook');
  url.search = new URLSearchParams({ q: 'Load', qp: JSON.stringify([STEAM_APP, name]) });
  const response = await steamFetch(url, {
    headers: { 'x-valve-request-type': 'queryAction' },
    signal,
  }, waitForInventory);
  return parseSteam(await response.json());
}

export async function steamQuote(name, waitForInventory, signal, listingQuote) {
  const quote = listingQuote ?? await steamOrderBook(name, waitForInventory, signal);
  if (quote.ask === null && quote.bid === null) return { ...quote, currency: 'USD' };
  const { rate, date } = await waitForSharedWork(usdRate(quote.currency), signal).catch(() => {
    signal?.throwIfAborted();
    throw new MarketError(`The ${quote.currency} to USD conversion is unavailable.`);
  });
  return {
    ...quote, ask: quote.ask === null ? null : quote.ask / rate, bid: quote.bid === null ? null : quote.bid / rate,
    currency: 'USD', sourceCurrency: quote.currency, fxDate: date,
  };
}

async function readDmarketBatch(titles, signal) {
  const quotes = new Map(titles.map(name => [name, { ask: null, bid: null }]));
  const errors = new Map();
  let cursor = '';
  const seen = new Set();
  do {
    signal?.throwIfAborted();
    const body = JSON.stringify({ filter: { game: 'rust', titles }, limit: '50', ...(cursor && { cursor }) });
    const response = await marketFetch(`https://api.dmarket.com${DMARKET_PATH}`, 'DMarket', {
      method: 'POST', body, signal,
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    if (!Array.isArray(data?.aggregatedPrices)) {
      throw new MarketError('DMarket returned an unrecognized price response.');
    }
    for (const row of data.aggregatedPrices) {
      if (!quotes.has(row?.title)) continue;
      try {
        quotes.set(row.title, { ask: dmarketPrice(row.offerBestPrice), bid: dmarketPrice(row.orderBestPrice) });
        errors.delete(row.title);
      } catch (error) {
        if (!(error instanceof MarketError)) throw error;
        errors.set(row.title, error.message);
      }
    }
    cursor = data.nextCursor;
    if (cursor != null && typeof cursor !== 'string') throw new MarketError('DMarket returned an invalid page cursor.');
    if (cursor && seen.has(cursor)) throw new MarketError('DMarket repeated a page of results.');
    seen.add(cursor);
  } while (cursor);
  for (const name of errors.keys()) quotes.delete(name);
  return { quotes, errors };
}

export async function* dmarketQuoteBatches(names, signal, { consume = false } = {}) {
  const queue = consume ? names : [...names];
  while (queue.length) {
    const titles = queue.splice(0, 50);
    try {
      const batch = await readDmarketBatch(titles, signal);
      signal?.throwIfAborted();
      yield batch;
    } catch (error) {
      signal?.throwIfAborted();
      const stop = [401, 403, 429].includes(error?.status);
      const affected = stop ? titles.concat(queue.splice(0)) : titles;
      const reason = error instanceof MarketError ? error.message : 'DMarket returned an unreadable price response.';
      yield { quotes: new Map(), errors: new Map(affected.map(name => [name, reason])) };
      if (stop) return;
    }
  }
}

function dmarketPrice(money) {
  if (money == null) return null;
  const amount = nonnegativeInteger(money.Amount);
  if (amount === null) throw new MarketError('DMarket returned an invalid price.');
  if (amount === 0) return null;
  if (money.Currency !== 'USD') throw new MarketError('DMarket returned a price in an unexpected currency.');
  return amount / 100;
}

function nonnegativeInteger(value) {
  if (!/^\d+$/.test(value ?? '')) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) ? result : null;
}

export function parseDmarketTargets(payload) {
  const updatedAt = Date.parse(payload?.UpdatedAt);
  if (!Array.isArray(payload?.orders) || !Number.isFinite(updatedAt)) {
    throw new MarketError('DMarket returned an unreadable target ladder.');
  }
  const levels = new Map();
  let bestPriceCents = null;
  for (const order of payload.orders) {
    const priceCents = nonnegativeInteger(order?.price);
    const quantity = nonnegativeInteger(order?.amount);
    const advanced = nonnegativeInteger(order?.advancedAmount);
    if (!priceCents || quantity === null || advanced === null || advanced > quantity || !Array.isArray(order.attributes)) {
      throw new MarketError('DMarket returned an invalid target level.');
    }
    if (quantity > 0) bestPriceCents = Math.max(bestPriceCents ?? 0, priceCents);
    // Watchlist entries identify skins by title only, so count unrestricted demand.
    if (quantity === advanced) continue;
    const total = (levels.get(priceCents) ?? 0) + quantity - advanced;
    if (!Number.isSafeInteger(total)) throw new MarketError('DMarket returned an invalid target quantity.');
    levels.set(priceCents, total);
  }
  const bids = Array.from(levels, ([priceCents, quantity]) => ({ priceCents, quantity }))
    .sort((left, right) => right.priceCents - left.priceCents);
  return { levels: bids, bid: bestPriceCents === null ? null : bestPriceCents / 100,
    at: new Date(updatedAt).toISOString() };
}

export async function dmarketTargets(name, signal) {
  const url = new URL(TARGET_DEPTH_URL);
  url.search = new URLSearchParams({ title: name, gameId: 'rust' });
  const response = await marketFetch(url, 'DMarket targets', { signal });
  return parseDmarketTargets(await response.json());
}
