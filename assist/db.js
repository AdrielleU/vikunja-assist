// Our own database -- the separate vikunja-assist-db container (Postgres,
// same image as vikunja-db). Vikunja's database is never touched.
// Tables are created here on first connect (MIGRATIONS, tracked in
// schema_version): existing tables are left as they are.
//
// Secrets stored here (Google refresh tokens, each person's Vikunja key) are
// encrypted with a key derived from WEBHOOK_SECRET, so a database dump on its
// own (backup-app.sh without --with-secrets) does not expose them.
// Changing WEBHOOK_SECRET makes them unreadable: people then reconnect.
import crypto from 'node:crypto';
import pg from 'pg';

const { ASSIST_DB_HOST = 'vikunja-assist-db', ASSIST_DB_USER = 'assist', ASSIST_DB_NAME = 'assist', ASSIST_DB_PASSWORD, WEBHOOK_SECRET = '' } = process.env;

let pool = null;
let ready = null;

const MIGRATIONS = [
  // 1: Google Calendar sync accounts, one per Vikunja user.
  `create table google_accounts (
     vikunja_user_id   integer primary key,
     username          text not null,
     google_email      text,
     calendar_id       text,
     refresh_token_enc text not null,
     vikunja_key_enc   text not null,
     status            text not null default 'ok',   -- ok | needs_reconnect
     last_error        text,
     last_sync_at      timestamptz,
     last_result       jsonb,
     connected_at      timestamptz not null default now()
   )`,
  // 2: inbound webhooks (inbound.js): outside systems POST to /in/<token> and a
  // task lands in a project's kanban column. Tokens are looked up by hash and
  // kept sealed so their owner can see the URL again.
  `create table inbound_hooks (
     id          serial primary key,
     name        text not null,
     token_hash  text not null unique,
     token_enc   text not null,
     owner_id    integer not null,
     owner_name  text not null,
     project_id  integer not null,
     bucket_id   integer,                 -- default status (kanban column); null = project default
     title_tpl   text not null default '',
     desc_tpl    text not null default '',
     key_tpl     text not null default '', -- same key again = update that task, not a new one
     enabled     boolean not null default true,
     created_at  timestamptz not null default now()
   );
   create table inbound_items (
     hook_id  integer not null references inbound_hooks on delete cascade,
     ext_key  text not null,
     task_id  integer not null,
     primary key (hook_id, ext_key)
   );
   create table inbound_log (
     id       bigserial primary key,
     hook_id  integer not null references inbound_hooks on delete cascade,
     at       timestamptz not null default now(),
     ok       boolean not null,
     action   text,
     status   text,
     task_id  integer,
     error    text
   );
   create index inbound_log_hook on inbound_log (hook_id, id desc)`,
];

export const enabled = () => !!ASSIST_DB_PASSWORD;
let connected = false;
export const isReady = () => connected;

// Connect + migrate, retrying until the DB is up. Resolves to the pool.
export function db() {
  if (!enabled()) return Promise.reject(new Error('ASSIST_DB_PASSWORD is not set'));
  ready ??= (async () => {
    for (let i = 0; ; i++) {
      try {
        pool = new pg.Pool({ host: ASSIST_DB_HOST, user: ASSIST_DB_USER, database: ASSIST_DB_NAME, password: ASSIST_DB_PASSWORD, max: 4 });
        await pool.query('create table if not exists schema_version (version integer not null)');
        const { rows } = await pool.query('select coalesce(max(version), 0) as v from schema_version');
        for (let v = rows[0].v; v < MIGRATIONS.length; v++) {
          await pool.query('begin');
          await pool.query(MIGRATIONS[v]);
          await pool.query('insert into schema_version values ($1)', [v + 1]);
          await pool.query('commit');
          console.log(`[db] migrated to version ${v + 1}`);
        }
        console.log(`[db] ${ASSIST_DB_NAME} database ready on ${ASSIST_DB_HOST}`);
        connected = true;
        return pool;
      } catch (e) {
        await pool?.end().catch(() => {});
        if (i % 6 === 0) console.error(`[db] not ready (${e.message}) -- retrying`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  })();
  return ready;
}

export async function query(sql, params) {
  return (await db()).query(sql, params);
}

// ---- encryption at rest (AES-256-GCM)
const KEY = crypto.hkdfSync('sha256', WEBHOOK_SECRET, 'vikunja-automations', 'secrets-at-rest-v1', 32);

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}

export function open(sealed) {
  const [v, iv, tag, body] = String(sealed).split('.');
  if (v !== 'v1') throw new Error('unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(KEY), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
}

export async function close() {
  await pool?.end().catch(() => {});
}
