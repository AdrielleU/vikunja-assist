#!/usr/bin/env bash
# Start an app's launch plan with vk: ORG/APP with sub-projects App, Security,
# CI-CD, Support, Incident Response, and one objective with ~47 nested tasks
# (up to 4 levels), all assigned to you. Edit the list below to taste first.
# Runs as whoever `vk` is logged in as (vk whoami); needs vikunja-assist >= 1.1.0.
#   scripts/seed-app.sh "Acme Corp" "Customer Portal"
# Then: vk objectives -p "Acme Corp/Customer Portal"
set -euo pipefail
shopt -s inherit_errexit   # stop at the first failed step, even inside $(...)
[[ $# -eq 2 ]] || { echo 'usage: seed-app.sh ORG "APP NAME"' >&2; exit 2; }
ORG=$1 APP=$2
VK=${VK:-vk}
OWNER=$($VK whoami --json | python3 -c 'import sys,json;print(json.load(sys.stdin)["username"])')
paths=$($VK projects --json | python3 -c 'import sys,json;[print(p["path"]) for p in json.load(sys.stdin)]')
grep -qxF "$ORG" <<<"$paths" || { echo "no project/org \"$ORG\" -- add the org to workspace.yml and run ./scripts/apply-workspace.sh" >&2; exit 1; }
! grep -qxF "$ORG/$APP" <<<"$paths" || { echo "$ORG/$APP already exists -- not creating it twice" >&2; exit 1; }

id() { python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])'; }
$VK project add "$APP" --parent "$ORG" >/dev/null
for team in App Security CI-CD Support "Incident Response"; do
  $VK project add "$team" --parent "$ORG/$APP" >/dev/null
done
P="$ORG/$APP"

OBJ=$($VK objective add "Finish building $APP: secure, shipped by CI/CD, supported, ready for customers" -p "$P" --json | id)
$VK assign "$OBJ" "$OWNER" >/dev/null
# t PARENT PROJECT TITLE -> prints the new task id (assigned to the owner)
t() { [[ -n "$1" ]] || { echo "BUG: empty parent for \"$3\"" >&2; exit 1; }
      $VK req add "$1" "$3" -p "$P/$2" --assign $OWNER --json | id; }

# ---- App (what customers use)
A=$(t "$OBJ" App "Customer app (B2B) feature-complete")
  X=$(t "$A" App "Multi-tenant accounts")
    t "$X" App "Organisations, users, invitations" >/dev/null
    t "$X" App "Roles and permissions per organisation" >/dev/null
    t "$X" App "Tenant data isolation in every query" >/dev/null
  X=$(t "$A" App "Single sign-on")
    t "$X" App "OIDC (Google Workspace, Microsoft Entra)" >/dev/null
    t "$X" App "SAML" >/dev/null
  t "$A" App "Core workflows MVP" >/dev/null
  t "$A" App "Billing and subscriptions" >/dev/null
  t "$A" App "Admin console for our team" >/dev/null
  t "$A" App "Customer onboarding flow" >/dev/null
  t "$A" App "API + API keys for customer integrations" >/dev/null

# ---- Security
S=$(t "$OBJ" Security "Security baseline in place")
  t "$S" Security "Threat model" >/dev/null
  t "$S" Security "AuthN/AuthZ review incl. tenant-isolation tests" >/dev/null
  t "$S" Security "Secrets management (no secrets in repo or images)" >/dev/null
  t "$S" Security "Dependency, SAST and container scanning in CI" >/dev/null
  t "$S" Security "Encryption in transit and at rest" >/dev/null
  t "$S" Security "Audit log of customer-visible actions" >/dev/null
  X=$(t "$S" Security "External penetration test")
    t "$X" Security "Scope and pick a vendor" >/dev/null
    t "$X" Security "Run the test" >/dev/null
    t "$X" Security "Fix findings and retest" >/dev/null
  t "$S" Security "Security policies (SOC 2 readiness)" >/dev/null

# ---- CI/CD
C=$(t "$OBJ" CI-CD "CI/CD: every change tested and deployable")
  t "$C" CI-CD "Pipeline: lint, test, build on every push" >/dev/null
  t "$C" CI-CD "Staging environment, auto-deploy from main" >/dev/null
  t "$C" CI-CD "Database migrations run automatically" >/dev/null
  t "$C" CI-CD "Production deploy with one-step rollback" >/dev/null
  t "$C" CI-CD "Infrastructure as code" >/dev/null
  t "$C" CI-CD "Versioned releases and changelog" >/dev/null

# ---- Support
U=$(t "$OBJ" Support "Customer support ready")
  t "$U" Support "Help desk / ticketing" >/dev/null
  t "$U" Support "Knowledge base and user docs" >/dev/null
  t "$U" Support "Support tiers and SLAs in contracts" >/dev/null
  t "$U" Support "In-app help / contact" >/dev/null
  t "$U" Support "Public status page" >/dev/null

# ---- Incident response
R=$(t "$OBJ" "Incident Response" "Incident response ready")
  t "$R" "Incident Response" "Monitoring and alerting (uptime, errors, latency)" >/dev/null
  t "$R" "Incident Response" "On-call rotation and paging" >/dev/null
  t "$R" "Incident Response" "Runbooks for top failure modes" >/dev/null
  t "$R" "Incident Response" "Incident process + postmortem template" >/dev/null
  X=$(t "$R" "Incident Response" "Backups and disaster recovery")
    t "$X" "Incident Response" "Automated backups" >/dev/null
    t "$X" "Incident Response" "Quarterly restore drill" >/dev/null
  t "$R" "Incident Response" "Customer communication templates for incidents" >/dev/null

# ---- Claude Code reports into this project
$VK hook add "Claude Code ($APP)" -p "$P" --preset claude-code --status Doing >/dev/null

$VK objectives -p "$P"
echo
echo "Claude Code -> this board: vk hook claude \"Claude Code ($APP)\" --notify to-do   (paste into ~/.claude/settings.json)"
