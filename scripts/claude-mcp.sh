#!/usr/bin/env bash
# Register this Vikunja instance with Claude Code (the one step a container
# can't do for you). Re-run after a fresh install -- it replaces the old entry.
#   ./scripts/claude-mcp.sh                  user scope (all your projects)
#   MCP_SCOPE=project ./scripts/claude-mcp.sh   writes .mcp.json here (git-ignored)
set -euo pipefail
cd "$(dirname "$0")/.."
TOKENS=data/assist/tokens.json
[ -r "$TOKENS" ] || { echo "no $TOKENS yet -- run: podman-compose up -d  (and wait for vikunja-assist to finish setup)" >&2; exit 1; }
command -v claude >/dev/null || { echo "claude CLI not found" >&2; exit 1; }
TOKEN=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["mcp"])' "$TOKENS")
PORT=$(grep -E '^VIKUNJA_PORT=' .env | cut -d= -f2); PORT=${PORT:-19301}
SCOPE=${MCP_SCOPE:-user}
claude mcp remove vikunja -s "$SCOPE" >/dev/null 2>&1 || true
claude mcp add --scope "$SCOPE" --transport http vikunja "http://localhost:$PORT/api/v2/mcp" \
  --header "Authorization: Bearer $TOKEN" >/dev/null
echo "✓ Claude Code MCP server 'vikunja' registered ($SCOPE scope) -> http://localhost:$PORT/api/v2/mcp"
