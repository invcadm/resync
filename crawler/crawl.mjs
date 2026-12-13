// Builds catalog/index.json from public sources.
// MCP registry needs no auth; skills/plugins (code search) and star counts need GITHUB_TOKEN.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const OUT = new URL('../catalog/index.json', import.meta.url);
const TOKEN = process.env.GITHUB_TOKEN;
const gh = (path) => getJson(`https://api.github.com${path}`, { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json' });

async function getJson(url, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'user-agent': 'resync-crawler', ...headers } }).catch(() => ({ ok: false, status: 0 })); // network blip: retry
    if (res.ok) return res.json();
    // GitHub code search allows ~10 req/min; back off on rate limits.
    if ((res.status === 0 || res.status === 403 || res.status === 429 || res.status >= 500) && attempt < 5) { await sleep(15000 * (attempt + 1)); continue; }
    throw new Error(`${res.status} ${url}`);
  }
}
const getText = async (url) => { const r = await fetch(url, { headers: { 'user-agent': 'resync-crawler' } }); return r.ok ? r.text() : null; };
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

// GraphQL with retries. NOT_FOUND (deleted/renamed repo or path) is a normal per-field error;
// anything else (rate limit, timeout) means retry, then throw so a partial crawl never ships.
async function graphql(query) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'user-agent': 'resync-crawler' }, body: JSON.stringify({ query }) }).catch(() => ({ ok: false }));
    // GitHub gives up on heavy queries after ~10s; retrying the same query won't help, the caller splits it.
    if (res.status === 502 || res.status === 504) throw new Error('timeout');
    const j = res.ok ? await res.json().catch(() => ({})) : {};
    if (j.data && !(j.errors || []).some((e) => e.type !== 'NOT_FOUND')) return j.data;
    if ((j.errors || []).some((e) => /timeout|timed out/i.test(e.message))) throw new Error('timeout');
    await sleep(10000 * (attempt + 1));
  }
  throw new Error('GraphQL query kept failing');
}
// Query a batch; on a timeout retry each half, down to single items. An item that times out alone is skipped.
export async function graphqlBatch(batch, build, use, q = graphql) {
  try { use(await q(build(batch)), batch); return 0; }
  catch (e) {
    if (e.message !== 'timeout') throw e;
    if (batch.length === 1) return 1;
    const mid = batch.length >> 1;
    return (await graphqlBatch(batch.slice(0, mid), build, use, q)) + (await graphqlBatch(batch.slice(mid), build, use, q));
  }
}
const repoArg = (r) => { const [o, n] = r.split('/'); return `owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}`; };
const batchesOf = (xs, n) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
async function poolStrict(items, n, fn) { // like pool, but one failure fails the crawl
  let err; await pool(items, n, (x) => fn(x).catch((e) => { err = e; }));
  if (err) throw err;
}

const SKILL_TOPICS = ['agent-skills', 'claude-skills', 'claude-code-skills', 'agent-skill', 'skill-md', 'codex-skills'];
const SKILL_SEEDS = ['anthropics/skills'];

// Repo search caps at 1000 results per query, so split by star range until each slice fits.
async function reposForTopic(topic, minStars) {
  const out = [];
  const go = async (lo, hi) => {
    const q = encodeURIComponent(`topic:${topic} stars:${hi == null ? `>=${lo}` : `${lo}..${hi}`}`);
    const first = await gh(`/search/repositories?q=${q}&per_page=100&page=1`); await sleep(2100);
    if (first.total_count > 1000 && hi !== lo) {
      const mid = hi == null ? lo * 3 : Math.floor((lo + hi) / 2);
      await go(lo, mid); await go(mid + 1, hi);
      return;
    }
    out.push(...first.items);
    for (let page = 2; page <= Math.min(10, Math.ceil(first.total_count / 100)); page++) {
      out.push(...(await gh(`/search/repositories?q=${q}&per_page=100&page=${page}`)).items); await sleep(2100);
    }
  };
  await go(minStars, null);
  return out.map((r) => r.full_name);
}

// Where skills usually live: SKILL.md at the root, in a top-level folder, in skills/<x>/ or .claude/skills/<x>/.
const TREE = '... on Tree { entries { name type object { ... on Tree { entries { name } } } } }';
export function skillDirs(repoData) {
  const dirs = [];
  const scan = (tree, prefix) => {
    for (const e of tree?.entries || []) {
      if (prefix === '' && e.name === 'SKILL.md') dirs.push('');
      if (e.type === 'tree' && e.object?.entries?.some((c) => c.name === 'SKILL.md')) dirs.push(prefix + e.name);
    }
  };
  scan(repoData.root, ''); scan(repoData.sk, 'skills/'); scan(repoData.csk, '.claude/skills/');
  return [...new Set(dirs)];
}

// skills.sh lists its most-installed skills in a sitemap meant for crawlers (its /api/ is off-limits in
// robots.txt without a Vercel token). We only take repo names from it and read the skills from GitHub.
export const sitemapRepos = (xml) => [...(xml || '').matchAll(/<loc>https:\/\/(?:www\.)?skills\.sh\/([\w.-]+)\/([\w.-]+)\/[^<]+<\/loc>/g)].map((m) => `${m[1]}/${m[2]}`);
async function skillsShRepos() {
  const index = await getText('https://www.skills.sh/sitemap.xml');
  const repos = new Set();
  for (const [, url] of (index || '').matchAll(/<loc>([^<]*sitemap-skills[^<]*)<\/loc>/g)) for (const r of sitemapRepos(await getText(url))) repos.add(r);
  return repos;
}

export async function crawlSkills(minStars = 10) {
  const repos = new Set(SKILL_SEEDS);
  for (const t of SKILL_TOPICS) for (const r of await reposForTopic(t, minStars)) repos.add(r);
  const extra = new Map(); // explicit SKILL.md folders from code search / full trees, beyond what the tree scan sees
  const addDir = (repo, dir) => { repos.add(repo); if (!extra.has(repo)) extra.set(repo, []); extra.get(repo).push(dir); };
  for (const h of await codeSearch('filename:SKILL.md')) addDir(h.repo, h.path.split('/').slice(0, -1).join('/'));

  // skills.sh popularity already vouches for these repos, so they skip the star cutoff and get a full tree listing.
  const popular = await skillsShRepos().catch((e) => { console.warn(`skills.sh sitemap unavailable: ${e.message}`); return new Set(); });
  console.log(`skills.sh repos: ${popular.size}`);
  await pool([...popular], 8, async (repo) => {
    const t = await gh(`/repos/${repo}/git/trees/HEAD?recursive=1`).catch(() => null); // deleted/renamed repo: skip
    for (const x of t?.tree || []) if (x.type === 'blob' && /(^|\/)SKILL\.md$/.test(x.path)) addDir(repo, x.path.slice(0, -9).replace(/\/$/, ''));
  });
  console.log(`skill repos: ${repos.size}`);

  // 1) stars + skill folders, 10 repos per query (huge monorepos make bigger batches time out)
  const found = []; // { repo, dir, stars, updated }
  let skipped = 0;
  await poolStrict(batchesOf([...repos], 10), 4, async (batch) => {
    skipped += await graphqlBatch(batch,
      (b) => `{${b.map((r, i) => `r${i}: repository(${repoArg(r)}) { stargazerCount pushedAt
        root: object(expression: "HEAD:") { ${TREE} } sk: object(expression: "HEAD:skills") { ${TREE} } csk: object(expression: "HEAD:.claude/skills") { ${TREE} } }`).join('\n')}}`,
      (data, b) => b.forEach((repo, i) => {
        const d = data[`r${i}`];
        if (!d || (d.stargazerCount < minStars && !popular.has(repo))) return;
        for (const dir of new Set([...skillDirs(d), ...(extra.get(repo) || [])])) found.push({ repo, dir, stars: d.stargazerCount, updated: d.pushedAt });
      }));
  });
  console.log(`skill folders: ${found.length} (${skipped} repos skipped: GitHub timed out)`);

  // 2) read each SKILL.md's frontmatter, 40 files per query
  const entries = [];
  skipped = 0;
  await poolStrict(batchesOf(found, 40), 4, async (batch) => {
    skipped += await graphqlBatch(batch,
      (b) => `{${b.map((f, i) => `f${i}: repository(${repoArg(f.repo)}) { object(expression: ${JSON.stringify(`HEAD:${f.dir ? `${f.dir}/` : ''}SKILL.md`)}) { ... on Blob { text } } }`).join('\n')}}`,
      (data, b) => b.forEach((f, i) => {
        const fm = frontmatter(data[`f${i}`]?.object?.text);
        if (!fm.name || !fm.description) return;
        entries.push({ id: `skill:${f.repo}/${fm.name}`, kind: 'skill', name: fm.name, description: fm.description.slice(0, 300),
          source: `https://github.com/${f.repo}/tree/HEAD/${f.dir}`, tags: [], stars: f.stars, updated: f.updated, install: { repo: f.repo, path: f.dir } });
      }));
  });
  console.log(`skills: ${entries.length} (${skipped} files skipped: GitHub timed out)`);
  return entries;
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
  // A failed batch would zero real stars and silently shrink the catalog, so poolStrict fails the run instead.
  await poolStrict(batchesOf(repos, 50), 2, async (batch) => {
    const data = await graphql(`{${batch.map((r, i) => `r${i}: repository(${repoArg(r)}) { stargazerCount pushedAt }`).join('\n')}}`);
    batch.forEach((r, i) => data[`r${i}`] && meta.set(r, data[`r${i}`]));
  });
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
  const repoCount = {}; const byId = new Map(); const seenSkill = new Set();
  for (const e of [...entries].sort((a, b) => b.stars - a.stars)) {
    if (!e.description.trim() || byId.has(e.id)) continue;
    if (e.kind === 'skill') {
      // Popular skills get copied into hundreds of repos; keep only the most-starred copy.
      const key = `${e.name}\n${e.description}`.toLowerCase();
      if (seenSkill.has(key)) continue; // star cutoff already applied in crawlSkills (skills.sh-listed repos are exempt)
      seenSkill.add(key);
    }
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
  const others = [...await crawlRegistry(), ...await crawlPlugins()];
  await addStars(others);
  const list = curate([...others, ...await crawlSkills()]); // skills come with their stars
  writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString(), entries: list }));
  console.log(`wrote ${list.length} entries`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
