#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AGENTS, detectAgents } from './agents.mjs';
import { getEntry, loadCatalog } from './catalog.mjs';
import { install, listInstalled } from './install.mjs';
import { search } from './search.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const HELP = `resync ${version} — skills, plugins and MCP servers for your coding agents

  resync init                         register the resync MCP server in every detected agent
  resync search <words> [--kind mcp|skill|plugin] [--limit n]
  resync install <id> [--agent claude|codex|opencode]... [--env KEY=VALUE]... [--force]
  resync list                         what resync installed
  resync mcp                          run the MCP server (agents start this themselves)`;

const { values: o, positionals: [cmd, ...rest] } = parseArgs({
  allowPositionals: true,
  options: { kind: { type: 'string' }, limit: { type: 'string' }, agent: { type: 'string', multiple: true },
    env: { type: 'string', multiple: true }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});

const agentsOpt = () => {
  const a = o.agent?.includes('all') ? Object.keys(AGENTS) : o.agent;
  for (const k of a || []) if (!AGENTS[k]) throw new Error(`unknown agent "${k}" (${Object.keys(AGENTS).join(', ')})`);
  return a;
};

try {
  if (cmd === 'mcp') await (await import('./mcp.mjs')).startMcp(version);
  else if (cmd === 'init') {
    const found = detectAgents();
    if (!found.length) throw new Error('no supported agent found (Claude Code, Codex, OpenCode)');
    for (const k of agentsOpt() || found) {
      try { console.log(`${AGENTS[k].label}: ${AGENTS[k].addMcp('resync', { command: 'npx', args: ['-y', 'resync-sh@latest', 'mcp'] })}`); }
      catch (e) { console.log(`${AGENTS[k].label}: ${/already exists/i.test(e.message) ? 'already set up' : `FAILED ${e.message}`}`); }
    }
    console.log('Restart your agent, then ask it for a capability it lacks — it can now search and install from resync.');
  } else if (cmd === 'search') {
    const hits = search(await loadCatalog(), rest.join(' '), { kind: o.kind, limit: Number(o.limit) || 20 });
    for (const e of hits) console.log(`${e.id}  ★${e.stars}\n  ${e.description.slice(0, 140)}\n`);
    if (!hits.length) console.log('no matches');
  } else if (cmd === 'install' && rest[0]) {
    const env = Object.fromEntries((o.env || []).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
    console.log(await install(await getEntry(rest[0]), { agents: agentsOpt(), env, force: o.force }));
  } else if (cmd === 'list') {
    const l = listInstalled();
    console.log(l.length ? l.map((x) => `${x.id}  → ${x.agents.join(', ')}  (${x.at.slice(0, 10)})`).join('\n') : 'nothing installed yet');
  } else console.log(HELP);
} catch (e) {
  console.error(`resync: ${e.message}`);
  process.exit(1);
}
