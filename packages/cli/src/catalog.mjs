import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INDEX_URL = process.env.RESYNC_INDEX_URL || 'https://invincibleadm-stack.github.io/resync/index.json';
export const resyncDir = () => join(homedir(), '.resync');
const DAY = 24 * 60 * 60 * 1000;
// Snapshot shipped in the npm package (prepack), or the repo's catalog when running from source.
const BUNDLED = ['../index.json', '../../../catalog/index.json'].map((p) => fileURLToPath(new URL(p, import.meta.url)));

let memo;
// Fresh cache → download → stale cache → bundled snapshot.
export async function loadCatalog() {
  if (memo) return memo;
  const cache = join(resyncDir(), 'index.json');
  if (!(existsSync(cache) && Date.now() - statSync(cache).mtimeMs < DAY)) {
    try {
      const res = await fetch(INDEX_URL, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(String(res.status));
      const text = await res.text();
      JSON.parse(text); // don't cache a broken download
      mkdirSync(resyncDir(), { recursive: true });
      writeFileSync(cache, text);
    } catch { /* offline or not published yet: fall through */ }
  }
  const file = [cache, ...BUNDLED].find(existsSync);
  if (!file) throw new Error(`no catalog: could not download ${INDEX_URL}`);
  return (memo = JSON.parse(readFileSync(file, 'utf8')).entries);
}

export async function getEntry(id) {
  const e = (await loadCatalog()).find((x) => x.id === id);
  if (!e) throw new Error(`no catalog entry "${id}" (use search to find ids)`);
  return e;
}
