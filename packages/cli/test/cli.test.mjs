import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { curate, frontmatter, graphqlBatch, mapRegistryServer, sitemapRepos, skillDirs } from '../../../crawler/crawl.mjs';
import { AGENTS, launchable } from '../src/agents.mjs';
import { mcpSpec, resolveInside, serverName } from '../src/install.mjs';
import { search } from '../src/search.mjs';

// Point homedir() at a throwaway folder so no real agent config is touched.
const home = mkdtempSync(join(tmpdir(), 'resync-home-'));
process.env.HOME = process.env.USERPROFILE = home;

const e = (id, name, description, stars = 0, kind = 'mcp') => ({ id, kind, name, description, stars, tags: [] });
const pg = e('mcp:io.github.a/postgres', 'postgres', 'Query a Postgres database', 5);
const db = e('mcp:io.github.b/db', 'db tools', 'Works with postgres and mysql', 500);
const pdf = e('skill:x/y/pdf', 'pdf', 'Fill PDF forms', 50, 'skill');

test('search: all words must match, name beats description, then stars', () => {
  assert.deepEqual(search([db, pg, pdf], 'postgres').map((x) => x.name), ['postgres', 'db tools']);
  assert.deepEqual(search([db, pg, pdf], 'postgres mysql').map((x) => x.name), ['db tools']);
  assert.deepEqual(search([db, pg, pdf], '', { kind: 'skill' }), [pdf]);
  assert.equal(search([db, pg, pdf], '', { limit: 1 })[0], db);
});

test('mcpSpec: requires required env, keeps only declared vars', () => {
  const entry = { id: 'mcp:x/y', install: { command: 'npx', args: ['-y', 'p@1'], env: [{ name: 'KEY', required: true }, { name: 'OPT', required: false }] } };
  assert.throws(() => mcpSpec(entry), /missing required env: KEY/);
  assert.deepEqual(mcpSpec(entry, { KEY: 'k', OTHER: 'x' }), { command: 'npx', args: ['-y', 'p@1'], env: { KEY: 'k' } });
});

test('resolveInside blocks path traversal', () => {
  assert.throws(() => resolveInside(home, '../evil'), /escapes/);
  assert.ok(resolveInside(home, 'skills/pdf').startsWith(home));
});

test('claude/codex argv', () => {
  const spec = launchable({ command: 'npx', args: ['-y', 'p@1'], env: { K: 'v' } });
  const [cmd, args] = AGENTS.claude.mcpArgv('p', { command: 'npx', args: ['-y', 'p@1'], env: { K: 'v' } });
  assert.equal(cmd, 'claude');
  assert.deepEqual(args, ['mcp', 'add', '-s', 'user', '-e', 'K=v', 'p', '--', spec.command, ...spec.args]);
  assert.deepEqual(AGENTS.codex.mcpArgv('r', { url: 'https://x/mcp', transport: 'http' })[1], ['mcp', 'add', 'r', '--url', 'https://x/mcp']);
  assert.throws(() => AGENTS.codex.mcpArgv('r', { url: 'https://x/sse', transport: 'sse' }), /SSE/);
});

test('opencode: adds to opencode.json, keeps other keys, backs up, refuses duplicates and non-JSON', () => {
  const dir = join(home, '.config', 'opencode');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'opencode.json');
  writeFileSync(file, JSON.stringify({ theme: 'x', mcp: { old: { type: 'remote', url: 'u' } } }));
  AGENTS.opencode.addMcp('new', { url: 'https://x/mcp' });
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(cfg.theme, 'x');
  assert.deepEqual(Object.keys(cfg.mcp), ['old', 'new']);
  assert.ok(existsSync(`${file}.resync-backup`));
  assert.throws(() => AGENTS.opencode.addMcp('new', { url: 'https://x/mcp' }), /already exists/);
  writeFileSync(file, '{ // comment\n}');
  assert.throws(() => AGENTS.opencode.addMcp('z', { url: 'u' }), /isn't plain JSON/);
  assert.equal(readFileSync(file, 'utf8'), '{ // comment\n}');
});

test('crawler: registry mapping', () => {
  const s = { name: 'io.github.a/srv', description: 'd', repository: { url: 'https://github.com/a/srv' },
    packages: [{ registryType: 'npm', identifier: '@a/srv', version: '1.2.0', transport: { type: 'stdio' }, environmentVariables: [{ name: 'T', isRequired: true }] }] };
  const m = mapRegistryServer(s);
  assert.equal(serverName(m), 'srv');
  assert.deepEqual(m.install, { command: 'npx', args: ['-y', '@a/srv@1.2.0'], env: [{ name: 'T', required: true, secret: false, description: '' }] });
  assert.deepEqual(mapRegistryServer({ name: 'com.x/y', description: 'd', remotes: [{ type: 'streamable-http', url: 'https://x/mcp' }] }).install, { url: 'https://x/mcp', transport: 'http' });
  assert.equal(mapRegistryServer({ name: 'a/b', description: 'd' }), null);
});

test('crawler: curate drops spam, low stars, borrowed repos, repo floods; keeps vendors and skills', () => {
  const src = (x, s) => ({ ...x, source: s });
  const spam = Array.from({ length: 5 }, (_, i) => e(`mcp:com.s/${i}`, `s${i}`, 'same text', 100));
  const low = e('mcp:com.z/a', 'a', 'unique a', 2);
  const own = src(e('mcp:io.github.b/db', 'db', 'own repo', 500), 'https://github.com/b/db');
  const borrowed = src(e('mcp:io.github.thief/x', 'x', 'borrowed repo', 500), 'https://github.com/b/db');
  const flood = Array.from({ length: 7 }, (_, i) => src(e(`mcp:com.f/${i}`, `f${i}`, `unique f${i}`, 50), 'https://github.com/f/mono'));
  const notion = e('mcp:com.notion/mcp', 'notion', 'Notion', 0);
  const out = curate([...spam, low, own, borrowed, ...flood, notion, pdf]).map((x) => x.id);
  assert.ok(!out.some((id) => id.startsWith('mcp:com.s/')));
  assert.ok(!out.includes(low.id) && !out.includes(borrowed.id));
  assert.equal(out.filter((id) => id.startsWith('mcp:com.f/')).length, 5);
  assert.ok(out.includes(own.id) && out.includes(notion.id) && out.includes(pdf.id));
});

test('crawler: frontmatter', () => {
  assert.deepEqual(frontmatter('---\nname: pdf\ndescription: >\n  Fill forms\n  and more\n---\nbody'), { name: 'pdf', description: 'Fill forms and more' });
  assert.deepEqual(frontmatter('---\nname: "x"\ndescription: \'y\'\n---'), { name: 'x', description: 'y' });
  assert.deepEqual(frontmatter('no frontmatter'), {});
});

test('crawler: skillDirs finds root, top-level, skills/ and .claude/skills/ layouts', () => {
  const dir = (name, kids) => ({ name, type: 'tree', object: { entries: kids.map((k) => ({ name: k })) } });
  const data = { root: { entries: [{ name: 'SKILL.md', type: 'blob' }, dir('pdf', ['SKILL.md']), dir('docs', ['a.md'])] },
    sk: { entries: [dir('xlsx', ['SKILL.md', 'scripts'])] }, csk: null };
  assert.deepEqual(skillDirs(data), ['', 'pdf', 'skills/xlsx']);
});

test('crawler: curate keeps only the most-starred copy of a skill', () => {
  const s = (id, stars, d = 'Fill PDF forms') => e(id, 'pdf', d, stars, 'skill');
  const out = curate([s('skill:copy/a/pdf', 40), s('skill:orig/b/pdf', 900), s('skill:low/c/pdf', 3, 'other text')]).map((x) => x.id);
  assert.deepEqual(out, ['skill:orig/b/pdf', 'skill:low/c/pdf']);
});

test('crawler: sitemapRepos reads owner/repo from skills.sh sitemap urls', () => {
  const xml = '<url><loc>https://www.skills.sh/vercel-labs/skills/find-skills</loc></url><url><loc>https://skills.sh/a.b/c-d/x</loc></url><url><loc>https://www.skills.sh/topic</loc></url>';
  assert.deepEqual(sitemapRepos(xml), ['vercel-labs/skills', 'a.b/c-d']);
});

test('crawler: graphqlBatch splits a timed-out batch and skips only the item that times out alone', async () => {
  const fake = async (items) => { if (items.includes('huge')) throw new Error('timeout'); return items; };
  const got = [];
  const skipped = await graphqlBatch(['a', 'b', 'huge', 'c', 'd'], (b) => b, (data) => got.push(...data), fake);
  assert.equal(skipped, 1);
  assert.deepEqual(got.sort(), ['a', 'b', 'c', 'd']);
  await assert.rejects(graphqlBatch(['a'], (b) => b, () => {}, async () => { throw new Error('auth'); }), /auth/);
});
