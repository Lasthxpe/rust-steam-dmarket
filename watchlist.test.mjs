import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWatchlist } from './watchlist.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rust-watchlist-test-'));
  t.after(async () => {
    for (const name of await readdir(directory)) await rm(join(directory, name), { force: true });
    await rmdir(directory);
  });
  return join(directory, 'watchlist.json');
}

test('watchlist starts empty, serializes saves, and survives restart', async t => {
  const path = await fixture(t);
  const store = await openWatchlist(path);
  assert.deepEqual(store.items(), []);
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
