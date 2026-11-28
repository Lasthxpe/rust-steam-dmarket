import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHighlightWatch } from './highlight-watch.mjs';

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
