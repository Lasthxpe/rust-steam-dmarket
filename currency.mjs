// Valve's ECurrency values, in numeric order. Steam market amounts use hundredths.
const steamCodes = (' USD GBP EUR CHF RUB PLN BRL JPY NOK IDR MYR PHP SGD THB VND KRW TRY UAH MXN CAD ' +
  'AUD NZD CNY INR CLP PEN COP ZAR HKD TWD SAR AED SEK ARS ILS BYN KZT KWD QAR CRC UYU BGN HRK CZK DKK HUF RON').split(' ');
const cache = new Map();
const oneHour = 60 * 60_000;

export const steamCurrency = code => Number.isInteger(code) ? steamCodes[code] || null : null;

async function loadRate(currency) {
  const url = `https://api.frankfurter.dev/v2/rate/USD/${currency}`;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('FX request failed');
  const { base, quote, date, rate } = await response.json();
  if (base !== 'USD' || quote !== currency || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Invalid FX rate');
  }
  return { rate, date };
}

export async function usdRate(currency) {
  if (currency === 'USD') return { rate: 1, date: null };
  const now = Date.now();
  const cached = cache.get(currency);
  if (cached && cached.until > now) return cached.result;
  const entry = { until: now + oneHour };
  entry.result = loadRate(currency).catch(error => {
    entry.until = Date.now() + 60_000;
    throw error;
  });
  cache.set(currency, entry);
  return entry.result;
}
