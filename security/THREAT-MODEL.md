# Threat model (rule 1.6) — keep it to one page; review when the architecture changes

Reviewed: 2026-12-05

Vikunja plus our `vikunja-assist` service (setup, webhook rules, project sync, Google Calendar sync), self-hosted
with podman-compose or docker compose.

## What we protect
- People's accounts (names, emails, password hashes) and their personal API / MCP tokens
- Tasks, comments and attachments
- Google Calendar OAuth tokens (stored encrypted with `WEBHOOK_SECRET`)
- `.env` (admin password, `VIKUNJA_SECRET`, `WEBHOOK_SECRET`, database passwords) and `data/assist/tokens.json`

## Entry points
- Vikunja web UI, REST API and MCP endpoint (`VIKUNJA_PORT`, default 19301)
- vikunja-assist (`ASSIST_PORT`, default 19302): `/webhook` (signed), `/in/<token>` (token is the secret),
  `/log` `/rules` `/sync` (admin bearer), `/api/*` (person's own key), `/google/*` (OAuth)
- `scripts/*.sh` and `cli/vk` run by the operator; `rules/rules.js` (code, reloaded on save)

## Trust boundaries
- LAN / VPN → published ports (plain HTTP by default) → vikunja / vikunja-assist → Postgres on the container network
- vikunja-assist → Google APIs (TLS); people's AI tools → MCP with their own token

## Top threats and what stops them
| Threat | Mitigation | Rule |
|---|---|---|
| Stolen login or token | registration off; per-person tokens, revocable; `reset-password.sh` | 15.1, 15.8 |
| Forged webhook | `WEBHOOK_SECRET` signature on `/webhook`; admin paths need the bearer secret | 15.7 |
| Leaked `/in/` token | `--rotate` the token; only `/in/` should ever be public, behind TLS (README) | 14.1 |
| Data loss | `scripts/backup-app.sh` (dump + files, `verify`, `restore`) | 19.2 |
| Secrets in git | `.gitignore`: `data/`, `.env`, `.mcp.json`, `backups/` | 2.7 |

## Open risks
Tracked privately in the company risk register while unfixed; security acknowledged them on 2026-12-05: R-MGP-01, R-MGP-02, R-MGP-03, R-MGP-04, R-MGP-05.
Details are not published until fixed (then they move to the changelog).
