# resync

One catalog of **MCP servers, agent skills and Claude Code plugins** — and an MCP server so your coding agent can find and install them itself.

Supports Claude Code, Codex and OpenCode.

```sh
npx resync-sh init        # registers the resync MCP server in every agent it finds
```

Restart your agent and ask for something it can't do yet ("connect to my Postgres", "fill this PDF form"). It calls `search_catalog`, shows you the entry, and installs it after you agree.

## CLI

```sh
resync search postgres --kind mcp
resync install mcp:io.github.foo/postgres --agent claude --env DATABASE_URL=...
resync install skill:anthropics/skills/pdf          # into every detected agent
resync install plugin:<name>@<owner/repo>           # Claude Code only
resync list
```

| kind | Claude Code | Codex | OpenCode |
|---|---|---|---|
| MCP server | `claude mcp add -s user` | `codex mcp add` | `~/.config/opencode/opencode.json` (backed up first) |
| skill | `~/.claude/skills/` | `~/.codex/skills/` | `~/.config/opencode/skills/` |
| plugin | `claude plugin install` | – | – |

## MCP tools

`search_catalog`, `get_entry`, `install`, `list_installed`.

## Catalog

`crawler/crawl.mjs` builds `catalog/index.json` nightly (GitHub Action) from:
- the official MCP registry (spam-filtered: GitHub repo needs ≥10 stars, `io.github.<user>` servers only count their own repos, ≤5 servers per repo, plus a short list of vendor servers with no repo),
- GitHub repos containing `SKILL.md`,
- Claude Code plugin marketplaces (`.claude-plugin/marketplace.json`).

The site (`site/index.html`) and the catalog are published to GitHub Pages; the CLI downloads `index.json` from there (`RESYNC_INDEX_URL` overrides) and falls back to the snapshot bundled in the npm package.

```sh
GITHUB_TOKEN=$(gh auth token) npm run crawl
npm test
```

**Installing anything from the catalog runs third-party code. resync does not vet entries — check the source first.**
