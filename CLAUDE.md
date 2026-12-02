# vikunja-projects

Vikunja + vikunja-assist (ours: orgs from `workspace.yml`, per-person keys, webhook rules, Google Calendar sync), run
with podman-compose or docker compose. No AI runs on the server: people use `vk`, the API or MCP with their own keys
from their own machines. See README.md.

- Containers: `vikunja`, `vikunja-db` (Vikunja's Postgres), `vikunja-assist` (one image from `./assist`),
  `vikunja-assist-db` (OUR Postgres, same image as vikunja-db). All image tags pinned; Vikunja's version appears in
  docker-compose.yml AND assist/Containerfile (CLI must match). Release a new vikunja-assist version on any change in ./assist.
- Secrets/instance settings: `.env` (template `.env.example`). People, orgs, projects, roles: `workspace.yml`.
  Rules: `rules/rules.js` (mounted at /rules, hot-reloads; fallback built-in `assist/rules.js`). State: `./data`
  (`data/assist/`: tokens.json, users/<name>.txt, logs; `data/postgres`, `data/assist-db`).
- `assist/start.mjs` (entrypoint): prints an ok/MISS config checklist, runs `setup.mjs` as a child, then imports
  `server.js`. Fail-safe: setup exit 0 ok; 3 = core OK but some workspace.yml entries failed (logged, rest applied);
  other = core failed -> service starts anyway on existing tokens, setup retried every SETUP_RETRY_MINUTES.
  setup.mjs is idempotent (existing things are checked, left alone; never deletes). Wrap new per-entry work in `attempt()`.
- Apply `workspace.yml` changes: `./scripts/apply-workspace.sh` (`run --rm --no-deps vikunja-assist node setup.mjs`).
  Org = top-level project + same-name team (Read & Write) + child projects; admin = team admin + direct Admin share;
  read = direct Read share, not in team.
- Image `ghcr.io/adrielleu/vikunja-assist:<ver>` (public, GitHub AdrielleU/vikunja-assist), published by
  .github/workflows/release.yml on a `v*` tag; compose pins the version. Test locally:
  `podman build -t ghcr.io/adrielleu/vikunja-assist:<ver> assist && podman rm -f vikunja-assist && podman-compose up -d`. `podman restart vikunja-assist` works (no exited deps now).
- `cli/vk`: per-person CLI (Python stdlib, one file) on the person's own key; config ~/.config/vk/config.json or VK_URL/VK_TOKEN.
  User keys = MCP "typed" preset + other.user + tasks_labels (see mcpToken in setup.mjs).
  board/move/hook/req/link call vikunja-assist (`Api.auto`, port 19302).
- Backups: `scripts/backup-app.sh [backup|list|verify|restore|prune] [--dir --keep -q -s -y]` (db.dump + assist.dump;
  stdout = archive path; see header). Old archives' automations.dump restore into vikunja-assist-db.
- Reset a password: `./scripts/reset-password.sh <user>` (`assist/reset-password.mjs`, Vikunja CLI; prints once, saves nothing).
- Claude Code: `./scripts/claude-mcp.sh` (admin). Work with tasks/projects through the `vikunja` MCP server, not raw curl.
- Our DB: `assist/db.js` (MIGRATIONS list + schema_version; secrets sealed with a key from WEBHOOK_SECRET -- keep the
  hkdf strings as they are). Never add tables to Vikunja's DB. Its one extension, `unaccent`, comes from
  `initdb/vikunja-db.sql` (empty data dir only; older DBs: README Notes). Without it every Vikunja process,
  each healthcheck included, makes vikunja-db log `function unaccent(unknown) does not exist`.
- Healthcheck intervals are deliberate (each check is a journal line on the host; 10 s was most of its log volume):
  60 s for vikunja-db and vikunja-assist-db (compose waits for their first check at start; longer would push `up`
  past restart-apps.sh / backup-stacks.sh's 300 s limit), 5 min for vikunja and vikunja-assist (nothing waits on
  them: vikunja-assist depends on vikunja with `service_started`, and setup.mjs waits for Vikunja itself).
- Webhook target `http://vikunja-assist:8080/webhook`; project sync removes webhooks on OLD_TARGETS (server.js).
  Sync runs at start, every SYNC_INTERVAL s (compose default 1800; server.js's own default is 60), after
  apply-workspace.sh, and on demand via `POST /sync` (`scripts/assist.sh sync`).
  Sync token v2 (tokens.sync_v) has projects_webhooks.delete. Only top-level projects get the webhook: Vikunja fires
  parent webhooks for all descendants.
- Google Calendar sync: `assist/google.js` (one way Vikunja -> Google; open + due + assigned-to-me tasks; matched by
  private extended property `vikunja_task`; compares real fields, Vikunja wins). Endpoints `/google/*` auth = person's
  Vikunja key; client `vk google ...`. GOOGLE_*_URL/BASE env vars exist only for tests against a fake Google.
- Inbound webhooks + statuses: `assist/inbound.js` (+ page `assist/hooks.html` at :19302/hooks). `POST /in/<token>[/<status>]`
  makes/updates a task in a kanban bucket; tables inbound_hooks/items/log (migration 2). `/api/*` = person's key, checked
  with Vikunja's `X-Max-Permission` header (0 read, 1 write, 2 admin), then the BOT acts (people's keys can't read buckets
  or create relations). Bot token v2 (tokens.bot_v) has tasks.create, views/buckets/bucket-move, relations. Objectives =
  tasks labelled `objective`; requirements = subtask relations (`vk objective|objectives|req|link`). Status = bucket of the
  project's first kanban view; GET /tasks/{id} does NOT report its bucket.
- Check: `scripts/assist.sh status|rules|log|errors|sync|webhooks|google`.
- Vikunja quirks: priority is a number (0 unset … 5 do now); "no due date" is `0001-01-01T00:00:00Z`;
  `POST /tasks/{id}` replaces the whole task (`api.updateTask` merges); share/member endpoints take the
  username in the URL; `POST /teams/{id}/members/{user}/admin` TOGGLES admin.
- Never print or commit `.env`, `data/` (tokens, passwords) or `.mcp.json`.
- `--force-recreate` fails with `container_name:` set — use `podman rm -f <c> && podman-compose up -d`.
