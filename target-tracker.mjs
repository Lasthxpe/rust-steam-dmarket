import { setTimeout as delay } from 'node:timers/promises';
import { dmarketTargets } from './markets.mjs';
import { planTargetSale } from './target-ladder.mjs';

export function createTargetTracker() {
  const books = new Map();
  const errors = new Map();
  let progress = null;
  let issue = '';
  let cooldownUntil = 0;

  function reset() {
    books.clear();
    errors.clear();
    progress = null;
    issue = '';
  }

  function orderedNames(rows) {
    return rows.filter(row => row.open > 0).map(row => row.name)
      .sort((left, right) => (books.get(left)?.checkedAt ?? 0) - (books.get(right)?.checkedAt ?? 0));
  }

  async function refresh(rows, signal, queue = orderedNames(rows), checked = () => {}) {
    if (progress || Date.now() < cooldownUntil) return;
    issue = '';
    const job = { completed: 0, total: queue.length };
    progress = job;
    try {
      while (queue.length) {
        if (signal?.aborted || progress !== job) break;
        const name = queue.shift();
        try {
          const book = await dmarketTargets(name, signal);
          if (signal?.aborted || progress !== job) break;
          books.set(name, { ...book, checkedAt: Date.now() });
          errors.delete(name);
        } catch (error) {
          if (signal?.aborted || progress !== job) break;
          if (error.status === 429) {
            cooldownUntil = Date.now() + 60_000;
            issue = 'DMarket rate limited target lookups. Wait a minute, then refresh prices.';
            for (const pending of [name, ...queue]) errors.set(pending, 'Target ladder was rate limited.');
            break;
          }
          errors.set(name, 'status' in error ? error.message : 'DMarket returned an unreadable target ladder.');
        }
        checked(name);
        job.completed += 1;
        if (queue.length) await delay(550, undefined, { signal });
      }
    } finally {
      if (progress === job) progress = null;
    }
  }

  function quote(row, lockedQuantity) {
    const book = books.get(row.name);
    const error = errors.get(row.name) ?? null;
    if (!book || error || !row.open) return { market: null, sale: null, error };
    return {
      market: { bid: book.bid, at: book.at, checkedAt: book.checkedAt },
      sale: planTargetSale(book.levels, row.open - lockedQuantity),
      error: null,
    };
  }

  return { orderedNames, refresh, reset, quote, status: () => ({ progress, issue }) };
}
