# Data classification and flow (rules 4.1–4.7)

Reviewed: 2026-12-05

| Data | Class | Comes from | Stored in | Who can access (15.3) | Retention (21.4) |
|---|---|---|---|---|---|
| Accounts (name, email, password hash) | PII | `workspace.yml`, admin | Postgres `vikunja-db` (`data/postgres`) | Vikunja admins | until account deletion |
| Tasks, comments | confidential (depends on use) | people, webhooks, `/in/` calls | Postgres `vikunja-db` | project members | until deleted |
| Attachments | confidential | upload | `data/vikunja/files` | project members | until deleted |
| API / MCP tokens, handed-out logins | secret | setup | `data/assist/` | operator | until revoked |
| Google Calendar accounts and tokens | PII / secret | OAuth | Postgres `vikunja-assist-db` (tokens encrypted) | operator | until disconnected |
| Automation and reset logs | internal | vikunja-assist | `data/assist/` | operator | unconfirmed |
| Backups | confidential | `scripts/backup-app.sh` | `backups/` or `--dir` | operator | newest 7 by default (`--keep`) |

## Encryption per data store (rules 14.1–14.12)
| Store | At rest | In transit | In backup | Keys held by |
|---|---|---|---|---|
| Postgres (both) | host disk (operator's choice) | container network only, no host port | not encrypted (`backup-app.sh`) | `.env` |
| Attachments, `data/assist` | host disk | — | not encrypted | — |
| Google tokens | encrypted with `WEBHOOK_SECRET` | TLS to Google | encrypted field inside the dump | `.env` |
| Browser / API ↔ Vikunja, assist | — | plain HTTP by default; TLS only with a proxy in front | — | — |
| Backup archive | not encrypted (encrypt it where it is stored) | — | — | — |

## Third-party services that receive data (rules 20.2, 20.3)
| Service | Data it receives | Agreement (SOC 2 report / BAA / DPA) |
|---|---|---|
| Google Calendar API | for people who connect (optional): their open, assigned, dated tasks — title, description, project, due date | Google terms |
| SMTP provider (optional, off by default) | notification emails | provider terms |
| People's AI tools via MCP | whatever their token can read | each person's provider |

Classes: public · internal · confidential · PHI/PII.

## Rules for this project
- `workspace.yml` holds no secrets and only example people in this repo.
- `data/`, `backups/`, `.env` and `.mcp.json` never enter git or images.
