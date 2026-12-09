export const MIN_STEAM_REQUEST_INTERVAL_MS = 4000;
export const DEFAULT_STEAM_REQUEST_INTERVAL_MS = 5000;
export const MAX_STEAM_REQUEST_INTERVAL_MS = 2_147_483_647;

export function isSteamRequestInterval(value) {
  return Number.isInteger(value)
    && value >= MIN_STEAM_REQUEST_INTERVAL_MS && value <= MAX_STEAM_REQUEST_INTERVAL_MS;
}

const sortColumns = new Set(['name', 'ask', 'bid', 'dmarket', 'target', 'askSpread', 'usd', 'open', 'targetSale']);
const isBoolean = value => typeof value === 'boolean';
const preferenceChecks = {
  showSalesVolume: isBoolean,
  showSteamVolume: isBoolean,
  salesVolumePeriod: value => value === '7d' || value === '30d',
  autoRefreshEnabled: isBoolean,
  autoRefreshIntervalMs: (value, referenceTime) => Number.isSafeInteger(value) && value >= 60_000 &&
    Number.isFinite(new Date(referenceTime + value).valueOf()),
  alertsEnabled: isBoolean,
  highlightingEnabled: isBoolean,
  highlightedOnly: isBoolean,
  highlightPercent: value => Number.isFinite(value) && value >= 0,
  sortOrder: value => value != null && Object.keys(value).length === 2 &&
    sortColumns.has(value.column) && isBoolean(value.ascending),
};

export function isDashboardPreferences(value, referenceTime = Date.now()) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, setting]) =>
      Object.hasOwn(preferenceChecks, key) && preferenceChecks[key](setting, referenceTime));
}
