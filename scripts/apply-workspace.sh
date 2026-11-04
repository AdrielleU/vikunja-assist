#!/usr/bin/env bash
# Apply workspace.yml now: create new people (printing their login + Claude
# Code command), orgs, projects and role changes. Safe to re-run; never deletes.
# The same thing also happens every time vikunja-assist starts.
# Exit 3 = some entries failed (each one is printed); the rest were applied.
#
# --no-deps matters: without it, `compose run` restarts the running stack.
set -euo pipefail
cd "$(dirname "$0")/.."
if command -v podman-compose >/dev/null; then C=(podman-compose)
elif docker compose version >/dev/null 2>&1; then C=(docker compose)
else C=(docker-compose); fi
"${C[@]}" run --rm --no-deps vikunja-assist node setup.mjs 2>&1 | grep -vE '^\[xorm\]|^time=|^[0-9a-f]{64}$'
exit "${PIPESTATUS[0]}"
