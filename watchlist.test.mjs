import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWatchlist } from './watchlist.mjs';
import { activeTradeLocks, lockedUnits } from './trade-locks.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rust-watchlist-test-'));
  t.after(async () => {
    for (const name of await readdir(directory)) await rm(join(directory, name), { force: true });
    await rmdir(directory);
  });
  return join(directory, 'watchlist.json');
}

test('saved inventory sync reconciles holdings, preserves entries and survives restart', async t => {
  const path = await fixture(t);
  let store = await openWatchlist(path);
  const old = await store.add({ name: 'Held', quantity: 5, entryPrice: 2.25 });
  await store.add({ name: 'Manual', quantity: 4 });
  const steamId = '76561198000000000';
  const items = [{ name: 'Held', quantity: 3, tradeLocks: [{ quantity: 1, unlockAt: null }] },
    { name: 'New', quantity: 2, tradeLocks: [] }];
  const sync = (rows, unverifiedCount = 0) => store.syncInventory({ steamId, items: rows, unverifiedCount });
  await sync(items);
  store = await openWatchlist(path);
  assert.equal(store.steamAccount(), steamId);
  assert.equal((await sync(items)).updated, 0);
  assert.equal(store.items().find(r => r.id === old.id).entryPrice, 2.25);
  await sync([{ ...items[0], quantity: 1, lockCheckIncomplete: true }], 1);
  assert.deepEqual(store.items().map(r => r.open), [3, 4, 2]);
  await sync([items[1]]);
  assert.deepEqual(store.items().map(r => r.open), [0, 4, 2]);
  assert.equal(store.items()[0].tradeLocks, undefined);
  await store.forgetAccount();
  store = await openWatchlist(path);
  assert.equal(store.steamAccount(), null);
  assert.deepEqual(store.items().map(r => r.open), [0, 4, 2]);
  assert.ok(store.items().every(row => !row.inventoryManaged));
});

test('watchlist starts empty, serializes saves, and survives restart', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  assert.deepEqual(store.items(), []);
  assert.equal(store.steamRequestInterval(), 5000);
  const [first, second] = await Promise.all([
    store.add({ name: '  Test  Skin A   ', quantity: null, entryPrice: null }),
    store.add({ name: 'Test Skin B', quantity: 3, entryPrice: 0 }),
  ]);
  assert.equal(first.name, 'Test  Skin A');
  assert.equal(first.open, 0);
  assert.equal(first.entryPrice, null);
  assert.equal(second.entryPrice, 0);
  await assert.rejects(store.add({ name: second.name }), { status: 409 });
  assert.throws(() => store.add({ name: '\ud800' }), { status: 400 });
  assert.throws(() => store.add({ name: 'Bad count', quantity: 0.5 }), { status: 400 });
  const updated = await store.update(second.id, { name: 'Renamed', quantity: 2, entryPrice: 1.25 });
  assert.equal(updated.id, second.id);
  await store.remove(first.id);
  assert.deepEqual((await openWatchlist(path)).items(), [updated]);
});

test('invalid saved data is rejected', async t => {
  const path = await fixture(t);
  await writeFile(path, '{"version":2,"rows":[]}');
  await assert.rejects(openWatchlist(path), /Could not read the local watchlist/);
});

test('preferences migrate once per field, merge with concurrent edits, and survive reset and restart', async t => {
  const path = await fixture(t);
  await writeFile(path, '{"version":1,"rows":[]}');
  const store = await openWatchlist(path);
  assert.deepEqual(store.preferences(), {});
  const sortOrder = { column: 'targetSale', ascending: false };
  const changes = {
    autoRefreshEnabled: false, alertsEnabled: true, highlightedOnly: true, highlightPercent: 0, sortOrder,
  };
  const [saved, initialized, item] = await Promise.all([
    store.setPreferences(changes),
    store.setPreferences({ autoRefreshEnabled: true, autoRefreshIntervalMs: 75_000, highlightingEnabled: false }, { onlyMissing: true }),
    store.add({ name: 'Test Skin' }),
    store.setSteamRequestInterval(6000),
  ]);
  assert.deepEqual(saved, changes);
  assert.deepEqual(initialized, { ...changes, autoRefreshIntervalMs: 75_000, highlightingEnabled: false });
  const reopened = await openWatchlist(path);
  assert.deepEqual(reopened.items(), [item]);
  assert.deepEqual(reopened.preferences(), initialized);
  assert.equal(reopened.steamRequestInterval(), 6000);
  const update = { highlightedOnly: false, highlightPercent: 82.5, sortOrder: { column: 'askSpread', ascending: true } };
  await Promise.all([reopened.setPreferences(update), reopened.reset()]);
  const afterReset = await openWatchlist(path);
  assert.deepEqual(afterReset.items(), []);
  assert.deepEqual(afterReset.preferences(), { ...initialized, ...update });
  assert.equal(afterReset.steamRequestInterval(), 6000);
});

test('invalid preferences are rejected as a unit and invalid saved values are detected', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  await store.setPreferences({ alertsEnabled: false });
  for (const invalid of [
    null, [], { other: 'x' }, { alertsEnabled: 'true' }, { autoRefreshIntervalMs: 59_999 },
    { autoRefreshIntervalMs: Number.MAX_SAFE_INTEGER }, { highlightPercent: -1 }, { highlightPercent: Infinity },
    { sortOrder: { column: 'different', ascending: true } }, { sortOrder: { column: 'usd' } },
    { sortOrder: { column: 'ask', ascending: false, extra: true } }, { alertsEnabled: true, highlightedOnly: 1 },
    JSON.parse('{"__proto__":true}'),
  ]) {
    assert.throws(() => store.setPreferences(invalid), { status: 400 });
  }
  assert.deepEqual((await openWatchlist(path)).preferences(), { alertsEnabled: false });
  // A duration accepted in the past must never make the rest of the watchlist unreadable.
  const historical = { autoRefreshIntervalMs: 8_640_000_000_000_000 - Date.now() + 1000 };
  await writeFile(path, JSON.stringify({ version: 1, rows: [], preferences: historical }));
  assert.deepEqual((await openWatchlist(path)).preferences(), historical);
  await writeFile(path, '{"version":1,"rows":[],"preferences":{"highlightPercent":"75"}}');
  await assert.rejects(openWatchlist(path), /Could not read the local watchlist/);
});

test('Steam request delay defaults for older watchlists and persists alongside concurrent edits', async t => {
  const path = await fixture(t);
  await writeFile(path, '{"version":1,"rows":[]}');
  const store = await openWatchlist(path);
  assert.equal(store.steamRequestInterval(), 5000);
  assert.throws(() => store.setSteamRequestInterval(3999), { status: 400 });
  assert.equal(await store.setSteamRequestInterval(4000), 4000);
  const [saved, item] = await Promise.all([
    store.setSteamRequestInterval(6250),
    store.add({ name: 'Test Skin' }),
  ]);
  assert.equal(saved, 6250);
  const reopened = await openWatchlist(path);
  assert.equal(reopened.steamRequestInterval(), 6250);
  assert.deepEqual(reopened.items(), [item]);
});

test('bulk inventory import is atomic and leaves existing holdings and prices intact', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  const existing = await store.add({ name: 'Stored', quantity: 5, entryPrice: 1.29 });
  assert.throws(() => store.import([{ name: 'Valid', quantity: 1 }, { name: '', quantity: 4 }]), { status: 400 });
  assert.deepEqual(store.items(), [existing]);
  const result = await store.import([
    { name: 'Stored', quantity: 100 }, { name: 'New', quantity: 2 }, { name: 'New', quantity: 9 },
  ]);
  assert.deepEqual(result, { added: 1, skipped: 2 });
  const [stored, added] = (await openWatchlist(path)).items();
  assert.deepEqual(stored, existing);
  assert.equal(added.open, 2);
  assert.equal(added.entryPrice, null);
});

test('reset clears all watchlist rows and keeps the saved Steam delay', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  await store.setSteamRequestInterval(6000);
  await Promise.all([
    store.add({ name: 'First skin', quantity: 3, entryPrice: 1.29 }),
    store.add({ name: 'Second skin' }),
    store.reset(),
  ]);
  await store.reset();
  assert.deepEqual(store.items(), []);
  const reopened = await openWatchlist(path);
  assert.deepEqual(reopened.items(), []);
  assert.equal(reopened.steamRequestInterval(), 6000);
});

test('inventory import saves selected trade locks, and rechecking keeps holdings and entry prices', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  const unlockAt = Date.now() + 60_000;
  const tradeLocks = [{ quantity: 2, unlockAt: null }, { quantity: 2, unlockAt }];
  const inventory = { inventoryQuantity: 6, tradeLocks };
  await store.import([
    { ...inventory, name: 'Partial', quantity: 3 },
    { ...inventory, name: 'Full', quantity: 6 },
  ]);
  const [partial, full] = (await openWatchlist(path)).items();
  assert.deepEqual(partial.tradeLocks, [{ quantity: 1, unlockAt }]);
  assert.equal(lockedUnits(activeTradeLocks(full.tradeLocks, unlockAt - 1)), 4);
  assert.equal(lockedUnits(activeTradeLocks(full.tradeLocks, unlockAt)), 2);

  const edited = await store.update(full.id, { name: full.name, quantity: 1, entryPrice: 1.5 });
  assert.deepEqual(edited.tradeLocks, [{ quantity: 1, unlockAt: null }]);
  assert.deepEqual(await store.updateTradeLocks([
    { name: partial.name, inventoryQuantity: 2, tradeLocks: [] },
    { name: full.name, inventoryQuantity: 6, tradeLocks: [] },
  ]), { updated: 1, skipped: 1 });
  assert.deepEqual((await openWatchlist(path)).items(), [
    partial,
    { id: full.id, name: full.name, open: 1, entryPrice: 1.5 },
  ]);
});

test('Steam thumbnails survive import, edits and restart, and late lookups cannot attach to a renamed skin', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  const iconUrl = 'https://community.steamstatic.com/economy/image/Fixture_1/96fx96f';
  await store.import([
    { name: 'Stored', quantity: 1, iconUrl },
    { name: 'Invalid image', quantity: 1, iconUrl: 'https://example.invalid/anything' },
  ]);
  const [stored, invalid] = (await openWatchlist(path)).items();
  assert.equal(stored.iconUrl, iconUrl);
  assert.equal(invalid.iconUrl, undefined);
  const edited = await store.update(stored.id, { name: stored.name, quantity: 2, entryPrice: 3 });
  assert.equal(edited.iconUrl, iconUrl);
  const renamed = await store.update(edited.id, { name: 'Renamed', quantity: 2, entryPrice: 3 });
  await store.saveIcon(renamed.id, stored.name, iconUrl);
  assert.equal(store.items()[0].iconUrl, undefined);
  await store.saveIcon(renamed.id, renamed.name, iconUrl);
  assert.equal((await openWatchlist(path)).items()[0].iconUrl, iconUrl);
  await store.reset();
  await store.saveIcon(renamed.id, renamed.name, iconUrl);
  assert.deepEqual((await openWatchlist(path)).items(), []);
});
