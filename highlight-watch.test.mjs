import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHighlightWatch } from './highlight-watch.mjs';

test('alerts retain unavailable skins, prune removed skins, and seed each scope quietly', () => {
  const watch = createHighlightWatch();
  assert.deepEqual(watch.observe('all', '1', [['A', true]], ['A', 'B']), []);
  assert.deepEqual(watch.observe('all', '2', [['B', true]], ['A', 'B']), ['B']);
  assert.deepEqual(watch.observe('all', '3', [['A', true]], ['A', 'B']), []);
  assert.deepEqual(watch.observe('all', '4', [['B', true]], ['B']), []);
  assert.deepEqual(watch.observe('all', '5', [['A', true]], ['A', 'B']), ['A']);
  assert.deepEqual(watch.observe('open', '5', [['A', true]], ['A']), []);
});
