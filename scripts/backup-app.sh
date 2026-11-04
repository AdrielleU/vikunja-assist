#!/usr/bin/env bash
# =============================================================================
# backup-app.sh -- back up, verify and restore this vikunja-projects stack.
#
# One backup = one file:  <dir>/vikunja-projects-YYYYmmdd-HHMMSS.tar.gz
#   db.dump        the `vikunja` database (pg_dump custom format: people, orgs,
#                  projects, tasks, password hashes, API tokens)
#   assist.dump    our own database, vikunja-assist-db (Google Calendar sync
#                  accounts; their tokens are encrypted with WEBHOOK_SECRET)
#   files/         task attachments (data/vikunja/files)
#   workspace.yml  people/orgs/projects definition
#   manifest.txt   when, which versions, sizes
#   secrets/       ONLY with --with-secrets: .env + data/assist (tokens, handed-
#                  out logins). Needed to restore on a NEW host as-is; the
#                  archive is then as sensitive as .env itself.
#
# The database is dumped live (pg_dump is consistent; no downtime).
# Works with podman or docker. Callable from anywhere -- it cd's to the stack.
#
# USAGE
#   scripts/backup-app.sh [backup] [options]       make a backup (default command)
#   scripts/backup-app.sh list     [--dir DIR]     list backups, newest first
#   scripts/backup-app.sh verify   FILE            check an archive is readable/restorable
#   scripts/backup-app.sh restore  FILE [--yes]    REPLACE current data with FILE
#   scripts/backup-app.sh prune    [--keep N]      delete all but the newest N
#   scripts/backup-app.sh help
#
# OPTIONS
#   -d, --dir DIR       where backups go        (default: $BACKUP_DIR or ./backups)
#   -k, --keep N        keep newest N, 0 = all  (default: $BACKUP_KEEP or 7)
#   -s, --with-secrets  also include .env and data/assist/ in the archive
#   -q, --quiet         no progress messages (errors still go to stderr)
#   -y, --yes           restore without asking
#
# OUTPUT (for calling scripts)
#   Progress/errors -> stderr. stdout -> ONLY the archive path (backup) or
#   paths (list), so:  f=$(scripts/backup-app.sh -q --dir /mnt/backups/vikunja)
#   Exit codes: 0 ok, 1 failed, 2 bad usage, 3 another backup is running.
#
# EXAMPLES
#   scripts/backup-app.sh                                  # ./backups, keep 7
#   scripts/backup-app.sh --dir /mnt/nas/vikunja --keep 30
#   scripts/backup-app.sh list
#   scripts/backup-app.sh verify backups/vikunja-projects-20261104-021500.tar.gz
#   scripts/backup-app.sh restore backups/vikunja-projects-20261104-021500.tar.gz
#
#   # nightly at 02:30 (crontab -e):
#   30 2 * * * /path/to/vikunja-projects/scripts/backup-app.sh -q >>/tmp/vikunja-backup.log 2>&1
#
#   # from a parent script that backs up several stacks:
#   for stack in /path/to/apps/*/; do
#     [ -x "$stack/scripts/backup-app.sh" ] || continue
#     name=$(basename "$stack")
#     if f=$("$stack/scripts/backup-app.sh" -q --dir "/mnt/backups/$name"); then
#       echo "OK   $name  $f"
#     else
#       echo "FAIL $name  (exit $?)" >&2
#     fi
#   done
#
# RESTORE NOTES
#   * Stops vikunja + vikunja-assist, replaces both databases and the
#     attachments, starts them again. Both db containers must be running.
#   * Backups from before vikunja-assist (automations.dump) restore into
#     vikunja-assist-db too.
#   * Same host: just restore. New host: copy the stack folder, restore the
#     backup's secrets/.env (or keep VIKUNJA_SECRET the same), `compose up -d`
#     once, then restore.
#   * Older backup into newer Vikunja is fine (it migrates on start); the other
#     way round is not.
# =============================================================================
set -euo pipefail

STACK_DIR=$(cd "$(dirname "$0")/.." && pwd)
cd "$STACK_DIR"
NAME=vikunja-projects
DB_CONTAINER=vikunja-db
ASSIST_DB=vikunja-assist-db                    # user + database: assist
APP_CONTAINERS=(vikunja vikunja-assist)        # stopped during restore, in this order

# --- settings: CLI > environment > .env > default ---------------------------
env_get() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 | tr -d '"'"'" || true; }
DIR=${BACKUP_DIR:-$(env_get BACKUP_DIR)}; DIR=${DIR:-./backups}
KEEP=${BACKUP_KEEP:-$(env_get BACKUP_KEEP)}; KEEP=${KEEP:-7}
SECRETS=0 QUIET=0 YES=0 CMD=backup FILE=

say()  { [ "$QUIET" = 1 ] || echo "[backup] $*" >&2; }
die()  { echo "[backup] ERROR: $*" >&2; exit 1; }
usage(){ sed -n '/^# USAGE/,/^# OUTPUT/p' "$0" | sed 's/^# \{0,1\}//; /^OUTPUT/d' >&2; exit 2; }

# --- parse arguments ---------------------------------------------------------
# The command word may appear anywhere (`-q restore FILE` == `restore FILE -q`).
CMD_SET=0
while [ $# -gt 0 ]; do
  case "$1" in
    backup|list|verify|restore|prune)
      if [ "$CMD_SET" = 0 ]; then CMD=$1; CMD_SET=1; shift; continue; fi ;;&
    help)              usage ;;
    -d|--dir)          DIR=${2:?--dir needs a value}; shift 2 ;;
    -k|--keep)         KEEP=${2:?--keep needs a value}; shift 2 ;;
    -s|--with-secrets) SECRETS=1; shift ;;
    -q|--quiet)        QUIET=1; shift ;;
    -y|--yes)          YES=1; shift ;;
    -h|--help)         usage ;;
    -*)                echo "unknown option: $1" >&2; usage ;;
    *)                 [ -z "$FILE" ] || usage; FILE=$1; shift ;;
  esac
done
[[ "$KEEP" =~ ^[0-9]+$ ]] || { echo "--keep must be a number" >&2; exit 2; }
case "$CMD" in verify|restore) [ -n "$FILE" ] || usage ;; *) [ -z "$FILE" ] || usage ;; esac
mkdir -p "$DIR"; DIR=$(cd "$DIR" && pwd)

# --- container engine --------------------------------------------------------
if command -v podman >/dev/null; then CE=podman
elif command -v docker >/dev/null; then CE=docker
else die "neither podman nor docker found"; fi
# Every engine call closes fd 9 (the lock): containers started here (restore)
# would otherwise inherit it and hold the lock for as long as they run.
ce() { "$CE" "$@" 9>&-; }
running() { [ "$(ce inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
need_db() { running "$DB_CONTAINER" || die "$DB_CONTAINER is not running (start the stack: podman-compose up -d)"; }

# Only one backup/restore/prune at a time per backup dir (cron + manual run).
lock() {
  command -v flock >/dev/null || return 0
  exec 9>"$DIR/.lock"
  flock -n 9 || { echo "[backup] another backup/restore is running on $DIR" >&2; exit 3; }
}

has_assist_db() { running "$ASSIST_DB"; }
# Name of our dump inside an archive (older backups: automations.dump), or nothing.
assist_dump_in() {
  local n; for n in assist.dump automations.dump; do
    tar -tzf "$1" "./$n" >/dev/null 2>&1 && { echo "./$n"; return; }
  done
}

backups() { ls -1t "$DIR"/$NAME-*.tar.gz 2>/dev/null || true; }   # newest first

# --- commands ----------------------------------------------------------------
do_prune() {
  [ "$KEEP" -gt 0 ] || return 0
  backups | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -f -- "$old"; say "pruned $(basename "$old")"
  done
}

do_backup() {
  need_db; lock
  # Space check: the dump is smaller than the live DB, so this is conservative.
  local db_kb files_kb free_kb
  db_kb=$(ce exec "$DB_CONTAINER" psql -U vikunja -d vikunja -tAc "select pg_database_size('vikunja')/1024")
  files_kb=$(du -sk data/vikunja/files 2>/dev/null | cut -f1); files_kb=${files_kb:-0}
  free_kb=$(df -Pk "$DIR" | awk 'NR==2{print $4}')
  [ "$free_kb" -gt $(( (db_kb + files_kb) * 2 + 51200 )) ] ||
    die "not enough free space in $DIR ($((free_kb/1024)) MB free, need ~$(( ((db_kb+files_kb)*2+51200)/1024 )) MB)"

  local ts out stage
  ts=$(date +%Y%m%d-%H%M%S)
  out="$DIR/$NAME-$ts.tar.gz"
  stage=$(mktemp -d "$DIR/.stage-XXXXXX")
  # Expanded now (double quotes): the locals are gone by the time EXIT fires.
  trap "rm -rf '$stage' '$out.part'" EXIT
  umask 077                                    # archive holds password hashes

  say "dumping database ($((db_kb/1024)) MB)"
  ce exec "$DB_CONTAINER" pg_dump -U vikunja -d vikunja -Fc >"$stage/db.dump"
  if has_assist_db; then
    say "dumping assist database"
    ce exec "$ASSIST_DB" pg_dump -U assist -d assist -Fc >"$stage/assist.dump"
  else
    say "WARNING: $ASSIST_DB is not running -- backing up without it"
  fi
  say "copying attachments ($((files_kb/1024)) MB)"
  mkdir -p "$stage/files"
  [ -d data/vikunja/files ] && cp -a data/vikunja/files/. "$stage/files/"
  cp workspace.yml "$stage/" 2>/dev/null || true
  if [ "$SECRETS" = 1 ]; then
    say "including secrets (.env, data/assist)"
    mkdir -p "$stage/secrets"
    cp .env "$stage/secrets/" 2>/dev/null || true
    [ -d data/assist ] && cp -a data/assist "$stage/secrets/assist"
  fi
  {
    echo "stack:     $NAME"
    echo "created:   $(date -Iseconds)"
    echo "host:      $(hostname)"
    echo "vikunja:   $(ce inspect -f '{{.Config.Image}}' vikunja 2>/dev/null || echo '?')"
    echo "postgres:  $(ce exec "$DB_CONTAINER" postgres --version)"
    echo "secrets:   $([ "$SECRETS" = 1 ] && echo included || echo no)"
    echo "db_bytes:  $(stat -c %s "$stage/db.dump")"
  } >"$stage/manifest.txt"

  tar -czf "$out.part" -C "$stage" .
  mv "$out.part" "$out"
  say "wrote $out ($(du -h --apparent-size "$out" | cut -f1))"
  do_prune
  echo "$out"
}

do_list() {
  local f
  backups | while read -r f; do
    say "$(du -h --apparent-size "$f" | cut -f1)	$(basename "$f")"
    echo "$f"
  done
}

do_verify() {
  [ -f "$FILE" ] || die "no such file: $FILE"
  tar -tzf "$FILE" >/dev/null || die "$FILE is not a readable tar.gz"
  tar -xzOf "$FILE" ./db.dump >/dev/null 2>&1 || die "$FILE has no db.dump"
  need_db
  # pg_restore --list parses the whole dump without touching the database.
  local n
  n=$(tar -xzOf "$FILE" ./db.dump | ce exec -i "$DB_CONTAINER" pg_restore --list | grep -c ' TABLE DATA ') ||
    die "db.dump in $FILE is corrupt"
  local ad; ad=$(assist_dump_in "$FILE")
  if [ -n "$ad" ]; then
    tar -xzOf "$FILE" "$ad" | ce exec -i "$DB_CONTAINER" pg_restore --list >/dev/null ||
      die "${ad#./} in $FILE is corrupt"
    extra=" + assist database"
  fi
  say "OK: $(basename "$FILE") -- $n tables${extra:-}"
  [ "$QUIET" = 1 ] || tar -xzOf "$FILE" ./manifest.txt 2>/dev/null | sed 's/^/[backup]   /' >&2
}

do_restore() {
  do_verify
  lock
  if [ "$YES" != 1 ]; then
    [ -t 0 ] || die "restore needs --yes when not run interactively"
    echo "This REPLACES all current Vikunja data (database + attachments) with" >&2
    echo "  $FILE" >&2
    read -r -p "Type 'restore' to continue: " ans
    [ "$ans" = restore ] || die "cancelled"
  fi
  say "stopping ${APP_CONTAINERS[*]}"
  ce stop "${APP_CONTAINERS[@]}" >/dev/null 2>&1 || true
  # Whatever happens next, bring the app back up.
  trap 'ce start "${APP_CONTAINERS[@]}" >/dev/null 2>&1 || true' EXIT

  say "restoring database"
  tar -xzOf "$FILE" ./db.dump |
    ce exec -i "$DB_CONTAINER" pg_restore -U vikunja -d vikunja --clean --if-exists --no-owner --single-transaction

  local ad; ad=$(assist_dump_in "$FILE")
  if [ -n "$ad" ]; then
    if has_assist_db; then
      say "restoring assist database"
      tar -xzOf "$FILE" "$ad" |
        ce exec -i "$ASSIST_DB" pg_restore -U assist -d assist --clean --if-exists --no-owner --role=assist --single-transaction
    else
      say "skipping assist database ($ASSIST_DB is not running: \`compose up -d\` first, then restore again)"
    fi
  fi

  say "restoring attachments"
  mkdir -p data/vikunja/files
  find data/vikunja/files -mindepth 1 -delete
  tar -xzf "$FILE" -C data/vikunja/files --strip-components=2 ./files 2>/dev/null || true

  say "starting ${APP_CONTAINERS[*]}"
  ce start "${APP_CONTAINERS[@]}" >/dev/null
  trap - EXIT
  say "restored. workspace.yml/.env in the archive were NOT applied -- copy them by hand if needed."
}

case "$CMD" in
  backup)  do_backup ;;
  list)    do_list ;;
  verify)  do_verify ;;
  restore) do_restore ;;
  prune)   lock; do_prune ;;
esac
