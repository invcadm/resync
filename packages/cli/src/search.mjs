// Pure catalog search, shared by the CLI, the MCP server and the website (no Node imports).
// Every query word must match somewhere; name hits outrank tag/id hits, which outrank description hits; ties go to stars.
export function search(entries, query = '', { kind, limit = 20 } = {}) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = [];
  for (const e of entries) {
    if (kind && e.kind !== kind) continue;
    const name = e.name.toLowerCase(), id = e.id.toLowerCase(), desc = e.description.toLowerCase();
    const tags = (e.tags || []).join(' ').toLowerCase();
    let score = 0;
    for (const t of terms) {
      const s = (name.includes(t) ? 4 : 0) + (tags.includes(t) ? 2 : 0) + (id.includes(t) ? 1 : 0) + (desc.includes(t) ? 1 : 0);
      if (!s) { score = -1; break; }
      score += s;
    }
    if (score >= 0) scored.push([score, e]);
  }
  return scored.sort((a, b) => b[0] - a[0] || b[1].stars - a[1].stars).slice(0, limit).map((x) => x[1]);
}
