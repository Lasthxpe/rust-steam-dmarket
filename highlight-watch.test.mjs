import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHighlightWatch, meetsHighlightThreshold } from './highlight-watch.mjs';

test('alerts retain unavailable skins, prune removed skins, and seed the watchlist quietly', () => {
  const watch = createHighlightWatch();
  assert.deepEqual(watch.observe('1', [['A', true]], ['A', 'B']), []);
  assert.deepEqual(watch.observe('2', [['B', true]], ['A', 'B']), ['B']);
  assert.deepEqual(watch.observe('3', [['A', true]], ['A', 'B']), []);
  assert.deepEqual(watch.observe('4', [['B', true]], ['B']), []);
  assert.deepEqual(watch.observe('5', [['A', true]], ['A', 'B']), ['A']);
  assert.deepEqual(watch.observe('5', [['B', true]], ['B']), []);
  watch.reset();
  assert.deepEqual(watch.observe('6', [['A', true]], ['A']), []);
});

test('the minimum target percentage is inclusive and requires a quote even at zero', () => {
  assert.equal(meetsHighlightThreshold(null, 0), false);
  assert.equal(meetsHighlightThreshold(undefined, 0), false);
  assert.equal(meetsHighlightThreshold(0.01, 0), true);
  assert.equal(meetsHighlightThreshold(8.05 / 10, 80.5), true);
  assert.equal(meetsHighlightThreshold(8.04 / 10, 80.5), false);
  assert.equal(meetsHighlightThreshold(11 / 10, 110), true);
});

test('only price crossings trigger alerts when the highlight percentage changes', () => {
  let percent = 80;
  const watch = createHighlightWatch(ratio => meetsHighlightThreshold(ratio, percent));
  const check = (refresh, ratio) => watch.observe(refresh, [['A', ratio]], ['A']);
  assert.deepEqual(check('1', 0.76), []);
  percent = 75;
  assert.deepEqual(check('2', 0.76), []);
  percent = 90;
  assert.deepEqual(watch.observe('3', [], ['A']), []);
  assert.deepEqual(check('4', 0.90), ['A']);
  assert.deepEqual(check('5', 0.91), []);
});
