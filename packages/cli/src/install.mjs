import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { AGENTS, detectAgents } from './agents.mjs';
import { resyncDir } from './catalog.mjs';

// Names become directory names and agent config keys.
export const safeName = (s) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';
export const serverName = (entry) => safeName(entry.id.split('/').pop());

export function resolveInside(base, rel) {
  const p = resolve(base, rel);
  if (p !== resolve(base) && !p.startsWith(resolve(base) + sep)) throw new Error(`path escapes repo: ${rel}`);
  return p;
}

// Pick the env values an MCP entry needs from what the caller passed; fail with the list of missing required ones.
export function mcpSpec(entry, env = {}) {
  const { command, args, url, transport } = entry.install;
  const vars = entry.install.env || [];
  const missing = vars.filter((v) => v.required && !env[v.name]).map((v) => `${v.name}${v.description ? ` (${v.description})` : ''}`);
  if (missing.length) throw new Error(`missing required env: ${missing.join('; ')}. Pass them with env.`);
  const picked = Object.fromEntries(vars.filter((v) => env[v.name]).map((v) => [v.name, env[v.name]]));
  return url ? { url, transport } : { command, args, env: picked };
}

async function downloadSkill({ repo, path }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad repo: ${repo}`);
  const tmp = mkdtempSync(join(tmpdir(), 'resync-'));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const res = await fetch(`https://codeload.github.com/${repo}/tar.gz/HEAD`);
    if (!res.ok) throw new Error(`download ${repo}: ${res.status}`);
    writeFileSync(join(tmp, 'repo.tgz'), Buffer.from(await res.arrayBuffer()));
    // Relative archive name + cwd: avoids GNU tar reading "C:" as a remote host on Windows.
    const r = spawnSync('tar', ['-xzf', 'repo.tgz'], { cwd: tmp, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr || r.error?.message}`);
    const root = join(tmp, readdirSync(tmp).find((n) => n !== 'repo.tgz'));
    const src = resolveInside(root, path);
    if (!existsSync(join(src, 'SKILL.md'))) throw new Error(`no SKILL.md at ${repo}/${path}`);
    return { src, cleanup };
  } catch (e) { cleanup(); throw e; }
}

const ledger = () => join(resyncDir(), 'installed.json');
export const listInstalled = () => (existsSync(ledger()) ? JSON.parse(readFileSync(ledger(), 'utf8')) : []);

// Installs one catalog entry into each agent; one agent failing doesn't stop the others.
export async function install(entry, { agents = detectAgents(), env = {}, force = false } = {}) {
  if (!agents.length) throw new Error('no supported agent found (Claude Code, Codex, OpenCode)');
  const skill = entry.kind === 'skill' ? await downloadSkill(entry.install) : null;
  const lines = []; const ok = [];
  try {
    for (const key of agents) {
      const a = AGENTS[key];
      if (!a) { lines.push(`${key}: unknown agent`); continue; }
      try {
        let msg;
        if (entry.kind === 'mcp') msg = a.addMcp(serverName(entry), mcpSpec(entry, env));
        else if (entry.kind === 'plugin') {
          if (!a.addPlugin) throw new Error('plugins are a Claude Code feature');
          msg = a.addPlugin(entry.install);
        } else {
          const dest = join(a.skillsDir(), safeName(entry.name));
          if (existsSync(dest) && !force) throw new Error(`${dest} already exists (use force to overwrite)`);
          mkdirSync(a.skillsDir(), { recursive: true });
          cpSync(skill.src, dest, { recursive: true, force: true });
          msg = `copied skill to ${dest}`;
        }
        lines.push(`${a.label}: ${msg}`); ok.push(key);
      } catch (e) { lines.push(`${a.label}: FAILED ${e.message}`); }
    }
  } finally { skill?.cleanup(); }
  if (!ok.length) throw new Error(lines.join('\n'));
  mkdirSync(resyncDir(), { recursive: true });
  writeFileSync(ledger(), JSON.stringify([...listInstalled(), { id: entry.id, agents: ok, at: new Date().toISOString() }], null, 2));
  return [...lines, 'Restart the agent to load it.'].join('\n');
}
