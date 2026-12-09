import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_STEAM_REQUEST_INTERVAL_MS, isDashboardPreferences, isSteamRequestInterval } from './settings.mjs';
import { activeTradeLocks, lockedUnits } from './trade-locks.mjs';
import { isItemIconUrl } from './steam-listing.mjs';

const iconFields = url => isItemIconUrl(url) ? { iconUrl: url } : {};

export class WatchlistError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function validate(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 200 || !name.isWellFormed() || /[\x00-\x1F\x7F]/.test(name)) {
    throw new WatchlistError('Enter an exact skin name of 1–200 characters.', 400);
  }
  const open = input.quantity ?? 0;
  if (!Number.isInteger(open) || open < 0 || open > 1_000_000) {
    throw new WatchlistError('Held quantity must be a whole number from 0 to 1,000,000.', 400);
  }
  const entryPrice = input.entryPrice ?? null;
  if (entryPrice !== null && (!Number.isFinite(entryPrice) || entryPrice < 0 || entryPrice > 1_000_000)) {
    throw new WatchlistError('Entry price must be between $0 and $1,000,000.', 400);
  }
  return { name, open, entryPrice };
}

function validateTradeLocks(input, quantity) {
  const locks = input === undefined ? [] : input;
  if (!Array.isArray(locks)) throw new WatchlistError('Invalid trade locks.', 400);
  const validated = locks.map(lock => {
    const { quantity, unlockAt } = lock ?? {};
    if (!Number.isSafeInteger(quantity) || quantity <= 0 ||
        (unlockAt !== null && (!Number.isSafeInteger(unlockAt) || unlockAt <= 0))) {
      throw new WatchlistError('Invalid trade lock quantity or unlock time.', 400);
    }
    return Object.freeze({ quantity, unlockAt });
  });
  if (lockedUnits(validated) > quantity) throw new WatchlistError('Trade locks exceed the inventory quantity.', 400);
  return validated.sort((left, right) => (left.unlockAt ?? Number.MAX_SAFE_INTEGER) -
    (right.unlockAt ?? Number.MAX_SAFE_INTEGER));
}

function takeTradeLocks(locks, quantity) {
  const selected = [];
  for (const lock of locks) {
    if (!quantity) break;
    const count = Math.min(lock.quantity, quantity);
    selected.push(count === lock.quantity ? lock : Object.freeze({ ...lock, quantity: count }));
    quantity -= count;
  }
  return selected;
}

function inventoryTradeLocks(item, minimumQuantity) {
  const quantity = item?.inventoryQuantity ?? minimumQuantity;
  if (!Number.isSafeInteger(quantity) || quantity < minimumQuantity) {
    throw new WatchlistError('Invalid inventory quantity for trade locks.', 400);
  }
  return { quantity, locks: validateTradeLocks(item?.tradeLocks, quantity) };
}

function tradeLocksForImport(inventory, quantity) {
  const locks = activeTradeLocks(inventory.locks);
  const unlocked = inventory.quantity - lockedUnits(locks);
  return takeTradeLocks(locks, Math.max(0, quantity - unlocked));
}

function withTradeLocks(row, locks) {
  return Object.freeze(locks.length ? { ...row, tradeLocks: Object.freeze(locks) } : row);
}

function validatedPreferences(input, referenceTime) {
  if (!isDashboardPreferences(input, referenceTime)) throw new WatchlistError('Invalid dashboard preferences.', 400);
  const result = { ...input };
  if (result.sortOrder) result.sortOrder = Object.freeze({ ...result.sortOrder });
  return Object.freeze(result);
}

async function readWatchlist(path) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data?.version !== 1 || !Array.isArray(data.rows)) throw new Error('Unknown watchlist format');
    const ids = new Set();
    const names = new Set();
    const rows = data.rows.map(row => {
      const item = validate({ name: row?.name, quantity: row?.open, entryPrice: row?.entryPrice });
      if (typeof row.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(row.id) ||
          ids.has(row.id) || names.has(item.name)) throw new Error('Invalid watchlist row');
      ids.add(row.id);
      names.add(item.name);
      return withTradeLocks({ id: row.id, ...item, ...iconFields(row.iconUrl),
        ...(row.inventoryManaged === true && { inventoryManaged: true }) }, validateTradeLocks(row.tradeLocks, item.open));
    });
    const steamRequestIntervalMs = data.steamRequestIntervalMs ?? DEFAULT_STEAM_REQUEST_INTERVAL_MS;
    if (!isSteamRequestInterval(steamRequestIntervalMs)) throw new Error('Invalid Steam request delay');
    // Check stored durations independently of today's date so valid watchlist files cannot age out.
    const preferences = validatedPreferences(data.preferences === undefined ? {} : data.preferences, 0);
    if (data.steamAccount != null && !/^\d{17}$/.test(data.steamAccount)) throw new Error('Invalid saved Steam account');
    return { rows: Object.freeze(rows), steamRequestIntervalMs, preferences, steamAccount: data.steamAccount ?? null };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { rows: Object.freeze([]), steamRequestIntervalMs: DEFAULT_STEAM_REQUEST_INTERVAL_MS, preferences: Object.freeze({}) };
    }
    throw new Error('Could not read the local watchlist. Check the data file before restarting.', { cause: error });
  }
}

async function saveWatchlist(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(temporary, `${JSON.stringify({ version: 1, ...data }, null, 2)}\n`,
      { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function openWatchlist(path) {
  let data = await readWatchlist(path);
  let pending = Promise.resolve();

  function commit(change) {
    const task = pending.then(async () => {
      const [next, result] = change(data);
      if (next !== data) {
        await saveWatchlist(path, next);
        data = next;
      }
      return result;
    });
    pending = task.catch(() => {});
    return task;
  }

  function commitRows(change) {
    return commit(current => {
      const [rows, result] = change(current.rows);
      const next = rows === current.rows ? current : { ...current, rows: Object.freeze(rows) };
      return [next, result];
    });
  }

  function upsert(id, input) {
    const fields = validate(input);
    return commitRows(current => {
      const index = id === null ? -1 : current.findIndex(row => row.id === id);
      if (id !== null && index < 0) throw new WatchlistError('Skin is no longer in the watchlist.', 404);
      if (current.some(row => row.name === fields.name && row.id !== id)) {
        throw new WatchlistError('This skin is already in the watchlist.', 409);
      }
      const previous = current[index];
      // Quantity edits keep any known locks, up to the remaining quantity.
      const locks = previous?.name === fields.name
        ? takeTradeLocks(activeTradeLocks(previous.tradeLocks).reverse(), fields.open).reverse()
        : [];
      const icon = previous?.name === fields.name ? iconFields(previous.iconUrl) : {};
      const item = withTradeLocks({ id: id ?? randomUUID(), ...fields, ...icon,
        ...(previous?.inventoryManaged && previous.name === fields.name && { inventoryManaged: true }) }, locks);
      const next = index < 0 ? [...current, item] : current.with(index, item);
      return [next, item];
    });
  }

  return {
    items: () => data.rows,
    steamAccount: () => data.steamAccount ?? null,
    forgetAccount: () => commit(current => {
      const rows = current.rows.map(({ inventoryManaged, ...row }) => Object.freeze(row));
      return [{ ...current, steamAccount: null, rows: Object.freeze(rows) }];
    }),
    syncInventory: ({ steamId, items, unverifiedCount }) => commit(current => {
      if (!/^\d{17}$/.test(steamId) || !Array.isArray(items)) throw new WatchlistError('Invalid Steam inventory.', 400);
      const found = new Map(items.map(item => [item.name, item]));
      let added = 0, updated = 0;
      function synced(item, previous) {
        const fields = validate({ name: item.name, quantity: item.quantity, entryPrice: previous?.entryPrice });
        return withTradeLocks({ id: previous?.id ?? randomUUID(), ...fields, inventoryManaged: true,
          ...iconFields(item.iconUrl ?? previous?.iconUrl) }, validateTradeLocks(item.tradeLocks, fields.open));
      }
      const rows = current.rows.map(row => {
        const item = found.get(row.name);
        found.delete(row.name);
        if (item?.lockCheckIncomplete) return row;
        if (!item && (!row.inventoryManaged || unverifiedCount || !row.open)) return row;
        const next = synced(item ?? { name: row.name, quantity: 0 }, row);
        if (!isDeepStrictEqual(row, next)) updated++;
        return next;
      });
      for (const item of found.values()) {
        if (item.lockCheckIncomplete) continue;
        rows.push(synced(item));
        added++;
      }
      const result = { added, updated, unverifiedCount, steamId };
      if (!added && !updated && current.steamAccount === steamId) return [current, result];
      return [{ ...current, steamAccount: steamId, rows: Object.freeze(rows) }, result];
    }),
    preferences: () => data.preferences,
    setPreferences: (input, { onlyMissing = false } = {}) => {
      const changes = validatedPreferences(input);
      return commit(current => {
        const previous = current.preferences;
        const preferences = Object.freeze(onlyMissing ? { ...changes, ...previous } : { ...previous, ...changes });
        if (isDeepStrictEqual(previous, preferences)) return [current, previous];
        return [{ ...current, preferences }, preferences];
      });
    },
    steamRequestInterval: () => data.steamRequestIntervalMs,
    setSteamRequestInterval: value => {
      if (!isSteamRequestInterval(value)) throw new WatchlistError('Enter a Steam request delay of at least 4 seconds within the allowed range.', 400);
      return commit(current => [
        value === current.steamRequestIntervalMs ? current : { ...current, steamRequestIntervalMs: value }, value,
      ]);
    },
    add: input => upsert(null, input),
    saveIcon: (id, name, iconUrl) => commitRows(current => {
      const index = current.findIndex(row => row.id === id && row.name === name);
      if (index < 0 || current[index].iconUrl || !isItemIconUrl(iconUrl)) return [current];
      return [current.with(index, Object.freeze({ ...current[index], iconUrl }))];
    }),
    import: input => {
      if (!Array.isArray(input)) throw new WatchlistError('Provide inventory items to add.', 400);
      const items = input.map(item => {
        const fields = validate({ name: item?.name, quantity: item?.quantity, entryPrice: null });
        if (fields.open === 0) throw new WatchlistError('Imported items need a positive quantity.', 400);
        return withTradeLocks({ ...fields, ...iconFields(item.iconUrl) },
          tradeLocksForImport(inventoryTradeLocks(item, fields.open), fields.open));
      });
      return commitRows(current => {
        const known = new Set(current.map(row => row.name));
        const added = [];
        for (const item of items) {
          if (known.has(item.name)) continue;
          known.add(item.name);
          added.push(Object.freeze({ id: randomUUID(), ...item }));
        }
        return [added.length ? [...current, ...added] : current, { added: added.length, skipped: items.length - added.length }];
      });
    },
    updateTradeLocks: input => {
      if (!Array.isArray(input)) throw new WatchlistError('Provide inventory items to update trade locks.', 400);
      const inventory = new Map(input.map(item => {
        if (!Number.isSafeInteger(item?.inventoryQuantity) || !Array.isArray(item.tradeLocks)) {
          throw new WatchlistError('Load the Steam inventory before updating trade locks.', 400);
        }
        return [validate(item).name, inventoryTradeLocks(item, 1)];
      }));
      return commitRows(current => {
        let updated = 0;
        let skipped = 0;
        const rows = current.map(row => {
          const item = inventory.get(row.name);
          if (!item) return row;
          if (!row.open || row.open > item.quantity) {
            skipped += 1;
            return row;
          }
          const { tradeLocks, ...fields } = row;
          updated += 1;
          return withTradeLocks(fields, tradeLocksForImport(item, row.open));
        });
        return [updated ? rows : current, { updated, skipped }];
      });
    },
    update: upsert,
    reset: () => commitRows(current => [current.length ? [] : current]),
    remove: id => commitRows(current => {
      const next = current.filter(row => row.id !== id);
      if (next.length === current.length) throw new WatchlistError('Skin is no longer in the watchlist.', 404);
      return [next];
    }),
  };
}
