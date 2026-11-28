import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createIconCache } from './icon-cache.mjs';
import { steamIconUrl, localIconPath } from './steam-listing.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X+S8AAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rust-icon-test-'));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('concurrent views share a download and a new cache reads the saved image offline', async t => {
  const directory = await fixture(t);
  const key = 'Test_'.repeat(100);
  const url = steamIconUrl(key);
  assert.equal(localIconPath(url), '/skin-icons/' + key);
  const download = t.mock.fn(async () => new Response(png));
  const cache = createIconCache(directory, download);
  const images = await Promise.all([cache(url), cache(url)]);
  assert.deepEqual(images[0], { type: 'image/png', bytes: png });
  assert.deepEqual(images[1], images[0]);
  assert.equal(download.mock.callCount(), 1);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.png$/);
  assert.deepEqual(await readFile(join(directory, files[0])), png);
  const offline = createIconCache(directory, () => assert.fail('Unexpected download'));
  assert.deepEqual(await offline(url), images[0]);
});

test('bad downloads leave no cache entry and a damaged file can be fetched again', async t => {
  const directory = await fixture(t);
  const url = steamIconUrl('Test-retry');
  const responses = [
    new Response(null, { status: 503 }), new Response('<html>unavailable</html>'),
    new Response(png.subarray(0, -12)), new Response(png), new Response(png),
  ];
  const cache = createIconCache(directory, async () => responses.shift());
  for (let i = 0; i < 3; i++) {
    await assert.rejects(cache(url));
    assert.deepEqual(await readdir(directory), []);
  }
  await cache(url);
  const [name] = await readdir(directory);
  await writeFile(join(directory, name), Buffer.alloc(0));
  assert.deepEqual((await cache(url)).bytes, png);
  assert.deepEqual(await readFile(join(directory, name)), png);
  assert.equal(responses.length, 0);
});
