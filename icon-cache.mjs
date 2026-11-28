import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isItemIconUrl } from './steam-listing.mjs';

const defaultDirectory = fileURLToPath(new URL('./cache/skin-icons/', import.meta.url));
const maxBytes = 1024 * 1024;
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const formats = {
  png:  { ext: 'png', type: 'image/png' },
  jpeg: { ext: 'jpg', type: 'image/jpeg' },
  webp: { ext: 'webp', type: 'image/webp' },
  gif:  { ext: 'gif', type: 'image/gif' },
};

function imageFormat(bytes) {
  if (bytes.length < 14) return;
  if (bytes.subarray(0, 8).equals(pngHeader) && bytes.subarray(-12).equals(pngEnd)) return formats.png;
  if (bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return formats.jpeg;
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      && bytes.readUInt32LE(4) === bytes.length - 8) return formats.webp;
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) && bytes.at(-1) === 0x3b) return formats.gif;
}

async function readCached(base) {
  for (const format of Object.values(formats)) {
    try {
      const bytes = await readFile(base + '.' + format.ext);
      if (imageFormat(bytes) === format) return { bytes, type: format.type };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function downloadIcon(url, request) {
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Steam did not return a thumbnail.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Steam thumbnail is too large.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, length);
  const format = imageFormat(bytes);
  if (!format) throw new Error('Steam returned an incomplete or unsupported thumbnail.');
  return { bytes, format };
}

export function createIconCache(directory = defaultDirectory, request = fetch) {
  const pending = new Map();

  async function readOrDownload(url) {
    // Steam keys can be longer than a filesystem component and are case-sensitive.
    const base = join(directory, createHash('sha256').update(url).digest('hex'));
    const saved = await readCached(base);
    if (saved) return saved;

    const { bytes, format } = await downloadIcon(url, request);
    await mkdir(directory, { recursive: true });
    const destination = base + '.' + format.ext;
    const temporary = destination + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, bytes, { flag: 'wx', flush: true });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    return { bytes, type: format.type };
  }

  return function getIcon(url) {
    if (!isItemIconUrl(url)) throw new Error('Invalid Steam thumbnail URL.');
    if (!pending.has(url)) {
      pending.set(url, readOrDownload(url).finally(() => pending.delete(url)));
    }
    return pending.get(url);
  };
}
