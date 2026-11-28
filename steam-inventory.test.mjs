import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MarketError, steamQuote, steamRateLimited } from './markets.mjs';
import { parseSteamProfile, steamInventory } from './steam-inventory.mjs';

const id = '76561198000000000';
const asset = (assetid, classid, amount) => ({ assetid, classid, amount });
const page = (assets, extra = {}) => Response.json({ success: 1, assets, ...extra });

test('profile input allows Steam profile and inventory links only', () => {
  assert.deepEqual(parseSteamProfile(id), { steamId: id });
  assert.deepEqual(parseSteamProfile(`https://steamcommunity.com/profiles/${id}/inventory/#252490_2`), { steamId: id });
  assert.deepEqual(parseSteamProfile('https://steamcommunity.com/id/test-profile'), { vanity: 'test-profile' });
  assert.throws(() => parseSteamProfile(`https://steamcommunity.com.example.invalid/profiles/${id}`), { status: 400 });
  assert.throws(() => parseSteamProfile(`https://test@steamcommunity.com/profiles/${id}`), { status: 400 });
});

test('inventory resolves vanity URLs, paginates, and counts unique items by market name', async () => {
  const calls = [];
  const result = await steamInventory('https://steamcommunity.com/id/test-profile', async url => {
    calls.push(url.href);
    if (calls.length === 1) return new Response(`<profile><steamID64>${id}</steamID64></profile>`);
    if (calls.length === 2) return page([asset('0', '1', '2'), asset('1', '2', '1')], {
      descriptions: [
        { classid: '1', market_hash_name: 'Fixture  Skin', marketable: 1 },
        { classid: '2', name: 'Fixture Bound Item', marketable: 0 },
      ],
      more_items: 1, last_assetid: '1',
    });
    return page([asset('1', '2', '1'), asset('2', '1', '3')]);
  });
  assert.deepEqual(result, [
    { name: 'Fixture  Skin', quantity: 5, marketable: true, tradeLocked: false, lockedQuantity: 0 },
  ]);
  assert.equal(calls[0], 'https://steamcommunity.com/id/test-profile/?xml=1');
  assert.equal(new URL(calls[1]).pathname, `/inventory/${id}/252490/2`);
  assert.equal(new URL(calls[2]).searchParams.get('start_assetid'), '1');
});

test('inventory hides permanent restrictions and groups confirmed temporary locks by quantity owned', async () => {
  const expiry = Math.floor(Date.now() / 1000) + 86_400;
  const note = { type: 'text', label: 'Tradable & Marketable After:', value: `[date]${expiry}[/date]` };
  const descriptions = [
    { classid: '1', instanceid: '0', market_hash_name: 'Mixed Skin', marketable: 1 },
    { classid: '1', instanceid: '1', market_hash_name: 'Mixed Skin', marketable: 0, owner_descriptions: [note] },
    { classid: '2', market_hash_name: 'Unlisted Skin', marketable: 0, tradable: 0,
      market_tradable_restriction: 7, market_marketable_restriction: 7 },
    { classid: '3', market_hash_name: 'Confirmed Skin', marketable: 0, tradable: 0,
      market_tradable_restriction: 7, market_marketable_restriction: 7 },
    { classid: '4', market_hash_name: 'Permanent Skin', marketable: 0, owner_descriptions: [{ ...note, type: 'usertext' }] },
    { classid: '5', market_hash_name: 'Trade Only', marketable: 0, owner_descriptions: [
      { type: 'text', value: `Tradable After [date]${expiry}[/date]` },
    ] },
  ];
  const assets = [
    asset('1', '1', '3'), { ...asset('2', '1', '4'), instanceid: '1' }, asset('3', '2', '6'),
    asset('4', '3', '8'), asset('5', '4', '9'), asset('6', '5', '10'),
  ];
  const requested = [];
  const result = await steamInventory(id, async url => {
    if (url.pathname.startsWith('/inventory/')) return page(assets, { descriptions });
    const name = decodeURIComponent(url.pathname.split('/').at(-1));
    requested.push(name);
    const state = { data: { classid: '3', market_hash_name: name, marketable: true } };
    const queryKey = ['market', 'description', 252490, name];
    const ssr = { renderContext: { queryData: JSON.stringify({ queries: [{ queryKey, state }] }) } };
    return new Response(`<script id="valve-ssr-data">${JSON.stringify(ssr)}</script>`);
  });
  assert.deepEqual(requested, ['Unlisted Skin', 'Confirmed Skin', 'Trade Only']);
  assert.deepEqual(result, [
    { name: 'Confirmed Skin', quantity: 8, marketable: false, tradeLocked: true, lockedQuantity: 8 },
    { name: 'Mixed Skin', quantity: 7, marketable: true, tradeLocked: true, lockedQuantity: 4 },
  ]);
});

test('inventory distinguishes empty, private, failed and incomplete responses', async () => {
  assert.deepEqual(await steamInventory(id, async () => Response.json({ success: 1, total_inventory_count: 0 })), []);
  await assert.rejects(steamInventory(id, async () => { throw new MarketError('Forbidden', 403); }), /inventory public/);
  await assert.rejects(steamInventory(id, async () => { throw new MarketError('Steam rate limited', 429); }), { status: 429 });
  await assert.rejects(steamInventory(id, async () => page([], { more_items: 1, last_assetid: '1' })), /invalid inventory page cursor/);
  await assert.rejects(steamInventory(id, async () => page([asset('1', '9', '1')])), /incomplete inventory item details/);
});

test('inventory rate limiting also pauses Steam price requests', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429 }));
  await assert.rejects(steamInventory(id), { status: 429 });
  assert.equal(steamRateLimited(), true);
  await assert.rejects(steamQuote('Fixture Skin'), { status: 429 });
  assert.equal(fetch.mock.callCount(), 1);
});
