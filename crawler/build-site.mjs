// Builds dist/ for GitHub Pages: the page, search.mjs, the full index.json (the CLI downloads it),
// plus two slim files for the page: top.json paints instantly, catalog.json backs full search.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const out = new URL('dist/', root);
mkdirSync(out, { recursive: true });
for (const [from, to] of [['site/index.html', 'index.html'], ['packages/cli/src/search.mjs', 'search.mjs'], ['catalog/index.json', 'index.json']]) {
  cpSync(new URL(from, root), new URL(to, out));
}

const { entries } = JSON.parse(readFileSync(new URL('catalog/index.json', root), 'utf8'));
const byStars = [...entries].sort((a, b) => b.stars - a.stars);
// Only what the page shows and searches, as arrays: [id, kind, name, description, source, stars, updated].
export const row = (e) => [e.id, e.kind, e.name, e.description.slice(0, 160), e.source, e.stars, (e.updated || '').slice(0, 10)];
const counts = { all: entries.length };
for (const e of entries) counts[e.kind] = (counts[e.kind] || 0) + 1;
// top 200 of each kind, so every tab has something to show before the full catalog arrives
const top = Object.keys(counts).filter((k) => k !== 'all').flatMap((k) => byStars.filter((e) => e.kind === k).slice(0, 200));
writeFileSync(new URL('top.json', out), JSON.stringify({ counts, rows: top.sort((a, b) => b.stars - a.stars).map(row) }));
writeFileSync(new URL('catalog.json', out), JSON.stringify({ counts, rows: byStars.map(row) }));
console.log(`dist: ${entries.length} entries, top.json ${top.length}`);
