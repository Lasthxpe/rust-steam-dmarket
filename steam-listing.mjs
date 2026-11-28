export const STEAM_APP = 252490;
const imagePrefix = 'https://community.steamstatic.com/economy/image/';
const imageSize = '/96fx96f';
const isImageKey = key => typeof key === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(key);

export function itemIcon(description) {
  const key = [description?.icon_url, description?.icon_url_large].find(isImageKey);
  return steamIconUrl(key);
}

export function steamIconUrl(key) {
  return isImageKey(key) ? imagePrefix + key + imageSize : undefined;
}

export function isItemIconUrl(url) {
  return typeof url === 'string' && url.startsWith(imagePrefix) && url.endsWith(imageSize) &&
    isImageKey(url.slice(imagePrefix.length, -imageSize.length));
}

export function localIconPath(url) {
  if (isItemIconUrl(url)) return '/skin-icons/' + url.slice(imagePrefix.length, -imageSize.length);
}

export function listingQueries(html) {
  const raw = /<script\b[^>]*\sid\s*=\s*["']valve-ssr-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
  if (!raw) return null;
  try {
    const { queries } = JSON.parse(JSON.parse(raw).renderContext.queryData);
    return Array.isArray(queries) ? queries : null;
  } catch {
    return null;
  }
}

export function listingData(queries, type, name) {
  return queries?.find(query => {
    const key = query?.queryKey;
    return Array.isArray(key) && key.length === 4 && key[0] === 'market' && key[1] === type &&
      key[2] === STEAM_APP && key[3] === name;
  })?.state?.data;
}
