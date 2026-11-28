import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DEFAULT_STEAM_REQUEST_INTERVAL_MS, isSteamRequestInterval } from './settings.mjs';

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
      return Object.freeze({ id: row.id, ...item });
    });
    const steamRequestIntervalMs = data.steamRequestIntervalMs ?? DEFAULT_STEAM_REQUEST_INTERVAL_MS;
    if (!isSteamRequestInterval(steamRequestIntervalMs)) throw new Error('Invalid Steam request delay');
    return { rows: Object.freeze(rows), steamRequestIntervalMs };
  } catch (error) {
    if (error.code === 'ENOENT') return { rows: Object.freeze([]), steamRequestIntervalMs: DEFAULT_STEAM_REQUEST_INTERVAL_MS };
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
      const item = Object.freeze({ id: id ?? randomUUID(), ...fields });
      const next = index < 0 ? [...current, item] : current.with(index, item);
      return [next, item];
    });
  }

  return {
    items: () => data.rows,
    steamRequestInterval: () => data.steamRequestIntervalMs,
    setSteamRequestInterval: value => {
      if (!isSteamRequestInterval(value)) throw new WatchlistError('Enter a Steam request delay of at least 4 seconds within the allowed range.', 400);
      return commit(current => [
        value === current.steamRequestIntervalMs ? current : { ...current, steamRequestIntervalMs: value }, value,
      ]);
    },
    add: input => upsert(null, input),
    import: input => {
      if (!Array.isArray(input)) throw new WatchlistError('Provide inventory items to add.', 400);
      const items = input.map(item => {
        const fields = validate({ name: item?.name, quantity: item?.quantity, entryPrice: null });
        if (fields.open === 0) throw new WatchlistError('Imported items need a positive quantity.', 400);
        return fields;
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
    update: upsert,
    remove: id => commitRows(current => {
      const next = current.filter(row => row.id !== id);
      if (next.length === current.length) throw new WatchlistError('Skin is no longer in the watchlist.', 404);
      return [next];
    }),
  };
}
