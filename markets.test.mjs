import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dmarketQuoteBatches, parseDmarketTargets, parseSteam, steamQuote } from './markets.mjs';
import { planTargetSale } from './target-ladder.mjs';
import { createTargetTracker } from './target-tracker.mjs';

test('target ladder fills from highest price and excludes restricted quantities', () => {
  const level = (price, amount, advancedAmount = 0) => ({ price, amount, advancedAmount, attributes: [] });
  const book = parseDmarketTargets({
    UpdatedAt: '2026-01-01T00:00:00Z',
    orders: [level(80, 2), level(140, 3, 2), level(100, 2), level(200, 1, 1)],
  });
  assert.equal(book.bid, 2);
  assert.deepEqual(planTargetSale(book.levels, 7), {
    filled: 5, unfilled: 2, grossCents: 500,
    fills: [{ priceCents: 140, quantity: 1 }, { priceCents: 100, quantity: 2 }, { priceCents: 80, quantity: 2 }],
  });
});

test('instant sell offers only unlocked holdings to the DMarket ladder', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    UpdatedAt: '2026-01-01T00:00:00Z',
    orders: [
      { price: 200, amount: 1, advancedAmount: 0, attributes: [] },
      { price: 100, amount: 9, advancedAmount: 0, attributes: [] },
    ],
  }));
  const tracker = createTargetTracker();
  const row = { name: 'Test Skin', open: 5 };
  await tracker.refresh([row]);
  const partial = tracker.quote(row, 3).sale;
  assert.equal(partial.filled, 2);
  assert.equal(partial.grossCents, 300);
  assert.equal(tracker.quote(row, 5).sale.grossCents, 0);
  assert.equal(tracker.quote(row, 0).sale.filled, 5);
});

test('reset clears target quotes and late requests cannot overwrite a new refresh', async t => {
  const pending = [];
  t.mock.method(globalThis, 'fetch', (_url, { signal }) =>
    new Promise(resolve => pending.push({ resolve, signal })));
  const response = price => Response.json({
    UpdatedAt: '2026-01-01T00:00:00Z',
    orders: [{ price, amount: 1, advancedAmount: 0, attributes: [] }],
  });
  const tracker = createTargetTracker();
  const row = { name: 'Test Skin', open: 1 };
  const initial = tracker.refresh([row]);
  pending[0].resolve(response(100));
  await initial;
  assert.equal(tracker.quote(row, 0).market.bid, 1);

  const controller = new AbortController();
  const old = tracker.refresh([row], controller.signal);
  controller.abort();
  tracker.reset();
  assert.equal(pending[1].signal.aborted, true);
  assert.equal(tracker.status().progress, null);
  assert.equal(tracker.quote(row, 0).market, null);

  const next = tracker.refresh([row]);
  pending[1].resolve(response(200));
  await old;
  assert.deepEqual(tracker.status().progress, { completed: 0, total: 1 });
  assert.equal(tracker.quote(row, 0).market, null);
  pending[2].resolve(response(300));
  await next;
  assert.equal(tracker.quote(row, 0).market.bid, 3);
});

test('Steam regional quote converts both sides with one public rate', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.hostname === 'steamcommunity.com') {
      assert.deepEqual(JSON.parse(url.searchParams.get('qp')), [252490, 'Test  Skin']);
      return Response.json({ data: { success: true, data: {
        eCurrency: 3, cBuyOrders: 2, cSellOrders: 1, amtMinSellOrder: 180, amtMaxBuyOrder: 90,
      } } });
    }
    assert.equal(url.href, 'https://api.frankfurter.dev/v2/rate/USD/EUR');
    return Response.json({ base: 'USD', quote: 'EUR', date: '2026-01-01', rate: 0.9 });
  });
  const quote = await steamQuote('Test  Skin');
  assert.equal(quote.ask, 2);
  assert.equal(quote.bid, 1);
  assert.equal(quote.currency, 'USD');
  assert.equal(quote.sourceCurrency, 'EUR');
  assert.equal(fetch.mock.callCount(), 2);
});

test('malformed market data is distinct from an empty order book', async t => {
  const title = 'Test Skin';
  let next = { aggregatedPrices: [{ title, offerBestPrice: null, orderBestPrice: { Currency: 'USD', Amount: '0' } }] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(next));
  const read = async () => (await Array.fromAsync(dmarketQuoteBatches([title])))[0];
  assert.deepEqual((await read()).quotes.get(title), { ask: null, bid: null });

  next = { aggregatedPrices: [{ title, offerBestPrice: { Currency: 'USD', Amount: 'unknown' } }] };
  assert.match((await read()).errors.get(title), /invalid price/);
  next = { aggregatedPrices: [], nextCursor: 1 };
  assert.match((await read()).errors.get(title), /invalid page cursor/);
  assert.equal(fetch.mock.callCount(), 3);

  assert.throws(() => parseSteam({ data: { success: true, data: { cSellOrders: -1, cBuyOrders: 0 } } }),
    /unrecognized order book/);
});

test('DMarket keeps earlier batches and valid quotes when another page or quote fails', async t => {
  const names = Array.from({ length: 102 }, (_, i) => `Test skin ${i}`);
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { cursor, filter: { titles: [first] } } = JSON.parse(body);
    const row = (title, Amount) => ({ title, offerBestPrice: { Amount, Currency: 'USD' } });
    if (cursor) return new Response(null, { status: 503 });
    if (first === names[50]) return Response.json({ aggregatedPrices: [row(first, '300')], nextCursor: 'next' });
    return Response.json({ aggregatedPrices: [row(first, '200'), row(names[101], 'invalid')] });
  });
  const [first, second, third] = await Array.fromAsync(dmarketQuoteBatches(names));
  assert.equal(first.quotes.size, 50);
  assert.deepEqual(first.quotes.get(names[0]), { ask: 2, bid: null });
  assert.equal(second.quotes.size, 0);
  assert.match(second.errors.get(names[50]), /503/);
  assert.equal(second.errors.size, 50);
  assert.deepEqual(third.quotes.get(names[100]), { ask: 2, bid: null });
  assert.equal(third.quotes.has(names[101]), false);
  assert.match(third.errors.get(names[101]), /invalid price/);
});
