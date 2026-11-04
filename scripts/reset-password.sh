#!/usr/bin/env bash
# Reset someone's password:  ./scripts/reset-password.sh <username>
# The new random password is printed once, here, to you (the server admin).
# It is not written to any file, and `run --rm` removes the container and its
# logs, so pass it on privately and it exists nowhere else.
# Every attempt (OK or ERROR, never the password) goes to data/assist/reset-password.log.
#
# --no-deps matters: without it, `compose run` restarts the running stack.
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -eq 1 ] || { echo "usage: $0 <username>" >&2; exit 2; }
if command -v podman-compose >/dev/null; then C=(podman-compose)
elif docker compose version >/dev/null 2>&1; then C=(docker compose)
else C=(docker-compose); fi
"${C[@]}" run --rm --no-deps -e RESET_BY="${USER:-$(id -un)}" vikunja-assist node reset-password.mjs "$1" 2>&1 \
  | grep -vE '^\[xorm\]|^time=|^[0-9a-f]{64}$'
exit "${PIPESTATUS[0]}"
