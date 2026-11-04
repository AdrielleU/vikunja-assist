#!/usr/bin/env bash
# Check on vikunja-assist (rules engine, project sync, Google Calendar).
#   scripts/assist.sh status      health, bot identity, last project sync
#   scripts/assist.sh rules       loaded rules
#   scripts/assist.sh log [N]     last N events received + actions taken (default 20)
#   scripts/assist.sh errors      failed actions only
#   scripts/assist.sh sync        wire up new projects now (share with bot + add webhook)
#   scripts/assist.sh webhooks    which projects have the webhook (from Vikunja)
#   scripts/assist.sh google      who has connected Google Calendar, last sync per person
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=$(grep -E '^ASSIST_PORT=' .env | cut -d= -f2); URL="http://localhost:${PORT:-19302}"
fmt() { python3 -I -c "$1"; }
# /log, /rules, /sync and /google/accounts are admin-only: the key is WEBHOOK_SECRET.
KEY=$(sed -n 's/^WEBHOOK_SECRET=//p' .env | tail -1 | tr -d "\"'")
curl() { command curl -H "Authorization: Bearer $KEY" "$@"; }

case "${1:-status}" in
  status) curl -sf "$URL/health" | python3 -m json.tool ;;
  rules)  curl -sf "$URL/rules" | fmt 'import json,sys
for r in json.load(sys.stdin): print("- %s  (on: %s)" % (r["name"], r["on"]))' ;;
  log)    curl -sf "$URL/log?n=${2:-20}" | fmt 'import json,sys
d=json.load(sys.stdin)
print("EVENTS")
for e in d["events"]:
    t=e.get("task") or {}
    print("  %s  %-24s %-40s by %s" % (e["at"][:19], e.get("event") or e.get("rejected"), (t.get("title") or "")[:40], e.get("doer")))
print("ACTIONS")
for a in d["actions"]:
    print("  %s  %s %s: %s" % (a["at"][:19], "OK " if a["ok"] else "ERR", a["rule"], a.get("error") or a.get("result")))' ;;
  errors) curl -sf "$URL/log?n=1000" | fmt 'import json,sys
bad=[a for a in json.load(sys.stdin)["actions"] if not a["ok"]]
print("no failed actions" if not bad else "\n".join("%s  %s (task %s): %s" % (a["at"][:19], a["rule"], a.get("task"), a.get("error") or a.get("result")) for a in bad))' ;;
  sync)   curl -sf -X POST "$URL/sync" | python3 -m json.tool ;;
  webhooks)
    TOKEN=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["sync"])' data/assist/tokens.json); V="http://localhost:$(grep -E '^VIKUNJA_PORT=' .env | cut -d= -f2)/api/v1"
    command curl -sf -H "Authorization: Bearer $TOKEN" "$V/projects?per_page=50" | python3 -I -c 'import json,sys
for p in json.load(sys.stdin):
    if p["id"]>0: print(p["id"], p["title"])' | while read -r id title; do
      n=$(command curl -sf -H "Authorization: Bearer $TOKEN" "$V/projects/$id/webhooks" | python3 -I -c 'import json,sys;print(len(json.load(sys.stdin) or []))')
      printf '  %-4s %-30s %s webhook(s)\n' "$id" "$title" "$n"
    done ;;
  google) curl -sf "$URL/google/accounts" | fmt 'import json,sys
rows=json.load(sys.stdin)
if not rows: print("nobody has connected Google Calendar yet (vk google connect)")
for a in rows:
    r=a.get("last_result") or {}
    print("  %-14s %-28s %-15s last sync %s  +%s ~%s -%s  %s" % (a["username"], a.get("google_email") or "?", a["status"], (a.get("last_sync_at") or "never")[:19], r.get("created",0), r.get("updated",0), r.get("deleted",0), a.get("last_error") or ""))' ;;
  *) sed -n '2,9p' "$0"; exit 1 ;;
esac
