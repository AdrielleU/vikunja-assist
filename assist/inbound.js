// Inbound webhooks and kanban helpers -- a small n8n "Webhook node" for Vikunja.
//
// A hook = a secret URL tied to a project and a default status (kanban column).
// Anything that POSTs to it (Claude Code, a form, a script, GitHub...) makes a
// task there; the URL is the secret, like n8n's webhook URLs.
//
//   POST /in/<token>            new task in the hook's default status
//   POST /in/<token>/<status>   ...in that status instead ("done", "Doing", "in-progress", a bucket id)
//
// Body: JSON (or form data, or plain text -> {text}). The task's title,
// description and key come from the hook's templates: {{path.to.field}},
// alternatives {{title||message}}, filters {{cwd|basename}} {{x|json}} {{x|firstline}}.
// Optional fields in the body or query: priority (0-5 or low..now), due (ISO date).
// With a key template, a repeat of the same key doesn't make a new task: it
// comments on the existing one and, if the URL names a status, moves it there.
//
// Managing hooks and moving tasks between statuses (people's keys can't read
// buckets) is done by the bot, after checking with the caller's OWN key that
// they may: write on the project to create/move, admin on it (or owning the
// hook) to change or delete someone else's hook. The bot only reaches projects
// shared with it -- every org project; not people's personal ones (Inbox).
import crypto from 'node:crypto';
import { createClient } from './vikunja.js';
import * as store from './db.js';

const { VIKUNJA_URL = 'http://vikunja:3456', ASSIST_PUBLIC_URL = '' } = process.env;
let getBot = () => null;
export function init(opts) { getBot = opts.getBot; }

const fail = (status, message) => Object.assign(new Error(message), { status });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

export const PRESETS = {
  generic: {
    title_tpl: '{{title||subject||message||text||name||event}}',
    desc_tpl: '',
    key_tpl: '',
  },
  // Claude Code hooks send {session_id, cwd, hook_event_name, message, ...} on stdin.
  // One task per session; each notification is a comment on it.
  'claude-code': {
    title_tpl: 'Claude Code: {{cwd|basename}}',
    desc_tpl: '{{hook_event_name}}: {{message||last_assistant_message||reason}}\ndir: {{cwd}}\nsession: {{session_id}}',
    key_tpl: '{{session_id}}',
  },
};

// ---------------------------------------------------------------- templates
const FILTERS = {
  basename: (v) => String(v).split(/[\\/]/).filter(Boolean).pop() ?? '',
  json: (v) => JSON.stringify(v, null, 2),
  firstline: (v) => String(v).split('\n')[0],
  upper: (v) => String(v).toUpperCase(),
  lower: (v) => String(v).toLowerCase(),
  trim: (v) => String(v).trim(),
};
const get = (obj, path) => (path === '.' || path === '' ? obj : path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj));
const str = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function render(tpl, data) {
  return String(tpl || '').replace(/\{\{\s*([^}]*?)\s*\}\}/g, (_, expr) => {
    const [altPart, ...filters] = expr.replace(/\|\|/g, '\0').split('|').map((s) => s.trim());
    let v;
    for (const alt of altPart.split('\0').map((s) => s.trim())) {
      v = get(data, alt);
      if (v != null && v !== '') break;
    }
    if (v == null || v === '') return '';
    for (const f of filters) if (FILTERS[f]) v = FILTERS[f](v);
    return str(v);
  });
}
export function checkTemplate(tpl) {
  for (const m of String(tpl || '').matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
    for (const f of m[1].replace(/\|\|/g, '\0').split('|').slice(1).map((s) => s.trim())) {
      if (!FILTERS[f]) throw fail(400, `unknown filter "${f}" in ${m[0]} -- use ${Object.keys(FILTERS).join(', ')}`);
    }
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// Vikunja descriptions and comments are HTML.
const html = (text) => `<p>${esc(text).replace(/\n/g, '<br>')}</p>`;

// ---------------------------------------------------------------- kanban (as the bot)
function bot() {
  const b = getBot();
  if (!b) throw fail(503, 'not ready yet: setup has not created the bot token (see `podman-compose logs vikunja-assist`)');
  return b;
}

async function botCan(projectId) {
  try { await bot().call('GET', `/projects/${projectId}`); } catch (e) {
    if (e.status === 403 || e.status === 404) {
      throw fail(400, `project ${projectId} isn't shared with the automation bot -- hooks and statuses work on org projects (from workspace.yml or under one), not personal ones like Inbox`);
    }
    throw e;
  }
}

/** The project's kanban view and its buckets (= statuses), in board order. */
export async function board(projectId, { withTasks = false } = {}) {
  await botCan(projectId);
  const views = (await bot().call('GET', `/projects/${projectId}/views`)) || [];
  const view = views.filter((v) => v.view_kind === 'kanban').sort((a, b) => a.position - b.position)[0];
  if (!view) throw fail(400, `project ${projectId} has no kanban view`);
  const raw = withTasks
    ? (await bot().call('GET', `/projects/${projectId}/views/${view.id}/tasks`)) || []
    : (await bot().call('GET', `/projects/${projectId}/views/${view.id}/buckets`)) || [];
  const buckets = raw.sort((a, b) => a.position - b.position).map((b) => ({
    id: b.id, title: b.title, default: b.id === view.default_bucket_id, done: b.id === view.done_bucket_id,
    ...(withTasks ? { tasks: (b.tasks || []).map((t) => ({ id: t.id, title: t.title, done: t.done })) } : {}),
  }));
  return { project_id: projectId, view_id: view.id, buckets };
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
/** A status by bucket id, title, or slug ("in-progress" = "In Progress"); "done"/"default" too. */
export function findBucket(b, ref) {
  if (ref == null || ref === '') return b.buckets.find((x) => x.default) || b.buckets[0];
  const r = String(ref);
  const hit = (/^\d+$/.test(r) && b.buckets.find((x) => x.id === Number(r)))
    || b.buckets.find((x) => norm(x.title) === norm(r))
    || (norm(r) === 'done' && b.buckets.find((x) => x.done))
    || (norm(r) === 'default' && b.buckets.find((x) => x.default));
  if (!hit) throw fail(400, `no status "${r}" -- this board has: ${b.buckets.map((x) => x.title).join(', ')}`);
  return hit;
}

export async function moveTask(taskId, projectId, ref) {
  const b = await board(projectId);
  const bucket = findBucket(b, ref);
  await bot().call('POST', `/projects/${projectId}/views/${b.view_id}/buckets/${bucket.id}/tasks`, { task_id: Number(taskId) });
  return bucket;
}

// ---------------------------------------------------------------- access checks (as the caller)
const asUser = (key) => createClient(VIKUNJA_URL, key);

async function projectPermission(key, projectId) {
  try { return await asUser(key).permission(`/projects/${projectId}`); } catch (e) {
    if (e.status === 403 || e.status === 404) throw fail(404, `no project ${projectId} (or not visible to you)`);
    throw e;
  }
}
async function needWrite(key, projectId) {
  if ((await projectPermission(key, projectId)) < 1) throw fail(403, 'you have read-only access to this project');
}
async function userTask(key, taskId) {
  try { return await asUser(key).call('GET', `/tasks/${Number(taskId)}`); } catch (e) {
    if (e.status === 403 || e.status === 404) throw fail(404, `no task ${taskId} (or not visible to you)`);
    throw e;
  }
}

// ---------------------------------------------------------------- hooks
function publicBase(req) {
  if (ASSIST_PUBLIC_URL) return ASSIST_PUBLIC_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

async function hookView(h, req, user, canEdit) {
  let token = null;
  try { token = store.open(h.token_enc); } catch {}
  const { rows } = await store.query(
    'select count(*)::int as n, max(at) as last_at, (array_agg(ok order by id desc))[1] as last_ok from inbound_log where hook_id = $1', [h.id]);
  return {
    id: h.id, name: h.name, project_id: h.project_id, bucket_id: h.bucket_id, enabled: h.enabled,
    title_tpl: h.title_tpl, desc_tpl: h.desc_tpl, key_tpl: h.key_tpl,
    owner: h.owner_name, mine: h.owner_id === user.id, can_edit: canEdit, created_at: h.created_at,
    url: token ? `${publicBase(req)}/in/${token}` : null,
    deliveries: rows[0].n, last_at: rows[0].last_at, last_ok: rows[0].last_ok,
  };
}

async function loadHook(id) {
  const { rows } = await store.query('select * from inbound_hooks where id = $1', [Number(id)]);
  if (!rows[0]) throw fail(404, `no hook ${id}`);
  return rows[0];
}
async function canEdit(h, user, key) {
  if (h.owner_id === user.id) return true;
  try { return (await projectPermission(key, h.project_id)) >= 2; } catch { return false; }
}

function cleanFields(b, { creating }) {
  const out = {};
  if (b.preset !== undefined) {
    const p = PRESETS[b.preset];
    if (!p) throw fail(400, `unknown preset "${b.preset}" -- use ${Object.keys(PRESETS).join(', ')}`);
    Object.assign(out, p);
  } else if (creating) Object.assign(out, PRESETS.generic);
  for (const k of ['title_tpl', 'desc_tpl', 'key_tpl']) {
    if (b[k] !== undefined) { checkTemplate(b[k]); out[k] = String(b[k]).slice(0, 2000); }
  }
  if (b.name !== undefined) {
    out.name = String(b.name).trim().slice(0, 100);
    if (!out.name) throw fail(400, 'name is empty');
  }
  if (b.enabled !== undefined) out.enabled = !!b.enabled;
  return out;
}

export async function listHooks(req, user, key) {
  // Hooks I own, plus hooks on any project I can see (org-shared).
  const visible = new Set((await asUser(key).all('/projects')).map((p) => p.id));
  const { rows } = await store.query('select * from inbound_hooks order by id');
  const out = [];
  for (const h of rows.filter((h) => h.owner_id === user.id || visible.has(h.project_id))) {
    out.push(await hookView(h, req, user, await canEdit(h, user, key)));
  }
  return out;
}

export async function createHook(req, user, key, b) {
  const projectId = Number(b.project_id);
  if (!projectId) throw fail(400, 'need project_id');
  if (!b.name) throw fail(400, 'need name');
  await needWrite(key, projectId);
  const bucket = findBucket(await board(projectId), b.status);
  const f = cleanFields(b, { creating: true });
  const token = `wh_${crypto.randomBytes(24).toString('base64url')}`;
  const { rows } = await store.query(
    `insert into inbound_hooks (name, token_hash, token_enc, owner_id, owner_name, project_id, bucket_id, title_tpl, desc_tpl, key_tpl)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [f.name, sha(token), store.seal(token), user.id, user.username, projectId, bucket.id, f.title_tpl, f.desc_tpl, f.key_tpl]);
  return hookView(rows[0], req, user, true);
}

export async function updateHook(req, user, key, id, b) {
  const h = await loadHook(id);
  if (!(await canEdit(h, user, key))) throw fail(403, `hook ${id} belongs to ${h.owner_name}; only they or a project admin can change it`);
  const f = cleanFields(b, { creating: false });
  if (b.project_id !== undefined && Number(b.project_id) !== h.project_id) {
    f.project_id = Number(b.project_id);
    await needWrite(key, f.project_id);
    if (b.status === undefined) b.status = null; // new board: its default status
  }
  if (b.status !== undefined) f.bucket_id = findBucket(await board(f.project_id ?? h.project_id), b.status).id;
  let token = null;
  if (b.rotate) { token = `wh_${crypto.randomBytes(24).toString('base64url')}`; f.token_hash = sha(token); f.token_enc = store.seal(token); }
  const keys = Object.keys(f);
  if (keys.length) {
    await store.query(`update inbound_hooks set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [h.id, ...keys.map((k) => f[k])]);
  }
  return hookView(await loadHook(id), req, user, true);
}

export async function deleteHook(user, key, id) {
  const h = await loadHook(id);
  if (!(await canEdit(h, user, key))) throw fail(403, `hook ${id} belongs to ${h.owner_name}; only they or a project admin can delete it`);
  await store.query('delete from inbound_hooks where id = $1', [h.id]);
  return { deleted: h.id, name: h.name };
}

export async function hookLog(user, key, id, n = 50) {
  const h = await loadHook(id);
  if (h.owner_id !== user.id) await projectPermission(key, h.project_id);
  const { rows } = await store.query('select at, ok, action, status, task_id, error from inbound_log where hook_id = $1 order by id desc limit $2', [h.id, Math.min(n, 100)]);
  return rows;
}

// ---------------------------------------------------------------- delivery
const PRIO = { unset: 0, low: 1, medium: 2, high: 3, urgent: 4, now: 5, do_now: 5 };
const parsePriority = (v) => (v == null || v === '' ? undefined : /^[0-5]$/.test(String(v)) ? Number(v) : PRIO[String(v).toLowerCase()]);
const parseDue = (v) => { if (!v) return undefined; const d = new Date(v); return isNaN(d) ? undefined : d.toISOString(); };

async function log(hookId, entry) {
  await store.query('insert into inbound_log (hook_id, ok, action, status, task_id, error) values ($1,$2,$3,$4,$5,$6)',
    [hookId, entry.ok, entry.action ?? null, entry.status ?? null, entry.task_id ?? null, entry.error ?? null]);
  await store.query('delete from inbound_log where hook_id = $1 and id < (select min(id) from (select id from inbound_log where hook_id = $1 order by id desc limit 100) x)', [hookId]);
}

// One delivery per hook at a time, so two quick events with the same key
// (Claude's Notification then Stop) can't both create a task.
const chains = new Map();
function serial(id, fn) {
  const next = (chains.get(id) || Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  chains.set(id, tail);
  tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
  return next;
}

export async function deliver(token, statusRef, body, query) {
  const { rows } = await store.query('select * from inbound_hooks where token_hash = $1', [sha(token)]);
  const h = rows[0];
  if (!h) throw fail(404, 'unknown hook');
  if (!h.enabled) throw fail(423, 'hook is disabled');
  return serial(h.id, async () => {
    try {
      const r = await deliverTo(h, statusRef, body, query);
      await log(h.id, { ok: true, ...r });
      return { ok: true, ...r };
    } catch (e) {
      await log(h.id, { ok: false, status: statusRef, error: e.message }).catch(() => {});
      throw e;
    }
  });
}

async function deliverTo(h, statusRef, body, query) {
  const data = { ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}), body, query, hook: { name: h.name } };
  const title = (render(h.title_tpl, data).replace(/\s+/g, ' ').trim() || `${h.name} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`).slice(0, 250);
  const descText = h.desc_tpl ? render(h.desc_tpl, data).trim() : null;
  const description = descText === null ? `<pre>${esc(JSON.stringify(body, null, 2).slice(0, 20000))}</pre>` : descText ? html(descText.slice(0, 20000)) : '';
  const key = h.key_tpl ? render(h.key_tpl, data).trim().slice(0, 500) : '';
  const priority = parsePriority(body?.priority ?? query?.priority);
  const due = parseDue(body?.due ?? body?.due_date ?? query?.due);
  const b = bot();

  if (key) {
    const { rows } = await store.query('select task_id from inbound_items where hook_id = $1 and ext_key = $2', [h.id, key]);
    if (rows[0]) {
      const taskId = rows[0].task_id;
      try {
        const task = await b.call('GET', `/tasks/${taskId}`);
        if (description) await b.call('PUT', `/tasks/${taskId}/comments`, { comment: description });
        let status = null;
        if (statusRef) status = (await moveTask(taskId, task.project_id, statusRef)).title;
        if (priority !== undefined || due) await b.updateTask(taskId, { ...(priority !== undefined ? { priority } : {}), ...(due ? { due_date: due } : {}) });
        return { action: 'updated', task_id: taskId, status };
      } catch (e) {
        if (e.status !== 404) throw e;
        await store.query('delete from inbound_items where hook_id = $1 and ext_key = $2', [h.id, key]); // task was deleted: start a new one
      }
    }
  }

  const bkt = findBucket(await board(h.project_id), statusRef || h.bucket_id || null);
  const task = await b.call('PUT', `/projects/${h.project_id}/tasks`, {
    title, description, bucket_id: bkt.id, ...(bkt.done ? { done: true } : {}),
    ...(priority !== undefined ? { priority } : {}), ...(due ? { due_date: due } : {}),
  });
  if (key) {
    await store.query('insert into inbound_items (hook_id, ext_key, task_id) values ($1,$2,$3) on conflict (hook_id, ext_key) do update set task_id = excluded.task_id', [h.id, key, task.id]);
  }
  return { action: 'created', task_id: task.id, status: bkt.title };
}

// ---------------------------------------------------------------- kanban API for people (vk move / vk board / vk req)
export async function boardFor(key, projectId) {
  await projectPermission(key, projectId);
  return board(projectId, { withTasks: true });
}

export async function moveFor(key, taskId, status) {
  if (!status) throw fail(400, 'need status');
  const t = await userTask(key, taskId);
  await needWrite(key, t.project_id);
  const bucket = await moveTask(t.id, t.project_id, status);
  return { task_id: t.id, status: bucket.title, done: bucket.done };
}

/** Make `taskId` a subtask of `parentId` (objective -> requirement). */
export async function linkFor(key, taskId, parentId) {
  const [t, p] = [await userTask(key, taskId), await userTask(key, parentId)];
  await needWrite(key, t.project_id);
  await needWrite(key, p.project_id);
  await botCan(t.project_id); await botCan(p.project_id);
  await bot().call('PUT', `/tasks/${p.id}/relations`, { other_task_id: t.id, relation_kind: 'subtask' });
  return { parent: p.id, task: t.id };
}

/** The caller's projects with their paths ("Acme Corp/Website"), for the hooks page. */
export async function projectsFor(key) {
  const ps = (await asUser(key).all('/projects')).filter((p) => p.id > 0 && !p.is_archived);
  const byId = new Map(ps.map((p) => [p.id, p]));
  const path = (p) => { const parts = []; for (let q = p; q; q = byId.get(q.parent_project_id)) parts.unshift(q.title); return parts.join('/'); };
  return ps.map((p) => ({ id: p.id, path: path(p), top: !p.parent_project_id })).sort((a, b) => a.path.localeCompare(b.path));
}
