const dayMs = 86_400_000;

function totalSales(points, days, today) {
  const end = today - 2 * dayMs;
  const start = end - (days - 1) * dayMs;
  const salesByDate = new Map();
  for (const point of points) {
    const date = Date.parse(point.timestamp);
    if (date >= start && date < end + dayMs && point.soldWindow === '1d' &&
        Number.isSafeInteger(point.soldCount) && point.soldCount >= 0) {
      salesByDate.set(Math.floor(date / dayMs), point.soldCount);
    }
  }
  if (!salesByDate.size) return null;
  return {
    volume: [...salesByDate.values()].reduce((sum, count) => sum + count, 0),
    observedDays: salesByDate.size,
    stale: false,
    through: new Date(end).toISOString().slice(0, 10),
  };
}

export function createVolumeLookup(market, request = fetch, now = Date.now) {
  const cache = new Map();
  const pending = new Map();
  let retryAt = 0;
  let controller = new AbortController();

  async function load(name, today, signal) {
    const url = `https://api.scmm.app/api/item/${encodeURIComponent(name)}/prices/history?period=60d&markets=${market}`;
    const response = await request(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    signal.throwIfAborted();
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) retryAt = now() + 60_000;
      if (response.status !== 404) throw new Error('SCMM volume unavailable');
    }
    const data = response.ok ? await response.json() : [];
    signal.throwIfAborted();
    if (!Array.isArray(data) || data.some(series => series.market !== market || !Array.isArray(series.points))) {
      throw new Error('Unexpected SCMM volume response');
    }
    const points = data[0]?.points ?? [];
    const totals = { '7d': totalSales(points, 7, today), '30d': totalSales(points, 30, today) };
    cache.set(name, { totals, expires: Math.min(today + dayMs, now() + 4 * 3600_000) });
    return totals;
  }

  return {
    clear() {
      controller.abort();
      controller = new AbortController();
      pending.clear();
      cache.clear();
      retryAt = 0;
    },
    async get(name, period) {
      const timestamp = now();
      const cached = cache.get(name);
      if (cached && timestamp < cached.expires) return cached.totals[period];
      if (timestamp < retryAt) throw new Error('SCMM volume unavailable');
      const today = Math.floor(timestamp / dayMs) * dayMs;
      const key = today + '/' + name;
      if (!pending.has(key)) {
        const signal = controller.signal;
        pending.set(key, load(name, today, signal).finally(() => {
          if (!signal.aborted) pending.delete(key);
        }));
      }
      return (await pending.get(key))[period];
    },
  };
}
