import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

test('row refresh promotes pending checks, shares Steam pacing and preserves the full-refresh deadline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'skin-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = ['First', 'Second', 'Third', 'Fourth', 'Fifth'].map(name => ({
    id: crypto.randomUUID(), name, open: 1, entryPrice: null,
    iconUrl: 'https://community.steamstatic.com/economy/image/Fixture_1/96fx96f',
  }));
  const watchlist = join(dir, 'watchlist.json');
  await writeFile(watchlist, JSON.stringify({ version: 1, rows, steamRequestIntervalMs: 4000 }));
  const mock = join(dir, 'markets.mjs');
  await writeFile(mock, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      const record = (market, names) => appendFileSync(process.env.TEST_LOG, JSON.stringify({ market, names, at: performance.now() }) + '\\n');
      if (url.pathname.endsWith('/orderbook')) {
        record('steam', [JSON.parse(url.searchParams.get('qp'))[1]]);
        return Response.json({ data: { success: false } });
      }
      if (url.pathname.endsWith('/market-depth')) {
        record('ladder', [url.searchParams.get('title')]);
        return Response.json({ orders: [], UpdatedAt: new Date().toISOString() });
      }
      if (url.pathname.endsWith('/aggregated-prices')) {
        record('dmarket', JSON.parse(options.body).filter.titles);
        return Response.json({ aggregatedPrices: [] });
      }
      throw new Error('Unexpected external request');
    };
  `);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const log = join(dir, 'requests');
  const child = spawn(process.execPath, ['--import', pathToFileURL(mock).href, 'server.mjs'], {
    cwd: new URL('.', import.meta.url), env: { ...process.env, RUST_WATCHLIST_PATH: watchlist,
      RUST_DASHBOARD_PORT: String(port), TEST_LOG: log }, stdio: 'ignore',
  });
  try {
    async function until(condition) {
      const end = Date.now() + 32_000;
      while (Date.now() < end) {
        if (child.exitCode !== null) assert.fail('Dashboard exited');
        const response = await fetch(origin + '/api/dashboard').catch(() => null);
        if (response?.ok) {
          const state = await response.json();
          if (condition(state)) return state;
        }
        await delay(30);
      }
      assert.fail('Timed out waiting for dashboard state');
    }
    const last = rows[2];
    async function refreshRow(row = last) {
      const response = await fetch(origin + '/api/refresh/' + row.id, { method: 'POST', headers: { origin } });
      assert.equal(response.status, 202);
    }
    const running = await until(state => state.active?.completed === 1);
    await refreshRow();
    const stop = await fetch(origin + '/api/refresh', { method: 'DELETE',
      headers: { origin, 'X-Refresh-Started-At': running.active.runAt } });
    assert.equal(stop.status, 200);
    const paused = await until(state => !state.active && state.pausedAt);
    const resume = await fetch(origin + '/api/refresh', { method: 'POST',
      headers: { origin, 'X-Continue-Refresh': paused.pausedAt } });
    assert.equal(resume.status, 202);
    const continued = await resume.json();
    assert.equal(continued.active.completed, 1);
    assert.equal(continued.active.total, 5);
    assert.equal(continued.startedAt, running.startedAt);
    await refreshRow();
    await refreshRow();
    await until(state => state.rows[2].skinCheck?.status === 'done');
    const full = await until(state => !state.active);
    assert.equal(full.pausedAt, null);

    await refreshRow();
    const single = await until(state => !state.active && state.rows[2].steam.at !== full.rows[2].steam.at);
    assert.equal(single.completedAt, full.completedAt);
    const events = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const names = market => events.filter(entry => entry.market === market).flatMap(entry => entry.names);
    assert.deepEqual(names('steam'), ['First', 'Third', 'Second', 'Fourth', 'Fifth', 'Third']);
    assert.deepEqual([...new Set(names('ladder'))], ['First', 'Third', 'Second', 'Fourth', 'Fifth']);
    assert.deepEqual(names('dmarket'), ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Third', 'Third', 'Third']);
    await fetch(origin + '/api/refresh', { method: 'POST', headers: { origin } });
    const started = await until(state => state.active?.completed === 1);
    await Promise.all(rows.map(refreshRow));
    const queued = await until(() => true);
    assert.ok(queued.rows.every(row => row.skinCheck?.status === 'pending'));
    const finished = await until(state => !state.active);
    for (const row of finished.rows) {
      const earlier = started.rows.find(item => item.id === row.id);
      assert.ok(row.steam.at > earlier.steam.at);
    }
    const recent = (await readFile(log, 'utf8')).trim().split('\n').slice(events.length).map(line => JSON.parse(line));
    const requests = recent.filter(entry => entry.market === 'steam');
    assert.equal(requests.length, 6); // One automatic request, then five manual checks.
    assert.equal(new Set(requests.slice(1).flatMap(entry => entry.names)).size, 5);
    assert.ok(requests.at(-1).at - requests[1].at >= 15_990);
    const steam = [...events, ...recent].filter(entry => entry.market === 'steam');
    for (let i = 1; i < steam.length; i++) assert.ok(steam[i].at - steam[i - 1].at >= 3990);
  } finally {
    const exited = once(child, 'close');
    child.kill();
    await exited;
  }
});
