import { MarketError, steamFetch, steamUrl } from './markets.mjs';
import { itemIcon, listingData, listingQueries } from './steam-listing.mjs';

const steamCommunity = 'https://steamcommunity.com';
const rustInventory = '252490/2';
const maxPages = 50;

function isSteamId(value) {
  if (!/^\d{17}$/.test(value)) return false;
  const id = BigInt(value);
  return id > 76561197960265728n && id <= 76561202255233023n;
}

export function parseSteamProfile(profile) {
  const input = typeof profile === 'string' ? profile.trim() : '';
  if (isSteamId(input)) return { steamId: input };
  let url;
  try { url = new URL(input); } catch {}
  if (url && /^https?:$/.test(url.protocol) && url.hostname === 'steamcommunity.com' &&
      !url.port && !url.username && !url.password) {
    const match = /^\/(profiles|id)\/([A-Za-z0-9_-]+)(?:\/inventory)?\/?$/.exec(url.pathname);
    if (match?.[1] === 'profiles' && isSteamId(match[2])) return { steamId: match[2] };
    if (match?.[1] === 'id') return { vanity: match[2] };
  }
  throw new MarketError('Enter a SteamID64 or a Steam Community profile link.', 400);
}

async function lookupSteamId(profile, request) {
  const parsed = parseSteamProfile(profile);
  if (parsed.steamId) return parsed.steamId;
  const url = new URL(`/id/${parsed.vanity}/?xml=1`, steamCommunity);
  const response = await request(url);
  const xml = await response.text();
  const steamId = /<steamID64>\s*(\d{17})\s*<\/steamID64>/i.exec(xml)?.[1];
  if (!isSteamId(steamId)) throw new MarketError('Steam could not resolve that profile. Try its SteamID64.', 404);
  return steamId;
}

function numericId(value) {
  return typeof value === 'string' && /^\d+$/.test(value);
}

function descriptionKey(item) {
  const instanceId = item?.instanceid ?? '0';
  if (!numericId(item?.classid) || !numericId(instanceId)) {
    throw new MarketError('Steam returned incomplete inventory item details.', 502);
  }
  return `${item.classid}:${instanceId}`;
}

const marketName = item => typeof item?.market_hash_name === 'string' ? item.market_hash_name.trim() : '';
const isMarketable = item => [1, '1', true].includes(item?.marketable);
const marketClass = item => JSON.stringify([marketName(item), item.classid]);

function releaseTime(value, now) {
  const timestamp = /\[date\](\d{9,11})\[\/date\]/i.exec(value)?.[1];
  if (timestamp) return Number(timestamp) * 1000;
  const text = value.replace(/[()@]/g, ' ').replace(/(\d)([ap]m)\b/gi, '$1 $2').trim();
  const short = /^([a-z]{3,9} \d{1,2}|\d{1,2} [a-z]{3,9})\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?)(?:\s+(?:GMT|UTC))?$/i.exec(text);
  if (short) {
    const year = new Date(now).getUTCFullYear();
    const date = y => Date.parse(`${short[1]} ${y} ${short[2]} GMT`);
    const thisYear = date(year);
    const halfYear = 183 * 86_400_000;
    return thisYear < now - halfYear ? date(year + 1) : thisYear > now + halfYear ? date(year - 1) : thisYear;
  }
  return /\b\d{4}\b/.test(text) ? Date.parse(text) : NaN;
}

function futureRelease(item, now) {
  let marketAt = 0;
  let tradeAt = 0;
  let reliable = true;
  let expired = false;
  for (const lines of [item.owner_descriptions, item.descriptions]) {
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (line?.type === 'usertext' || typeof line?.value !== 'string') continue;
      const text = [line.label, line.value].filter(value => typeof value === 'string' && value.trim()).join(' ').trim();
      const notice = /^(Tradable\s*(?:\/|&|and)\s*Marketable|Marketable|Tradable) After\s*:?\s+(.+)$/i.exec(text);
      if (!notice) continue;
      const at = releaseTime(notice[2], now);
      if (!Number.isFinite(at)) continue;
      if (at <= now) {
        expired = true;
        continue;
      }
      if (!/\[date\]|\b(?:GMT|UTC)\b|Z$|[+-]\d{2}:?\d{2}\b/i.test(notice[2])) reliable = false;
      if (/marketable/i.test(notice[1])) marketAt = Math.max(marketAt, at);
      if (/tradable/i.test(notice[1])) tradeAt = Math.max(tradeAt, at);
    }
  }
  return { marketAt, tradeAt, reliable, expired };
}

async function hasMarketableClass(item, request) {
  try {
    const response = await request(new URL(steamUrl(marketName(item))));
    const html = await response.text();
    const queries = listingQueries(html);
    if (!queries) return 'unverified';
    const listed = listingData(queries, 'description', marketName(item));
    return isMarketable(listed) && listed.classid === item.classid && marketName(listed) === marketName(item);
  } catch (error) {
    if (error?.status === 404) return false;
    return error?.status === 429 ? 'rate-limited' : 'unverified';
  }
}

async function groupInventory(assets, descriptions, request) {
  const now = Date.now();
  const listedClasses = new Set([...descriptions.values()].filter(isMarketable).map(marketClass));
  const confirmedClasses = new Map();
  const eligibility = new Map();
  const groups = new Map();
  const unverifiedNames = new Set();
  let rateLimited = false;

  for (const asset of assets.values()) {
    const key = descriptionKey(asset);
    const item = descriptions.get(key);
    if (!item) throw new MarketError('Steam returned incomplete inventory item details.', 502);
    const name = marketName(item);
    if (!name) continue;
    if (!eligibility.has(key)) {
      const { marketAt, tradeAt, reliable, expired } = futureRelease(item, now);
      const marketable = isMarketable(item);
      const notTradable = [0, '0', false].includes(item.tradable);
      let tradeLocked = Boolean(marketAt || tradeAt || (marketable && notTradable));
      let unverified = !marketable && expired && !marketAt && !tradeAt;
      if (!marketable && !marketAt && !unverified) {
        const hasCooldown = notTradable &&
          Number(item.market_tradable_restriction) > 0 && Number(item.market_marketable_restriction) > 0;
        const classKey = marketClass(item);
        // A cooldown field is only purchase policy. An exact marketable class separately confirms the item type.
        if (hasCooldown || tradeAt) {
          if (listedClasses.has(classKey)) {
            tradeLocked = true;
          } else {
            if (!confirmedClasses.has(classKey)) {
              const result = rateLimited ? 'unverified' : await hasMarketableClass(item, request);
              confirmedClasses.set(classKey, result);
              if (result === 'rate-limited') rateLimited = true;
            }
            const result = confirmedClasses.get(classKey);
            tradeLocked = result === true;
            unverified = result === 'unverified' || result === 'rate-limited';
          }
        }
      }
      const unlockAt = reliable && (marketAt || marketable) && (!notTradable || tradeAt)
        ? Math.max(marketAt, tradeAt) || null
        : null;
      eligibility.set(key, { marketable, tradeLocked, unlockAt, unverified });
    }
    const { marketable, tradeLocked, unlockAt, unverified } = eligibility.get(key);
    if (unverified) unverifiedNames.add(name);
    if (!marketable && !tradeLocked) continue;
    const quantity = numericId(asset.amount) ? Number(asset.amount) : NaN;
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new MarketError('Steam returned an invalid inventory item.', 502);
    }
    const previous = groups.get(name);
    const iconUrl = previous?.iconUrl ?? itemIcon(item);
    const total = (previous?.quantity ?? 0) + quantity;
    if (!Number.isSafeInteger(total)) throw new MarketError('Steam returned an invalid inventory quantity.', 502);
    const lockQuantities = previous?.lockQuantities ?? new Map();
    if (tradeLocked) lockQuantities.set(unlockAt, (lockQuantities.get(unlockAt) ?? 0) + quantity);
    const lockedQuantity = (previous?.lockedQuantity ?? 0) + (tradeLocked ? quantity : 0);
    groups.set(name, { name, quantity: total, marketable: marketable || Boolean(previous?.marketable),
      tradeLocked: lockedQuantity > 0, lockedQuantity, lockQuantities, ...(iconUrl && { iconUrl }) });
  }
  const items = [...groups.values()].map(({ lockQuantities, ...group }) => ({
    ...group,
    tradeLocks: Array.from(lockQuantities, ([unlockAt, quantity]) => ({ quantity, unlockAt })),
    ...(unverifiedNames.has(group.name) && { lockCheckIncomplete: true }),
  })).sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name));
  return { items, unverifiedCount: unverifiedNames.size, rateLimited };
}

async function readInventoryPage(url, request) {
  let page;
  try {
    page = await (await request(url)).json();
  } catch (error) {
    if ([401, 403].includes(error.status)) throw new MarketError('Steam did not make that inventory public.', 403);
    if (error.status === 404) throw new MarketError('Steam could not find that public Rust inventory.', 404);
    if (error instanceof MarketError) throw error;
    throw new MarketError('Steam returned an unreadable inventory.', 502);
  }
  if (![1, true].includes(page?.success)) {
    const detail = typeof page?.Error === 'string' ? page.Error : page?.error;
    if (typeof detail === 'string' && /private|permission|access denied/i.test(detail)) {
      throw new MarketError('Steam did not make that inventory public.', 403);
    }
    throw new MarketError('Steam did not return the Rust inventory for that profile.', 502);
  }
  if (page.total_inventory_count === 0 && page.assets == null && !page.more_items) {
    return { ...page, assets: [], descriptions: [] };
  }
  const descriptions = page.descriptions ?? [];
  if (!Array.isArray(page.assets) || !Array.isArray(descriptions)) {
    throw new MarketError('Steam returned an incomplete inventory page.', 502);
  }
  return { ...page, descriptions };
}

export async function steamInventory(profile, request = steamFetch) {
  const steamId = await lookupSteamId(profile, request);
  const url = new URL(`/inventory/${steamId}/${rustInventory}`, steamCommunity);
  url.search = new URLSearchParams({ l: 'english', count: '2000' });
  const assets = new Map();
  const descriptions = new Map();
  const cursors = new Set();
  for (let index = 0; index < maxPages; index++) {
    const page = await readInventoryPage(url, request);
    for (const item of page.descriptions) descriptions.set(descriptionKey(item), item);
    for (const asset of page.assets) {
      if (!numericId(asset?.assetid)) throw new MarketError('Steam returned an invalid inventory item identifier.', 502);
      assets.set(asset.assetid, asset);
    }
    if (!page.more_items) {
      if (Number.isInteger(page.total_inventory_count) && page.total_inventory_count !== assets.size) {
        throw new MarketError('The inventory changed or was incomplete. Load it again.', 502);
      }
      return { ...await groupInventory(assets, descriptions, request), steamId };
    }
    const cursor = page.last_assetid;
    if (!numericId(cursor) || cursors.has(cursor)) throw new MarketError('Steam returned an invalid inventory page cursor.', 502);
    cursors.add(cursor);
    url.searchParams.set('start_assetid', cursor);
  }
  throw new MarketError('Steam returned too many inventory pages to import safely.', 502);
}
