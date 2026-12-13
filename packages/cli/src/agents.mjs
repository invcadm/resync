// One adapter per coding agent: how to detect it, register an MCP server, and where skills live.
// Uses the agent's own CLI where it has one, so we don't depend on its config file format.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const WIN = process.platform === 'win32';

export function run(cmd, args) {
  let r;
  if (WIN) {
    // .cmd shims (npx, codex) need a shell on Windows; refuse characters that could break out of cmd.exe quoting.
    for (const a of args) if (/["\r\n%]/.test(a)) throw new Error(`refusing argument with ", % or newline: ${a}`);
    r = spawnSync([cmd, ...args].map((a) => (/^[\w@./:=,+-]+$/.test(a) ? a : `"${a}"`)).join(' '), { shell: true, encoding: 'utf8' });
  } else r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`\`${cmd} ${args.slice(0, 2).join(' ')}\` failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`);
  return r.stdout;
}

// Agents launch stdio servers without a shell, and on Windows `npx` is a .cmd shim.
export const launchable = (spec) => (WIN && spec.command === 'npx' ? { ...spec, command: 'cmd', args: ['/c', 'npx', ...spec.args] } : spec);
const envPairs = (spec) => Object.entries(spec.env || {}).map(([k, v]) => `${k}=${v}`);

export const AGENTS = {
  claude: {
    label: 'Claude Code',
    detect: () => existsSync(join(homedir(), '.claude')),
    skillsDir: () => join(homedir(), '.claude', 'skills'),
    mcpArgv(name, spec) {
      if (spec.url) return ['claude', ['mcp', 'add', '-s', 'user', '-t', spec.transport || 'http', name, spec.url]];
      const s = launchable(spec);
      return ['claude', ['mcp', 'add', '-s', 'user', ...envPairs(s).flatMap((p) => ['-e', p]), name, '--', s.command, ...s.args]];
    },
    addMcp(name, spec) { run(...this.mcpArgv(name, spec)); return `added MCP server "${name}" (user scope)`; },
    addPlugin({ marketplace, marketplaceName, plugin }) {
      run('claude', ['plugin', 'marketplace', 'add', marketplace]);
      run('claude', ['plugin', 'install', `${plugin}@${marketplaceName}`]);
      return `installed plugin ${plugin}@${marketplaceName}`;
    },
  },
  codex: {
    label: 'Codex',
    detect: () => existsSync(join(homedir(), '.codex')),
    skillsDir: () => join(homedir(), '.codex', 'skills'),
    mcpArgv(name, spec) {
      if (spec.url) {
        if (spec.transport === 'sse') throw new Error('Codex supports streamable HTTP servers, not SSE');
        return ['codex', ['mcp', 'add', name, '--url', spec.url]];
      }
      const s = launchable(spec);
      return ['codex', ['mcp', 'add', name, ...envPairs(s).flatMap((p) => ['--env', p]), '--', s.command, ...s.args]];
    },
    addMcp(name, spec) { run(...this.mcpArgv(name, spec)); return `added MCP server "${name}"`; },
  },
  opencode: {
    label: 'OpenCode',
    dir: () => join(homedir(), '.config', 'opencode'),
    detect() { return existsSync(this.dir()); },
    skillsDir() { return join(this.dir(), 'skills'); },
    mcpConfig(spec) {
      if (spec.url) return { type: 'remote', url: spec.url, enabled: true };
      const s = launchable(spec);
      return { type: 'local', command: [s.command, ...s.args], enabled: true, ...(spec.env && Object.keys(spec.env).length ? { environment: spec.env } : {}) };
    },
    // `opencode mcp add` is interactive, so edit opencode.json directly (backup first, never rewrite a file we can't parse).
    addMcp(name, spec) {
      const file = join(this.dir(), 'opencode.json');
      let cfg = { $schema: 'https://opencode.ai/config.json' };
      if (existsSync(file)) {
        try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch {
          throw new Error(`${file} isn't plain JSON; add this under "mcp" yourself: ${JSON.stringify({ [name]: this.mcpConfig(spec) })}`);
        }
        copyFileSync(file, `${file}.resync-backup`);
      }
      if (cfg.mcp?.[name]) throw new Error(`MCP server "${name}" already exists in ${file}`);
      cfg.mcp = { ...cfg.mcp, [name]: this.mcpConfig(spec) };
      writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
      return `added MCP server "${name}" to ${file}`;
    },
  },
};

export const detectAgents = () => Object.keys(AGENTS).filter((k) => AGENTS[k].detect());
