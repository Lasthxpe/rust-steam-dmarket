import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeLookup } from './scmm-volume.mjs';

const today = Date.parse('2027-01-03T00:00:00Z');
const day = 86_400_000;
const market = 'SteamCommunityMarket';
function history() {
  return Array.from({ length: 34 }, (_, i) => ({
    timestamp: new Date(today - i * day).toISOString(),
    soldCount: i,
    soldWindow: '1d',
  }));
}
const reply = points => ({ ok: true, json: async () => [{ market, points }] });

test('both periods use exact UTC dates, skip the latest complete day, and advance at midnight', async () => {
  let time = today + day - 1;
  let calls = 0;
  const lookup = createVolumeLookup(market, async url => {
    assert.match(url, /Fixture%20Skin\/prices\/history\?period=60d&markets=SteamCommunityMarket$/);
    calls++;
    return reply(history());
  }, () => time);
  const [week, month] = await Promise.all(['7d','30d'].map(p => lookup.get('Fixture Skin', p)));
  assert.equal(calls, 1);
  assert.deepEqual(week, { volume: 35, observedDays: 7, stale: false, through: '2027-01-01' });
  assert.equal(month.observedDays, 30);
  assert.equal(month.volume, 495);
  time++;
  assert.equal((await lookup.get('Fixture Skin', '7d')).volume, 28);
  assert.equal(calls, 2);
});

test('missing days, trailing counts and duplicates cannot inflate coverage; observed zero is valid', async () => {
  const points = history().slice(2, 5);
  points[0].soldCount = 0;
  points[1].soldCount = null;
  points[2].soldWindow = '24h';
  const lookup = createVolumeLookup(market, async () => reply([...points, points[0]]), () => today);
  assert.deepEqual(await lookup.get('Fixture', '7d'), { volume: 0, observedDays: 1, stale: false, through: '2027-01-01' });
  const empty = createVolumeLookup(market, async () => reply([]), () => today);
  assert.equal(await empty.get('Missing', '30d'), null);
});

test('disabling a pending lookup skips parsing and re-enabling starts fresh', async () => {
  const waiting = Promise.withResolvers();
  let calls = 0;
  const lookup = createVolumeLookup(market, () => ++calls === 1 ? waiting.promise : reply(history()), () => today);
  const first = lookup.get('Fixture', '7d');
  lookup.clear();
  waiting.resolve({ ok: true, json: () => assert.fail('cancelled response parsed') });
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal((await lookup.get('Fixture', '7d')).volume, 35);
  assert.equal(calls, 2);
});
