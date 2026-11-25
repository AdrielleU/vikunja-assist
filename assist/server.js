// vikunja-assist service (started by start.mjs after setup): webhook receiver +
// rules runner for Vikunja, plus Google Calendar sync. Node 24 + pg.
//
//   POST /webhook   Vikunja delivers here (signed with WEBHOOK_SECRET)
//   GET  /health    liveness + bot identity
//   GET  /rules     loaded rules
//   GET  /log?n=50  recent events and the actions rules took -- the audit trail,
//                   since Vikunja keeps no webhook delivery log and never retries
//   POST /sync      wire up new projects now instead of waiting for the timer
//   /log, /rules and /sync need `Authorization: Bearer <WEBHOOK_SECRET>` (admin).
//
// Google Calendar sync (google.js; each person authenticates with their own
// Vikunja key -- `vk google ...` does all of this):
//   GET  /google/config      public: is it enabled, OAuth client id
//   POST /google/connect     {code, code_verifier, redirect_uri} from the browser sign-in
//   GET  /google/status      my connection + last sync result
//   POST /google/sync        sync my calendar now
//   POST /google/disconnect  {delete_calendar?: bool}
//   GET  /google/accounts    admin: everyone's connection status
//
// Inbound webhooks + kanban statuses (inbound.js; `vk hook ...`, `vk move`, or the page at /hooks):
//   POST /in/<token>[/<status>]        public, the token is the secret: make/update a task
//   GET  /hooks                        the hooks page (sign in with your Vikunja key)
//   GET|POST /api/hooks, PATCH|DELETE /api/hooks/<id>, GET /api/hooks/<id>/log
//   GET  /api/projects/<id>/board      statuses (kanban buckets) with their tasks
//   POST /api/tasks/<id>/move {status} POST /api/tasks/<id>/link {parent}
//   /api/* authenticate with the person's own Vikunja key.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient, PRIORITY } from './vikunja.js';
import * as google from './google.js';
import * as store from './db.js';
import * as inbound from './inbound.js';

const { VIKUNJA_URL = 'http://vikunja:3456', WEBHOOK_SECRET, DATA_DIR = './data', PORT = '8080', TOKENS_FILE = '/data/tokens.json' } = process.env;

// Tokens are created by setup.mjs (data/assist/tokens.json).
// Env vars override the file, for running this service outside the stack.
// The file is re-read every few seconds: on a fresh install this service waits
// here until setup has written it, and rotated tokens are picked up live.
let VIKUNJA_TOKEN = null, SYNC_TOKEN = null, api = null, admin = null, bot = null, tokensMtime = -1;
if (!WEBHOOK_SECRET) console.warn('[automations] WEBHOOK_SECRET is not set -- accepting unsigned webhooks.');

fs.mkdirSync(DATA_DIR, { recursive: true });
const EVENTS = path.join(DATA_DIR, 'events.jsonl');
const ACTIONS = path.join(DATA_DIR, 'actions.jsonl');
const STATE = path.join(DATA_DIR, 'task-state.json');
// Custom rules (RULES_FILE, mounted from ./rules) if present, else the built-in ones.
const RULES = fs.existsSync(process.env.RULES_FILE || '') ? new URL(`file://${path.resolve(process.env.RULES_FILE)}`) : new URL('./rules.js', import.meta.url);

function loadTokens() {
  let mtime = 0, file = {};
  try { mtime = fs.statSync(TOKENS_FILE).mtimeMs; } catch {}
  if (mtime === tokensMtime) return;
  tokensMtime = mtime;
  try { file = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch {}
  const botToken = process.env.VIKUNJA_TOKEN || file.automation_bot || null;
  const syncToken = process.env.SYNC_TOKEN || file.sync || null;
  if (botToken === VIKUNJA_TOKEN && syncToken === SYNC_TOKEN) return;
  VIKUNJA_TOKEN = botToken; SYNC_TOKEN = syncToken; bot = null;
  api = botToken ? createClient(VIKUNJA_URL, botToken) : null;
  inbound.init({ getBot: () => api });
  admin = syncToken ? createClient(VIKUNJA_URL, syncToken) : null;
  if (botToken) { console.log('[automations] tokens loaded'); whoAmI(); syncProjects(); }
}

async function whoAmI() {
  if (bot || !api) return bot;
  try { bot = await api.me(); console.log(`[automations] acting as ${bot.username} (#${bot.id})`); }
  catch (e) { console.error(`[automations] cannot reach Vikunja as bot yet: ${e.message}`); }
  return bot;
}

// ---- task state, to detect transitions (Vikunja sends only the new state)
let taskState = {};
try { taskState = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
let stateDirty = false;
setInterval(() => { if (stateDirty) { fs.writeFileSync(STATE, JSON.stringify(taskState)); stateDirty = false; } }, 2000).unref();
const snapshot = (t) => ({ done: t.done, priority: t.priority, bucket_id: t.bucket_id, project_id: t.project_id,
  assignees: (t.assignees || []).map((a) => a.id), due_date: t.due_date, title: t.title });

// ---- rules, hot-reloaded on change
let rules = []; let rulesMtime = 0;
async function loadRules() {
  const mtime = fs.statSync(RULES).mtimeMs;
  if (mtime === rulesMtime) return rules;
  try {
    rules = (await import(`${RULES.href}?v=${mtime}`)).default;
    rulesMtime = mtime;
    console.log(`[automations] loaded ${rules.length} rules`);
  } catch (e) { console.error(`[automations] rules.js failed to load, keeping previous rules: ${e.message}`); }
  return rules;
}

// Audit logs rotate at LOG_MAX_MB (default 10): the current file plus one
// older `.1`, so they can never fill the disk.
const LOG_MAX = Number(process.env.LOG_MAX_MB || 10) * 1024 * 1024;
const append = (file, obj) => {
  try { if (fs.statSync(file).size > LOG_MAX) fs.renameSync(file, `${file}.1`); } catch {}
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
};
const tail = (file, n) => {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
};

let queue = Promise.resolve();

// Belt and braces: drop repeat deliveries of the same event (e.g. a webhook
// left on a child project by an older version of the sync).
const seen = new Map();
function isDuplicate(evt) {
  const d = evt.data || {};
  const key = [evt.event_name, evt.time, d.task?.id, d.comment?.id, d.assignee?.id, d.project?.id].join('|');
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 300_000) seen.delete(k); else break;
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

async function handleEvent(evt) {
  const data = evt.data || {};
  const task = data.task;
  const doer = data.doer;
  append(EVENTS, { event: evt.event_name, task: task && { id: task.id, identifier: task.identifier, title: task.title }, doer: doer?.username });

  const me = await whoAmI();
  const previous = task ? taskState[task.id] ?? null : null;
  if (task) { taskState[task.id] = snapshot(task); stateDirty = true; }
  if (evt.event_name === 'task.deleted' && task) delete taskState[task.id];
  if (evt.event_name.startsWith('task.')) scheduleGoogleSync();
  if (!api) return; // no tokens yet (setup still running): log only
  if (me && doer?.id === me.id) return; // our own change: never trigger rules from it

  for (const rule of await loadRules()) {
    const on = [].concat(rule.on);
    if (!on.includes(evt.event_name) && !on.includes('*')) continue;
    const ctx = { event: evt.event_name, task, doer, data, api, PRIORITY, previous, state: taskState };
    try {
      if (rule.when && !(await rule.when(ctx))) continue;
      const result = await rule.then(ctx);
      append(ACTIONS, { rule: rule.name, event: evt.event_name, task: task?.id, ok: true, result: result ?? null });
      console.log(`[rule] ${rule.name} -> ${result ?? 'ok'}`);
    } catch (e) {
      append(ACTIONS, { rule: rule.name, event: evt.event_name, task: task?.id, ok: false, error: e.message });
      console.error(`[rule] ${rule.name} FAILED: ${e.message}`);
    }
  }
}

function validSignature(raw, header) {
  if (!WEBHOOK_SECRET) return true;
  if (!header) return false;
  const mac = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest();
  const given = String(header).trim().replace(/^sha256=/, '');
  for (const enc of ['hex', 'base64']) {
    const b = Buffer.from(given, enc);
    if (b.length === mac.length && crypto.timingSafeEqual(b, mac)) return true;
  }
  return false;
}

// ---- project sync
// Vikunja webhooks and bot access are per project, and there is no
// "project created" event. So every SYNC_INTERVAL seconds, using the admin's
// narrowly-scoped sync token: share each project with the bot (read & write)
// and make sure it has our webhook. New projects are wired up within a minute.
const { BOT_USERNAME = 'bot-automation', WEBHOOK_TARGET = 'http://vikunja-assist:8080/webhook', SYNC_INTERVAL = '60' } = process.env;
// Our webhooks from before the rename to vikunja-assist: removed by the sync.
const OLD_TARGETS = ['http://vikunja-automations:8080/webhook'].filter((t) => t !== WEBHOOK_TARGET);
const PROJECT_EVENTS = ['task.created', 'task.updated', 'task.deleted', 'task.assignee.created', 'task.assignee.deleted',
  'task.comment.created', 'task.comment.edited', 'task.comment.deleted', 'task.attachment.created', 'task.attachment.deleted',
  'task.relation.created', 'task.relation.deleted', 'project.updated', 'project.deleted', 'project.shared.user', 'project.shared.team'];
let lastSync = null;

async function syncProjects() {
  if (!admin) return;
  const summary = { at: new Date().toISOString(), projects: 0, shared: [], hooked: [], errors: [] };
  try {
    const projects = [];
    for (let page = 1; page < 100; page++) {
      const batch = await admin.call('GET', `/projects?per_page=50&page=${page}`);
      if (!batch?.length) break;
      projects.push(...batch);
      if (batch.length < 50) break;
    }
    // Top-level projects only: Vikunja fires a project's webhooks for all its
    // descendants too, and sharing is inherited, so hooking children would
    // deliver every event 2-3 times. (id <= 0 are saved filters.)
    for (const p of projects.filter((x) => x.id > 0 && !x.is_archived && !x.parent_project_id)) {
      summary.projects++;
      try {
        const users = (await admin.call('GET', `/projects/${p.id}/users`)) || [];
        if (!users.some((u) => u.username === BOT_USERNAME)) {
          await admin.call('PUT', `/projects/${p.id}/users`, { username: BOT_USERNAME, permission: 1 });
          summary.shared.push(p.title);
        }
        const hooks = (await admin.call('GET', `/projects/${p.id}/webhooks`)) || [];
        for (const h of hooks.filter((x) => OLD_TARGETS.includes(x.target_url))) {
          await admin.call('DELETE', `/projects/${p.id}/webhooks/${h.id}`).then(
            () => (summary.unhooked ??= []).push(p.title),
            (e) => summary.errors.push(`${p.title}: removing old webhook: ${e.message}`));
        }
        if (!hooks.some((h) => h.target_url === WEBHOOK_TARGET)) {
          await admin.call('PUT', `/projects/${p.id}/webhooks`, { target_url: WEBHOOK_TARGET, events: PROJECT_EVENTS, secret: WEBHOOK_SECRET || '' });
          summary.hooked.push(p.title);
        }
      } catch (e) { summary.errors.push(`${p.title}: ${e.message}`); }
    }
  } catch (e) { summary.errors.push(e.message); }
  lastSync = summary;
  if (summary.shared.length || summary.hooked.length || summary.unhooked?.length || summary.errors.length) {
    append(ACTIONS, { rule: 'project-sync', ok: !summary.errors.length, result: summary });
    console.log(`[sync] ${JSON.stringify(summary)}`);
  }
}

// ---- Google Calendar sync scheduling: soon after any task change (debounced),
// plus a full pass every GOOGLE_SYNC_MINUTES -- which also catches anything a
// webhook can't report (personal projects, missed deliveries, edits in Google).
const { GOOGLE_SYNC_MINUTES = '5' } = process.env;
let googleTimer = null;
function scheduleGoogleSync(delayMs = 10_000) {
  if (!google.enabled() || googleTimer) return;
  googleTimer = setTimeout(() => {
    googleTimer = null;
    google.syncAll().catch((e) => console.error(`[google] sync failed: ${e.message}`));
  }, delayMs);
}

const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body, null, 2)); };

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// Admin endpoints: Bearer WEBHOOK_SECRET (scripts/assist.sh sends it).
function isAdmin(req) {
  if (!WEBHOOK_SECRET) return true;
  const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(WEBHOOK_SECRET);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// Inbound bodies: JSON, form data, or anything else as {text}.
function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large (256 KB max)'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const type = String(req.headers['content-type'] || '');
      if (!raw.trim()) return resolve({});
      if (type.includes('application/x-www-form-urlencoded')) return resolve(Object.fromEntries(new URLSearchParams(raw)));
      try { resolve(JSON.parse(raw)); } catch {
        if (type.includes('json')) return reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
        resolve({ text: raw });
      }
    });
    req.on('error', reject);
  });
}

const HOOKS_PAGE = new URL('./hooks.html', import.meta.url);
async function apiRoute(req, res, url) {
  if (!store.enabled()) return json(res, 503, { error: 'inbound hooks need our database: set ASSIST_DB_PASSWORD in .env' });
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['in', token, status?] | ['api', ...]
  if (parts[0] === 'in') {
    if (req.method !== 'POST' && req.method !== 'PUT') return json(res, 405, { error: 'POST to this URL' });
    const body = await readBody(req);
    const r = await inbound.deliver(parts[1] || '', parts.slice(2).join('/') || null, body, Object.fromEntries(url.searchParams));
    return json(res, r.action === 'created' ? 201 : 200, r);
  }
  const { user, key } = await google.authenticate(req);
  const [, a, id, b] = parts;
  const route = `${req.method} ${a}${id ? '/:id' : ''}${b ? `/${b}` : ''}`;
  switch (route) {
    case 'GET whoami': return json(res, 200, user);
    case 'GET hooks': return json(res, 200, await inbound.listHooks(req, user, key));
    case 'POST hooks': return json(res, 201, await inbound.createHook(req, user, key, await readJson(req)));
    case 'PATCH hooks/:id': return json(res, 200, await inbound.updateHook(req, user, key, id, await readJson(req)));
    case 'DELETE hooks/:id': return json(res, 200, await inbound.deleteHook(user, key, id));
    case 'GET hooks/:id/log': return json(res, 200, await inbound.hookLog(user, key, id, Number(url.searchParams.get('n')) || 50));
    case 'GET presets': return json(res, 200, inbound.PRESETS);
    case 'GET projects': return json(res, 200, await inbound.projectsFor(key));
    case 'GET projects/:id/board': return json(res, 200, await inbound.boardFor(key, Number(id)));
    case 'POST tasks/:id/move': return json(res, 200, await inbound.moveFor(key, id, (await readJson(req)).status));
    case 'POST tasks/:id/link': return json(res, 200, await inbound.linkFor(key, id, (await readJson(req)).parent));
  }
  return json(res, 404, { error: 'not found' });
}

async function googleRoute(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /google/config') return json(res, 200, google.publicConfig());
  if (!google.enabled()) return json(res, 503, { error: 'Google Calendar sync is not set up on this server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / ASSIST_DB_PASSWORD in .env)' });
  if (route === 'GET /google/accounts') {
    if (!isAdmin(req)) return json(res, 401, { error: 'admin only' });
    return json(res, 200, await google.listAccounts());
  }
  const { user, key } = await google.authenticate(req);
  if (route === 'POST /google/connect') {
    const b = await readJson(req);
    if (!b.code || !b.code_verifier || !b.redirect_uri) return json(res, 400, { error: 'need code, code_verifier and redirect_uri' });
    const result = await google.connect({ user, vikunjaKey: key, code: b.code, codeVerifier: b.code_verifier, redirectUri: b.redirect_uri });
    append(ACTIONS, { rule: 'google-connect', ok: true, result: { user: user.username } });
    return json(res, 200, { ...google.statusOf(await google.getAccount(user.id)), sync: result });
  }
  if (route === 'GET /google/status') return json(res, 200, google.statusOf(await google.getAccount(user.id)) || { connected: false });
  if (route === 'POST /google/sync') {
    if (!(await google.getAccount(user.id))) return json(res, 404, { error: 'not connected -- run `vk google connect`' });
    return json(res, 200, await google.syncAccount(user.id));
  }
  if (route === 'POST /google/disconnect') {
    const b = await readJson(req);
    const r = await google.disconnect(user.id, { deleteCalendar: !!b.delete_calendar });
    append(ACTIONS, { rule: 'google-disconnect', ok: true, result: { user: user.username, ...r } });
    return json(res, 200, r);
  }
  return json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, bot: bot?.username ?? null, rules: rules.length, last_sync: lastSync, db: store.isReady(), google: google.enabled() });
  if (req.method === 'GET' && (url.pathname === '/hooks' || url.pathname === '/hooks/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return fs.createReadStream(HOOKS_PAGE).pipe(res);
  }
  if (url.pathname.startsWith('/in/') || url.pathname.startsWith('/api/')) {
    return apiRoute(req, res, url).catch((e) => {
      if (!e.status || e.status >= 500) console.error(`[inbound] ${req.method} ${url.pathname.replace(/\/in\/[^/]+/, '/in/***')}: ${e.message}`);
      json(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 500, { error: e.message });
    });
  }
  if (url.pathname.startsWith('/google/')) {
    return googleRoute(req, res, url).catch((e) => {
      if (!e.status || e.status >= 500) console.error(`[google] ${req.method} ${url.pathname}: ${e.message}`);
      json(res, e.status && e.status < 600 ? e.status : 500, { error: e.message });
    });
  }
  if (['/sync', '/rules', '/log'].includes(url.pathname) && !isAdmin(req)) return json(res, 401, { error: 'admin only: Authorization: Bearer <WEBHOOK_SECRET>' });
  if (req.method === 'POST' && url.pathname === '/sync') return syncProjects().then(() => json(res, 200, lastSync));
  if (req.method === 'GET' && url.pathname === '/rules') return loadRules().then((r) => json(res, 200, r.map((x) => ({ name: x.name, on: x.on }))));
  if (req.method === 'GET' && url.pathname === '/log') {
    const n = Math.min(Number(url.searchParams.get('n')) || 50, 1000);
    return json(res, 200, { events: tail(EVENTS, n), actions: tail(ACTIONS, n) });
  }
  if (req.method === 'POST' && url.pathname === '/webhook') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (!validSignature(raw, req.headers['x-vikunja-signature'])) {
        append(EVENTS, { rejected: 'bad signature' });
        return json(res, 401, { error: 'bad signature' });
      }
      let evt;
      try { evt = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'invalid json' }); }
      // Answer immediately: Vikunja delivers once, with a timeout, and never retries.
      json(res, 200, { ok: true });
      if (isDuplicate(evt)) return;
      // One event at a time, in arrival order: avoids write collisions and
      // keeps transition detection (`previous`) consistent.
      queue = queue.then(() => handleEvent(evt)).catch((e) => console.error(`[automations] ${e.stack}`));
    });
    return;
  }
  json(res, 404, { error: 'not found' });
}).listen(Number(PORT), () => {
  console.log(`[automations] listening on :${PORT}`);
  loadRules();
  loadTokens();
  if (!api) console.log(`[automations] waiting for ${TOKENS_FILE} from setup...`);
  setInterval(loadTokens, 5000).unref();
  setInterval(syncProjects, Number(SYNC_INTERVAL) * 1000).unref();
  // Our database: connect + migrate now (retries in the background), so a
  // problem shows in the log at start rather than at first use.
  if (store.enabled()) store.db();
  if (google.enabled()) {
    store.db().then(() => { console.log(`[google] calendar sync on, every ${GOOGLE_SYNC_MINUTES} min + after task changes`); scheduleGoogleSync(15_000); });
    setInterval(() => scheduleGoogleSync(0), Number(GOOGLE_SYNC_MINUTES) * 60_000).unref();
  } else {
    console.log('[google] calendar sync off (set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and ASSIST_DB_PASSWORD to enable)');
  }
});

// Node as PID 1 ignores SIGTERM by default, so `stop` would wait out the grace
// period and SIGKILL. Finish in-flight events, persist task state, exit.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[automations] ${sig}: shutting down`);
    server.close();
    const exit = () => { try { fs.writeFileSync(STATE, JSON.stringify(taskState)); } finally { store.close().finally(() => process.exit(0)); } };
    Promise.race([queue, new Promise((r) => setTimeout(r, 5000))]).then(exit, exit);
  });
}
