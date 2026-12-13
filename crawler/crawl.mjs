// Builds catalog/index.json from public sources.
// MCP registry needs no auth; skills/plugins (code search) and star counts need GITHUB_TOKEN.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const OUT = new URL('../catalog/index.json', import.meta.url);
const TOKEN = process.env.GITHUB_TOKEN;
const gh = (path) => getJson(`https://api.github.com${path}`, { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json' });

async function getJson(url, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'user-agent': 'resync-crawler', ...headers } });
    if (res.ok) return res.json();
    // GitHub code search allows ~10 req/min; back off on rate limits.
    if ((res.status === 403 || res.status === 429) && attempt < 5) { await sleep(15000 * (attempt + 1)); continue; }
    throw new Error(`${res.status} ${url}`);
  }
}
const getText = async (url) => { const r = await fetch(url); return r.ok ? r.text() : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } }));
  return out;
}

// ---------- MCP registry ----------
export function mapRegistryServer(s) {
  const repo = s.repository?.url;
  const base = { id: `mcp:${s.name}`, kind: 'mcp', name: s.title || s.name.split('/').pop(), description: s.description || '',
    source: repo || s.websiteUrl || '', tags: [], stars: 0, updated: '' };
  const pkg = (s.packages || []).find((p) => ['npm', 'pypi', 'oci'].includes(p.registryType) && (p.transport?.type ?? 'stdio') === 'stdio');
  if (pkg) {
    const run = { npm: ['npx', ['-y', `${pkg.identifier}@${pkg.version}`]],
      pypi: ['uvx', [`${pkg.identifier}==${pkg.version}`]],
      oci: ['docker', ['run', '-i', '--rm', `${pkg.identifier}:${pkg.version}`]] }[pkg.registryType];
    const env = (pkg.environmentVariables || []).map((v) => ({ name: v.name, required: !!v.isRequired, secret: !!v.isSecret, description: v.description || '' }));
    return { ...base, install: { command: run[0], args: run[1], env } };
  }
  const remote = (s.remotes || []).find((r) => r.url && !r.url.includes('{'));
  if (remote) return { ...base, install: { url: remote.url, transport: remote.type === 'sse' ? 'sse' : 'http' } };
  return null;
}

async function crawlRegistry() {
  const out = []; let cursor = '';
  do {
    const j = await getJson(`https://registry.modelcontextprotocol.io/v0/servers?limit=100&version=latest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const { server, _meta } of j.servers) {
      const e = mapRegistryServer(server);
      if (e) { e.updated = _meta?.['io.modelcontextprotocol.registry/official']?.updatedAt || ''; out.push(e); }
    }
    cursor = j.metadata?.nextCursor;
  } while (cursor);
  console.log(`registry: ${out.length}`);
  return out;
}

// ---------- GitHub code search (skills, plugin marketplaces) ----------
async function codeSearch(q) {
  const hits = [];
  // shortcut: GitHub code search returns at most 1000 hits per query; split queries (by size:) when the catalog outgrows it.
  for (let page = 1; page <= 10; page++) {
    const j = await gh(`/search/code?q=${encodeURIComponent(q)}&per_page=100&page=${page}`);
    hits.push(...j.items.map((i) => ({ repo: i.repository.full_name, path: i.path })));
    if (!j.items.length) break; // pages are often 1-2 short of per_page mid-results, so only an empty page means done
    await sleep(7000);
  }
  return hits;
}

// shortcut: line-based frontmatter reader (name/description, incl. folded `>`/`|` blocks), not a full YAML parser.
export function frontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md || '');
  if (!m) return {};
  const out = {}; const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v)) { const buf = []; while (lines[i + 1]?.match(/^\s+\S/)) buf.push(lines[++i].trim()); v = buf.join(' '); }
    out[kv[1]] = v.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const SKILL_SEEDS = ['anthropics/skills'];

async function crawlSkills() {
  const hits = await codeSearch('filename:SKILL.md');
  for (const repo of SKILL_SEEDS) {
    const tree = await gh(`/repos/${repo}/git/trees/HEAD?recursive=1`).catch(() => ({ tree: [] }));
    hits.push(...tree.tree.filter((t) => t.path.endsWith('/SKILL.md')).map((t) => ({ repo, path: t.path })));
  }
  const uniq = [...new Map(hits.filter((h) => h.path.endsWith('SKILL.md')).map((h) => [`${h.repo}/${h.path}`, h])).values()];
  const entries = await pool(uniq, 16, async ({ repo, path }) => {
    const fm = frontmatter(await getText(`https://raw.githubusercontent.com/${repo}/HEAD/${path}`));
    if (!fm.name || !fm.description) return null;
    const dir = path.split('/').slice(0, -1).join('/');
    return { id: `skill:${repo}/${fm.name}`, kind: 'skill', name: fm.name, description: fm.description,
      source: `https://github.com/${repo}/tree/HEAD/${dir}`, tags: [], stars: 0, updated: '', repo, install: { repo, path: dir } };
  });
  console.log(`skills: ${entries.filter(Boolean).length}`);
  return entries.filter(Boolean);
}

async function crawlPlugins() {
  const hits = await codeSearch('filename:marketplace.json path:.claude-plugin');
  const lists = await pool(hits, 16, async ({ repo, path }) => {
    const mk = JSON.parse(await getText(`https://raw.githubusercontent.com/${repo}/HEAD/${path}`));
    return (mk.plugins || []).filter((p) => p.name && p.description).map((p) => ({
      id: `plugin:${p.name}@${repo}`, kind: 'plugin', name: p.name, description: p.description,
      source: `https://github.com/${repo}`, tags: p.keywords || (p.category ? [p.category] : []), stars: 0, updated: '', repo,
      install: { marketplace: repo, marketplaceName: mk.name, plugin: p.name } }));
  });
  const out = lists.filter(Boolean).flat();
  console.log(`plugins: ${out.length}`);
  return out;
}

// Stars + last push via GraphQL, 50 repos per query.
async function addStars(entries) {
  for (const e of entries) e.repo ??= /github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#?]|$)/.exec(e.source)?.[1];
  const repos = [...new Set(entries.map((e) => e.repo).filter(Boolean))];
  const meta = new Map();
  const batches = []; for (let i = 0; i < repos.length; i += 50) batches.push(repos.slice(i, i + 50));
  let failed = 0;
  await pool(batches, 2, async (batch) => {
    const q = batch.map((r, i) => { const [o, n] = r.split('/'); return `r${i}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { stargazerCount pushedAt }`; }).join('\n');
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'user-agent': 'resync-crawler' }, body: JSON.stringify({ query: `{${q}}` }) });
      const j = res.ok ? await res.json().catch(() => ({})) : {};
      // NOT_FOUND (deleted/renamed repo) is a normal per-field error; anything else (rate limit, timeout) means retry.
      if (j.data && !(j.errors || []).some((e) => e.type !== 'NOT_FOUND')) {
        batch.forEach((r, i) => j.data[`r${i}`] && meta.set(r, j.data[`r${i}`]));
        return;
      }
      await sleep(10000 * (attempt + 1));
    }
    failed++;
  });
  // A failed batch would zero real stars and silently shrink the catalog; fail the run so yesterday's catalog stays.
  if (failed) throw new Error(`star lookup failed for ${failed}/${batches.length} batches`);
  for (const e of entries) {
    const m = meta.get(e.repo);
    if (m) { e.stars = m.stargazerCount; e.updated = m.pushedAt || e.updated; }
    delete e.repo;
  }
}

// Official vendor servers that publish no GitHub repo, so have no stars to pass the filter.
const VENDOR_NAMESPACES = new Set(['com.notion', 'app.linear']);

// The MCP registry is open to anyone and ~95% templated or zero-star spam. Keep an MCP server only if its
// repo has some GitHub traction (or it's a known vendor), and stop spammers borrowing a popular repo:
// an io.github.<user> server only gets stars from <user>'s own repos, and at most `perRepo` servers share one repo.
export function curate(entries, { minStars = 10, perRepo = 5 } = {}) {
  const descCount = {};
  for (const e of entries) descCount[e.description] = (descCount[e.description] || 0) + 1;
  const repoCount = {}; const byId = new Map();
  for (const e of [...entries].sort((a, b) => b.stars - a.stars)) {
    if (!e.description.trim() || byId.has(e.id)) continue;
    if (e.kind === 'mcp') {
      if (descCount[e.description] > 3 || /description of my|^test\b|^todo\b/i.test(e.description)) continue;
      const ns = e.id.slice(4).split('/')[0];
      const ghUser = ns.startsWith('io.github.') && ns.slice(10).toLowerCase();
      if (ghUser && !e.source.toLowerCase().startsWith(`https://github.com/${ghUser}/`)) e.stars = 0;
      if (e.stars < minStars && !VENDOR_NAMESPACES.has(ns)) continue;
      if (e.source && (repoCount[e.source] = (repoCount[e.source] || 0) + 1) > perRepo) continue;
    }
    byId.set(e.id, e);
  }
  return [...byId.values()].sort((a, b) => b.stars - a.stars);
}

async function main() {
  if (!TOKEN) throw new Error('set GITHUB_TOKEN (e.g. GITHUB_TOKEN=$(gh auth token))');
  const entries = [...await crawlRegistry(), ...await crawlSkills(), ...await crawlPlugins()];
  await addStars(entries);
  const list = curate(entries);
  writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString(), entries: list }));
  console.log(`wrote ${list.length} entries`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
