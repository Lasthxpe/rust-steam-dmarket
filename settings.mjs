export const MIN_STEAM_REQUEST_INTERVAL_MS = 4000;
export const DEFAULT_STEAM_REQUEST_INTERVAL_MS = 5000;
export const MAX_STEAM_REQUEST_INTERVAL_MS = 2_147_483_647;

export function isSteamRequestInterval(value) {
  return Number.isInteger(value)
    && value >= MIN_STEAM_REQUEST_INTERVAL_MS && value <= MAX_STEAM_REQUEST_INTERVAL_MS;
}
