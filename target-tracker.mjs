import { setTimeout as delay } from 'node:timers/promises';
import { dmarketTargets } from './markets.mjs';
import { planTargetSale } from './target-ladder.mjs';

export function createTargetTracker() {
  const books = new Map();
  const errors = new Map();
  let progress = null;
  let issue = '';
  let cooldownUntil = 0;

  async function refresh(rows) {
    if (progress || Date.now() < cooldownUntil) return;
    const queue = rows.filter(row => row.open > 0).map(row => row.name)
      .sort((left, right) => (books.get(left)?.checkedAt ?? 0) - (books.get(right)?.checkedAt ?? 0));
    issue = '';
    progress = { completed: 0, total: queue.length };
    try {
      for (const [index, name] of queue.entries()) {
        try {
          const book = await dmarketTargets(name);
          books.set(name, { ...book, checkedAt: Date.now() });
          errors.delete(name);
        } catch (error) {
          if (error.status === 429) {
            cooldownUntil = Date.now() + 60_000;
            issue = 'DMarket rate limited target lookups. Wait a minute, then refresh prices.';
            for (const pending of queue.slice(index)) errors.set(pending, 'Target ladder was rate limited.');
            break;
          }
          errors.set(name, 'status' in error ? error.message : 'DMarket returned an unreadable target ladder.');
        }
        progress.completed += 1;
        if (progress.completed < queue.length) await delay(550);
      }
    } finally {
      progress = null;
    }
  }

  function quote(row) {
    const book = books.get(row.name);
    const error = errors.get(row.name) ?? null;
    if (!book || error || !row.open) return { market: null, sale: null, error };
    return {
      market: { bid: book.bid, at: book.at, checkedAt: book.checkedAt },
      sale: planTargetSale(book.levels, row.open),
      error: null,
    };
  }

  return { refresh, quote, status: () => ({ progress, issue }) };
}
