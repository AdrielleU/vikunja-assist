# vikunja-projects — Vikunja + vikunja-assist

Self-hosted project management with orgs, Monday-style automations and
per-person API access for everyone -- the `vk` CLI, scripts, and any AI tool
(Claude Code, MCP clients) people run on their own machines with their own
keys. Runs on **podman-compose or docker compose**; every image is pinned.

| File | What goes in it |
|---|---|
| `.env` | Secrets and instance settings (ports, URL, admin login). Never commit. |
| `workspace.yml` | **People, orgs, projects and roles.** No secrets — safe to commit. |
| `rules/rules.js` | Your automation rules (reload on save). |
| `data/` | All state (bind mounts). |

| Container | What it is | Runs | Port |
|---|---|---|---|
| `vikunja` | [Vikunja](https://vikunja.io) 2.8.0 — web UI (list / table / kanban / Gantt), REST API, MCP server | always | `VIKUNJA_PORT` (19301) |
| `vikunja-db` | PostgreSQL 17 — Vikunja's data | always | — |
| `vikunja-assist` | **Ours, not part of Vikunja** (`./assist`, one image). On every start: setup (admin, bot, tokens, `workspace.yml`), then the webhook rules engine, project sync and Google Calendar sync | always | `ASSIST_PORT` (19302) |
| `vikunja-assist-db` | PostgreSQL 17 (same image as `vikunja-db`) — our data only | always | — |

## Start

```bash
podman network create network_container   # once per host (shared with other stacks; skip if it exists)
cp .env.example .env && chmod 600 .env
# fill VIKUNJA_ADMIN_PASSWORD, VIKUNJA_SECRET, POSTGRES_PASSWORD, WEBHOOK_SECRET,
#      ASSIST_DB_PASSWORD (openssl rand -hex 32)
# set VIKUNJA_PUBLIC_URL=http://<this-server>:19301/ if people connect from other machines
# describe people and orgs in workspace.yml
podman-compose up -d
podman-compose logs vikunja-assist       # config check, setup report, each new person's login
```

The first `up` takes ~30 s (it pulls `ghcr.io/adrielleu/vikunja-assist`;
nothing is built). After that it's the plain compose cycle (`up -d`, `down`, `ps`, `logs`,
`restart`).

**Fail-safe start.** vikunja-assist begins its log with a checklist of what is
and isn't configured (`ok` / `MISS`), then runs setup. Setup checks everything
that should exist and leaves what already does alone, so it is safe on every
restart. If something can't be set up, it says what and the service starts
anyway:

| Setup result | What happens |
|---|---|
| all done | service starts |
| some `workspace.yml` entries fail (bad email, unknown member…) | each error is logged, the rest is applied, service starts; fix the file and run `./scripts/apply-workspace.sh` |
| core fails (Vikunja unreachable, admin password wrong) | service starts on the tokens it already has; setup retries every `SETUP_RETRY_MINUTES` (5) |

## Orgs — `workspace.yml`

Vikunja has no built-in organisations. Each org in `workspace.yml` is built
from what Vikunja does have:

```
Acme Corp            ← top-level project (the org's workspace), owned by the admin
├── Website          ← child projects: inherit the org's sharing, so members
├── Mobile App          also see projects added later in the UI
└── Operations
team "Acme Corp"     ← every write/admin member; shared Read & Write on the workspace
```

```yaml
users:
  alice: { email: alice@acme.com, name: Alice Smith }
  bob:   { email: bob@acme.com }
orgs:
  - name: Acme Corp
    projects: [Website, Mobile App, Operations]
    members:
      alice: admin     # team admin + Admin on the org: can share, invite, delete
      bob: write       # create/edit tasks and projects (default)
  - name: Beta Labs
    projects:
      - Research
      - name: Lab Ops            # nested projects
        projects: [Equipment, Safety]
    members:
      bob: read        # view only -- one person can be in several orgs
```

**Apply changes** (new people, orgs, projects, role changes):

```bash
./scripts/apply-workspace.sh     # also runs on every `compose up`
```

- Only **adds and updates**. Removing a person or project from the file
  deletes nothing (the log says who is in Vikunja but not in the file) — do
  removals in the UI.
- Mistakes are caught before anything is applied: setup prints every problem
  (missing email, unknown member, bad role…) and exits 1.
- The admin from `.env` owns every org and doesn't need to be listed.
- Emails (`VIKUNJA_ADMIN_EMAIL` in `.env`, `email:` in `workspace.yml`) are kept
  in sync on every apply -- change them there, not in the UI. Passwords are
  never touched after an account exists.
- Every account also gets a private "Inbox" project — Vikunja always creates one.
- One instance is not a hard tenant boundary: people can find other users by
  exact username. Fully separate companies → run a separate instance.

## Giving people access (Claude Code on their own desktop)

Each **new** person in `workspace.yml` gets a generated password and their own
Claude Code token. Both are printed once and saved to
`data/assist/users/<name>.txt` (mode 600):

```
Vikunja account: alice
  Web UI:    http://192.168.1.50:19301/
  Username:  alice
  Password:  <generated>    <- change after first login
  Orgs:      Acme Corp (admin)

  Claude Code -- run on alice's computer:
    claude mcp add --transport http vikunja http://192.168.1.50:19301/api/v2/mcp --header "Authorization: Bearer tk_…"
```

Send each person their file privately; they paste the last line into their
terminal. Delete the files once handed over. Their token is theirs alone: they
see only their orgs, changes show under their name, automations run on their
changes, and they can revoke it or make a new one in Settings → MCP.

**Where passwords live:** the admin's in `.env`; everyone else's only in
Vikunja's database (hashed) -- never in `workspace.yml`. Setup never changes an
existing password. The logs of a `compose up` keep new people's passwords until
the container is recreated: `podman rm -f vikunja-assist && podman-compose up -d`
once they're handed out (`apply-workspace.sh` cleans up after itself).

**Forgotten password** (email is off, so the UI's reset link can't work):

```bash
./scripts/reset-password.sh carol   # new random password, printed once to you; saved nowhere
```

Every attempt -- OK or ERROR (e.g. no such user), who ran it, never the
password -- is appended to `data/assist/reset-password.log`.

Their Claude Code token keeps working; they can revoke it in Settings → MCP.
For the admin, change it in the UI and update `.env` instead.

On this server, `./scripts/claude-mcp.sh` connects your own Claude Code as the
admin (`MCP_SCOPE=project` writes a git-ignored `.mcp.json` instead).

**Network:** open the port (`sudo firewall-cmd --permanent --add-port=19301/tcp
&& sudo firewall-cmd --reload`). Plain HTTP sends passwords and tokens in the
clear — fine on a trusted LAN; otherwise use a TLS reverse proxy or a VPN.

## Command line — `vk`

[`cli/vk`](cli/vk) is a one-file client (Python 3, nothing to install) that
uses **the person's own key**, so they see and change only their orgs' work,
with their role's rights and their name on every change.

```bash
# install on the person's computer (macOS / Linux)
mkdir -p ~/.local/bin && cp cli/vk ~/.local/bin/vk && chmod +x ~/.local/bin/vk
vk login            # asks for the server URL and their key (tk_... from their handout)
```

```bash
vk check                                   # server up? key valid? who am I? what can I see?
vk projects                                # tree with ids
vk tasks --mine --overdue                  # also: -p PROJECT, --done, --all, -s TEXT
vk add "Send March invoices" -p AcmeCorp --due friday --priority high --assign bob
vk show 42 | vk edit 42 --due +3d | vk done 42 43 | vk comment 42 "on it"
vk assign 42 alice | vk label 42 billing | vk rm 42
vk project add Invoices --parent AcmeCorp | vk project edit Invoices --title Billing | vk project rm Billing
vk board -p AcmeCorp                       # kanban: each status (column) with its tasks
vk move 42 Doing | vk add "Ship it" -p AcmeCorp --status done
vk tasks -p AcmeCorp --json        # for scripts; exit 0 ok, 1 error, 2 usage
vk --help                                   # everything, with examples
```

The key is saved to `~/.config/vk/config.json` (mode 600). `VK_URL` /
`VK_TOKEN` override it, so the same tool works in scripts and CI.
More keys (e.g. read-only, expiring): web UI → Settings → API Tokens.
Each new person's handout already contains their `vk login` line.

## Objectives, statuses and inbound webhooks

### Objectives → requirements

An org is a company, so its goals belong at the top. An **objective** is a task with
the `objective` label in the org's project. A **requirement** is a task in any team
project, linked under the objective as a subtask. That works with every Vikunja view
(the UI shows the link on both tasks), and an AI with your key can draft the
breakdown for people to review:

```bash
vk objective add "Grow revenue 20% in Q1" -p AcmeCorp --due 2027-03-31
vk req add 50 "Launch annual pricing" -p AcmeCorp/Website --assign alice --due +3w
vk req add 50 "Interview 10 churned customers" -p AcmeCorp/Operations
vk objectives -p AcmeCorp       # each objective, its requirements, n/m done
vk show 50                      # ...and the subtasks / "part of" lines
```

Subtasks nest to any depth (`vk req add` takes any task as parent); `vk objectives`
and `vk tree ID` show the whole tree with done/total at every level.
`scripts/seed-app.sh ORG "APP"` starts an app launch plan: sub-projects App, Security,
CI-CD, Support and Incident Response, and one objective with ~47 nested tasks.

### Statuses

A status is a column on the project's kanban board (To-Do / Doing / Done by default;
add or rename columns in the UI). Moving a task to the board's done column marks it
done. People's keys can't read or move columns, so `vk board`, `vk move`,
`vk add --status` and hooks go through vikunja-assist. It checks with **your** key
that you have write access to the project, then the bot makes the move. Names match
loosely: `Doing`, `doing`, `in-progress` = "In Progress", or a column id.

### Inbound webhooks

Like n8n's Webhook node: a hook is a secret URL tied to a project and a default
status. Anything that POSTs to it makes a task there. Make hooks on the page at
**`http://<server>:19302/hooks`** (sign in with your own key) or with `vk hook`:

```bash
vk hook add "Website form" -p AcmeCorp/Website --status To-Do
#   url  http://server:19302/in/wh_...
curl -X POST http://server:19302/in/wh_... -d '{"title": "New lead: Bob", "priority": "high", "due": "2027-01-10"}'
curl -X POST http://server:19302/in/wh_.../done -d '{"title": "Paid invoice 1043"}'   # /<status> = another column
vk hook log "Website form"      # recent calls: created/updated, status, task, errors
vk hook edit "Website form" --off | --rotate (new URL) | --status Doing | --title '{{subject}}'
vk hook rm "Website form"
```

- **Body:** JSON, form data, or plain text. `priority` (0-5 or low…now) and `due` are
  applied if present.
- **Templates** shape the task: `{{field.sub}}`, alternatives `{{title||message}}`,
  filters `|basename |json |firstline |upper |lower |trim`. Default title:
  `{{title||subject||message||text||name||event}}`. Empty description template = the
  whole payload as JSON.
- **Key template** (optional): when a call's key matches an earlier one, no new task
  is made. The call becomes a comment on the earlier task, and a `/<status>` in the URL
  moves it.
- **Who:** anyone with write access to a project can add a hook to it. Hooks are
  listed for everyone who can see the project. Only the hook's owner or a project
  admin can change or delete it. Tasks are created by the bot, so rules don't run
  on them. Personal projects (Inbox) aren't shared with the bot, so hooks only work
  on org projects.
- **Does it need to be public?** No. Callers only need to reach port 19302: people's
  machines on the LAN or VPN (Claude Code, scripts) are fine. Only a cloud service
  (GitHub, Stripe, a form host) needs a public address: put a TLS reverse proxy or
  tunnel in front of `/in/` only, and set `ASSIST_PUBLIC_URL` so the URLs shown
  match. The token in the URL is the only secret: treat it like a password, and
  `--rotate` it if it leaks.

**Claude Code notifications.** The `claude-code` preset makes one task per Claude
session ("Claude Code: <folder>") and adds each notification as a comment:

```bash
vk hook add "Claude Code" -p AcmeCorp/Operations --preset claude-code --status Doing
vk hook claude "Claude Code" --notify to-do --stop done   # prints the block below
```

```json
{ "hooks": {
    "Notification": [{ "hooks": [{ "type": "command", "command": "curl -s -m 5 -X POST -H 'Content-Type: application/json' --data-binary @- 'http://server:19302/in/wh_.../to-do' >/dev/null || true" }] }],
    "Stop":         [{ "hooks": [{ "type": "command", "command": "curl -s -m 5 -X POST -H 'Content-Type: application/json' --data-binary @- 'http://server:19302/in/wh_.../done' >/dev/null || true" }] }] } }
```

Merge it into `~/.claude/settings.json` (every project) or a repo's
`.claude/settings.json`. When Claude needs you, the session's task moves to To-Do;
when it finishes, the task moves to Done.

## Google Calendar

Each person can put their tasks in their own Google Calendar. What syncs:
tasks that are **open, have a due date and are assigned to them**, from every
project they can see. They land in a calendar called **Vikunja** that the app
creates in their Google account, and are kept matched:

| In Vikunja | In their Google Calendar |
|---|---|
| task assigned to them gets a due date | event appears |
| title / date / priority / project changes | event updates |
| done, deleted, unassigned or no due date | event is removed |
| (event edited or deleted in Google) | put back as Vikunja has it -- Vikunja wins |
| (their own events in that calendar) | left alone |

It runs within ~10 s of a change and fully every `GOOGLE_SYNC_MINUTES` (5).
One way: Vikunja → Google. Tasks with only a date become all-day events; with
a time, a 30-minute event. For two-way sync with Apple Calendar / Thunderbird
/ Android, use Vikunja's built-in CalDAV instead (Settings → CalDAV).

Google access is limited to *calendars this app created* -- it can't see or
change anyone's other calendars. Each person's Google sign-in and Vikunja key
are stored encrypted in our own database (`vikunja-assist-db`).

### One-time setup (admin)

1. [Google Cloud Console](https://console.cloud.google.com/) → create a project.
2. **APIs & Services → Library** → enable **Google Calendar API**.
3. **OAuth consent screen** (Google Auth Platform): user type **External**;
   app name e.g. "Vikunja Calendar Sync"; under **Data access** add the scope
   `.../auth/calendar.app.created` (plus `openid`, `email`).
4. **Publish the app** ("In production"). While it is in *Testing*, Google
   expires everyone's access after 7 days. Unverified is fine for a small team:
   people see an "unverified app" warning once and click *Advanced → continue*.
5. **Clients → Create client** → type **Desktop app**. Copy the client ID and
   secret into `.env`:
   ```
   GOOGLE_CLIENT_ID=....apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-...
   ```
6. Restart: `podman restart vikunja-assist` (check the log says
   `calendar sync on`). Open port **19302** on the firewall so people's `vk`
   can reach it.

### Each person

```bash
vk google connect          # browser opens -> sign in with Google -> allow
vk google status           # connected? last sync, errors
vk google sync             # sync now
vk google disconnect [--delete-calendar]
```

No browser on that machine (SSH)? `vk google connect --paste`: open the link
anywhere, then paste the address the browser lands on. Admin overview:
`scripts/assist.sh google`.

## Email

Vikunja sends its own notifications once SMTP is set: task reminders,
assignments, comments and @mentions, being added to a team or project, a daily
overdue digest, and **"Forgot password"** on the login page (people then reset
their own). Each person chooses what they get under **Settings → General**,
in their own timezone. Emails go to the addresses in `workspace.yml`.

Google Workspace, in `.env`:

```
MAILER_ENABLED=true
MAILER_USERNAME=projects@yourdomain.com     # the sending mailbox
MAILER_PASSWORD=xxxx xxxx xxxx xxxx         # app password for that mailbox
MAILER_FROM=projects@yourdomain.com         # that mailbox or one of its aliases
```

App password: sign in as that mailbox → Google Account → Security → 2-Step
Verification (must be on) → **App passwords**. If your Workspace admin has
turned app passwords off, use the admin console's SMTP relay instead
(`MAILER_HOST=smtp-relay.gmail.com`). Then
`podman-compose down `podman rm -f vikunja && podman-compose up -d`, and send yourself a test:`podman rm -f vikunja && podman-compose up -d`, and send yourself a test: podman-compose up -d`, and send yourself a test:

```bash
podman exec vikunja /app/vikunja/vikunja testmail you@yourdomain.com
```

Links in the emails use `VIKUNJA_PUBLIC_URL`, so they work wherever that
address does (on the LAN for a private IP).

## Configuration — `.env`

| Key | Purpose |
|---|---|
| `TZ`, `VIKUNJA_PORT`, `ASSIST_PORT` | General |
| `VIKUNJA_PUBLIC_URL` | Address people use — also goes into their Claude Code command |
| `VIKUNJA_ADMIN_USER` / `_EMAIL` / `_PASSWORD` | Instance admin. Changing USER renames the account and changing EMAIL updates it on the next apply; PASSWORD: change it in the UI first, then here |
| `VIKUNJA_SECRET`, `POSTGRES_PASSWORD`, `WEBHOOK_SECRET`, `ASSIST_DB_PASSWORD` | Secrets. Never change the two database passwords after the first start. `WEBHOOK_SECRET` is also the admin key for vikunja-assist |
| `GOOGLE_CLIENT_ID` / `_SECRET`, `GOOGLE_SYNC_MINUTES` | Google Calendar sync (optional) |
| `VIKUNJA_DB_DIR`, `ASSIST_DB_DIR` | Database folders when `./data` is on a network share |
| `BOT_USERNAME` | User the automation rules act as (must start with `bot-`) |
| `SETUP_DEMO` | `true` creates a "Demo" project with sample tasks |

Changing the admin password later: change it in the Vikunja UI, then update
`.env` to match.

## Data — `./data`

| Path | Contents |
|---|---|
| `data/postgres/` (or `VIKUNJA_DB_DIR`) | Database -- must be a **local disk**, not NFS/CIFS; (owned by the Postgres container's uid -- back up with `scripts/backup-app.sh`, not by copying this folder) |
| `data/vikunja/files/` | Task attachments |
| `data/assist-db/` (or `ASSIST_DB_DIR`) | Our database (vikunja-assist-db): Google Calendar connections. Local disk too. Tables are created/migrated by vikunja-assist on start |
| `data/assist/tokens.json` | Bot, sync and admin Claude Code tokens, mode 600. Delete it and the next start makes new ones |
| `data/assist/users/<name>.txt` | Each new person's login + Claude Code command, mode 600 |
| `data/assist/reset-password.log` | Password reset attempts (no passwords), mode 600 |
| `data/assist/*.jsonl`, `task-state.json` | `events.jsonl`, `actions.jsonl` (automation audit log, rotates at 10 MB keeping one `.1`) |

### Backups -- `scripts/backup-app.sh`

The database is the one thing to look after; Vikunja migrates it and Postgres
tunes itself. Back it up:

```bash
scripts/backup-app.sh                          # -> backups/vikunja-projects-<date>.tar.gz, keeps newest 7
scripts/backup-app.sh --dir /mnt/nas/vikunja --keep 30
scripts/backup-app.sh list
scripts/backup-app.sh verify  backups/vikunja-projects-20261104-021500.tar.gz
scripts/backup-app.sh restore backups/vikunja-projects-20261104-021500.tar.gz   # asks first; --yes to skip
scripts/backup-app.sh --help
```

- One `.tar.gz` holds both database dumps (Vikunja's and ours), attachments,
  `workspace.yml` and a manifest; add `--with-secrets` to include `.env` and `data/assist/` (needed
  to move to a new host; the file is then as sensitive as `.env`).
- Live backup, no downtime. Restore stops `vikunja` + `vikunja-assist`,
  replaces both databases and the attachments, and starts them again.
- Checks free disk space first, and only one run at a time.
- Defaults from `.env`: `BACKUP_DIR`, `BACKUP_KEEP`. Keep backups on **another
  disk** -- a backup on the same disk dies with it.
- For other scripts: progress goes to stderr, the archive path to stdout;
  exit 0 ok, 1 failed, 2 usage, 3 already running:

```bash
f=$(/path/to/vikunja-projects/scripts/backup-app.sh -q --dir /mnt/backups/vikunja-projects) || echo "backup failed"
# cron, nightly 02:30:
30 2 * * * /path/to/vikunja-projects/scripts/backup-app.sh -q >>/tmp/vikunja-backup.log 2>&1
```

## Automations

Vikunja has webhooks but no rule builder, so `vikunja-assist` adds one:

```
Vikunja ──webhook (HMAC-signed)──▶ vikunja-assist ──REST API as the bot──▶ Vikunja
                                      │ rules/rules.js
                                      └ data/assist/*.jsonl  (audit log)
```

Rules live in [`rules/rules.js`](rules/rules.js) and **reload on save** (no
restart, no rebuild). Without that file the built-in `assist/rules.js` is used:

| Rule | Trigger |
|---|---|
| Bug triage: add `bug` label, priority ≥ high | task created with a title starting `Bug:` / `fix:` |
| Flag urgent tasks without a due date (`needs-due-date`) | priority ≥ urgent, no due date |

Each rule is `{ name, on, when(ctx), then(ctx) }` — see the header of
`rules.js`; API helpers are in `assist/vikunja.js`. Changes made by the bot
never trigger rules, so they cannot loop. Every top-level project (each org, and
anything else the admin can see) is wired up automatically: when vikunja-assist
starts, after `scripts/apply-workspace.sh`, and every 30 minutes
(`SYNC_INTERVAL` in `.env`, seconds). Made one in Vikunja and need it now? Run
`scripts/assist.sh sync`. Child projects never wait: their parent's webhook
covers them.

```bash
scripts/assist.sh status     # health, bot, database, last project sync
scripts/assist.sh rules      # loaded rules
scripts/assist.sh log 50     # recent events and what each rule did
scripts/assist.sh errors     # failed actions only
scripts/assist.sh sync       # wire up a new project right now
scripts/assist.sh webhooks   # which projects have the webhook
scripts/assist.sh google     # who connected Google Calendar, last sync
```

`/log`, `/rules`, `/sync` and `/google/accounts` on port 19302 need the admin
key (`Authorization: Bearer <WEBHOOK_SECRET>`); `assist.sh` sends it.
`/health` and the per-person `/google/*` and `/api/*` endpoints (authenticated
with the person's own Vikunja key) are open. `/in/<token>` needs only the token.
`/hooks` is the hooks page.

Vikunja keeps no webhook delivery log and **never retries** — the log above is
the audit trail. Projects people create in their personal space (outside an
org) are not visible to the admin, so automations don't run there.

## Notes

- **Why PostgreSQL, not SQLite:** under SQLite, simultaneous writes failed with
  `database is locked` → HTTP 500, and Vikunja has no busy-timeout setting.
- Vikunja rate-limits logins; many logins in a minute return HTTP 429 briefly.
- **Pinned versions.** Upgrading Vikunja: bump `vikunja/vikunja` in
  `docker-compose.yml` *and* in `assist/Containerfile` (its CLI must match),
  release a new vikunja-assist and bump its tag.
- **Releasing vikunja-assist** (after changing `./assist`): bump the version in
  `docker-compose.yml`, commit, `git tag vX.Y.Z && git push --tags`. GitHub
  Actions publishes `ghcr.io/adrielleu/vikunja-assist:X.Y.Z`; servers get it on
  `podman-compose pull && podman rm -f vikunja-assist && podman-compose up -d`.
  To test before releasing: `podman build -t ghcr.io/adrielleu/vikunja-assist:X.Y.Z assist`.
- **Upgrading 1.1.0 → 1.1.1** (Vikunja 2.8.0, Postgres 17.12, Node 24.22.3; `vk` fixes). No
  `.env` changes and no migrations in our database; Vikunja migrates its own database on first
  start. Back up first, then copy the new `docker-compose.yml` (or bump the three pins) and
  `podman-compose pull && podman rm -f vikunja vikunja-assist && podman-compose up -d`.
  The Postgres change is a minor release (same data format). Copy the new `cli/vk` to your computer.
  Then enable `unaccent` once (next note).
- **`unaccent` (accent-insensitive search).** Vikunja 2.8.0 ignores accents in search ("cafe"
  finds "café") when Postgres's `unaccent` extension is enabled in its database. Every Vikunja
  process checks once at start with `SELECT unaccent('a')`, including each `vikunja healthcheck`
  (every minute; it used to be every 10 s), so without the extension vikunja-db logs `function
  unaccent(unknown) does not exist` with every check. New installs get it from `initdb/vikunja-db.sql` (runs only
  on an empty `data/postgres`; copy `initdb/` with `docker-compose.yml`, the mount needs it).
  A database created before that needs it once; the errors stop at the next healthcheck, and a
  restart of `vikunja` turns on accent-insensitive search in the running server:
  `podman exec vikunja-db psql -U vikunja -d vikunja -c 'CREATE EXTENSION IF NOT EXISTS unaccent'`
  then `podman restart vikunja` (log: `unaccent extension detected, search is accent-insensitive`).
- **Upgrading 1.0.0 → 1.1.0** (inbound webhooks, statuses, objectives). No `.env` changes
  needed (`ASSIST_PUBLIC_URL` is optional) and Vikunja stays 2.7.1. Back up first
  (`scripts/backup-app.sh`), then `podman-compose pull && podman rm -f vikunja-assist &&
  podman-compose up -d`. On start: our database migrates to version 2 (three new tables,
  existing data untouched; log `[db] migrated to version 2`), and setup re-issues the bot's
  token with its new permissions (`created automation bot token`). If setup can't reach
  Vikunja, rules keep running on the old token, but hooks and `vk move` fail with a 401
  until setup's retry succeeds. Rolling back to 1.0.0 is safe: the new tables are
  ignored and the new bot token has more permissions than it needs.
- **Upgrading from the old layout** (`vikunja-setup` + `vikunja-automations`):
  add `ASSIST_DB_PASSWORD` to `.env` (rename `AUTOMATIONS_PORT` to `ASSIST_PORT`),
  then `podman-compose down`, `mkdir -p data/assist && mv data/setup/* data/automations/* data/assist/`,
  `podman-compose up -d`. Old webhooks are replaced automatically. The old
  `automations` database inside vikunja-db can be dropped
  (`podman exec vikunja-db psql -U vikunja -c 'drop database automations' -c 'drop role automations'`);
  if people had connected Google Calendar, they run `vk google connect` again.
- `--force-recreate` fails with `container_name:` set; recreate with
  `podman rm -f <container> && podman-compose up -d`.

## License

MIT -- see [LICENSE](LICENSE). This covers our code only. [Vikunja](https://vikunja.io)
is AGPL-3.0; the `vikunja-assist` image includes Vikunja's unmodified CLI binary
(from the official `vikunja/vikunja` image), whose source is at
https://github.com/go-vikunja/vikunja.
