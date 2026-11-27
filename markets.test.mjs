import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dmarketQuotes, parseDmarketTargets, parseSteam, steamQuote } from './markets.mjs';
import { planTargetSale } from './target-ladder.mjs';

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
  assert.deepEqual((await dmarketQuotes([title])).get(title), { ask: null, bid: null });

  next = { aggregatedPrices: [{ title, offerBestPrice: { Currency: 'USD', Amount: 'unknown' } }] };
  await assert.rejects(dmarketQuotes([title]), /invalid price/);
  next = { aggregatedPrices: [], nextCursor: 1 };
  await assert.rejects(dmarketQuotes([title]), /invalid page cursor/);
  assert.equal(fetch.mock.callCount(), 3);

  assert.throws(() => parseSteam({ data: { success: true, data: { cSellOrders: -1, cBuyOrders: 0 } } }),
    /unrecognized order book/);
});
