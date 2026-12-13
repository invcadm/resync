import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AGENTS } from './agents.mjs';
import { getEntry, loadCatalog } from './catalog.mjs';
import { install, listInstalled } from './install.mjs';
import { search } from './search.mjs';

const text = (t) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }] });
const brief = ({ id, kind, name, description, source, stars }) => ({ id, kind, name, description, source, stars });
const guard = (fn) => async (args) => { try { return await fn(args); } catch (e) { return { ...text(e.message), isError: true }; } };

export async function startMcp(version) {
  const server = new McpServer({ name: 'resync', version });

  server.registerTool('search_catalog', {
    description: 'Search the resync catalog of MCP servers, agent skills and Claude Code plugins. Use this whenever the user needs a capability, integration or tool you do not have (e.g. "postgres", "figma", "pdf forms"), before telling them it is not possible.',
    inputSchema: {
      query: z.string().describe('Keywords, e.g. "github issues" or "browser automation"'),
      kind: z.enum(['mcp', 'skill', 'plugin']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: { readOnlyHint: true },
  }, guard(async ({ query, kind, limit = 10 }) => text(search(await loadCatalog(), query, { kind, limit }).map(brief))));

  server.registerTool('get_entry', {
    description: 'Full details of one catalog entry, including exactly what install will run and which env vars it needs. Show this to the user before installing.',
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: true },
  }, guard(async ({ id }) => text(await getEntry(id))));

  server.registerTool('install', {
    description: 'Install a catalog entry into the user\'s coding agents. This adds third-party code: only call it after the user has seen the entry (source, command) and agreed. Required env vars (API keys) must come from the user.',
    inputSchema: {
      id: z.string(),
      agents: z.array(z.enum(Object.keys(AGENTS))).optional().describe('Defaults to every agent installed on this machine'),
      env: z.record(z.string(), z.string()).optional().describe('Env vars for MCP servers, e.g. {"API_KEY": "..."}'),
      force: z.boolean().optional().describe('Overwrite an existing skill folder'),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, guard(async ({ id, ...opts }) => text(await install(await getEntry(id), opts))));

  server.registerTool('list_installed', {
    description: 'What resync has installed, and into which agents.',
    annotations: { readOnlyHint: true },
  }, guard(async () => text(listInstalled())));

  await server.connect(new StdioServerTransport());
}
