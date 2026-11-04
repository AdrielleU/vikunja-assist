// Google Calendar sync: Vikunja -> each connected person's own Google Calendar.
//
// What syncs: tasks that are OPEN, have a DUE DATE and are ASSIGNED TO THAT
// PERSON, from every project they can see. Each becomes an event in a
// calendar named "Vikunja" that this app creates in their Google account.
//
// Matching: every event we create carries the Vikunja task id (a private
// extended property), so each sync compares Google with Vikunja and
//   creates  events for tasks that should be there and aren't,
//   updates  events whose task changed (title, date, priority, project...),
//   deletes  events whose task was deleted, completed, unassigned or undated.
// Vikunja is the source of truth: an event edited or deleted in Google is put
// back on the next sync. Events people add to that calendar themselves are
// left alone.
//
// Permission: only https://www.googleapis.com/auth/calendar.app.created --
// "calendars this app created". We can't see or touch their other calendars.
//
// Zero dependencies: plain fetch against Google's REST endpoints. The *_BASE
// env vars exist only so tests can point this at a fake Google.
import crypto from 'node:crypto';
import { createClient } from './vikunja.js';
import * as store from './db.js';

const {
  GOOGLE_CLIENT_ID = '', GOOGLE_CLIENT_SECRET = '',
  GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth',
  GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token',
  GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke',
  GOOGLE_CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3',
  VIKUNJA_URL = 'http://vikunja:3456', VIKUNJA_PUBLIC_URL = '', TZ = 'UTC',
} = process.env;

export const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.app.created'];
export const CALENDAR_NAME = 'Vikunja';
export const enabled = () => !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && store.enabled());
const PUBLIC = VIKUNJA_PUBLIC_URL.replace(/\/?$/, '/');

export const publicConfig = () => ({
  enabled: enabled(), client_id: enabled() ? GOOGLE_CLIENT_ID : null,
  auth_url: GOOGLE_AUTH_URL, scopes: SCOPES, calendar: CALENDAR_NAME,
});

// ---------------------------------------------------------------- OAuth
async function tokenRequest(params) {
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Google token: ${data.error_description || data.error || res.status}`), { oauth: data.error });
  return data;
}

const accessCache = new Map(); // vikunja_user_id -> { token, exp }
async function accessToken(acct) {
  const hit = accessCache.get(acct.vikunja_user_id);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: store.open(acct.refresh_token_enc) });
  accessCache.set(acct.vikunja_user_id, { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
  return t.access_token;
}

async function gcal(token, method, path, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(GOOGLE_CALENDAR_BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    // Rate limits and Google hiccups: back off and retry.
    if ((res.status === 429 || res.status >= 500 || (res.status === 403 && /rate/i.test(JSON.stringify(data)))) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    throw Object.assign(new Error(`Google ${method} ${path.split('?')[0]} -> ${res.status}: ${data?.error?.message || ''}`), { status: res.status });
  }
}

const idTokenEmail = (idToken) => {
  try { return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString()).email || null; } catch { return null; }
};

// ---------------------------------------------------------------- connect / disconnect
// The person's computer (vk google connect) did the browser part and sends us
// the authorization code; we exchange it here so the client secret never
// leaves the server. `vikunjaKey` is the person's own key: we read their tasks
// with it, so the calendar shows exactly what they can see.
export async function connect({ user, vikunjaKey, code, codeVerifier, redirectUri }) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri });
  if (!t.refresh_token) throw new Error('Google returned no refresh token -- run `vk google connect` again (it asks Google for consent each time)');
  if (!String(t.scope || '').includes('calendar.app.created')) throw new Error('calendar permission was not granted -- tick the calendar box on Google\'s consent screen');
  const prev = (await store.query('select calendar_id from google_accounts where vikunja_user_id = $1', [user.id])).rows[0];
  await store.query(
    `insert into google_accounts (vikunja_user_id, username, google_email, calendar_id, refresh_token_enc, vikunja_key_enc, status, last_error, connected_at)
     values ($1, $2, $3, $4, $5, $6, 'ok', null, now())
     on conflict (vikunja_user_id) do update set username = $2, google_email = $3, refresh_token_enc = $5, vikunja_key_enc = $6,
       status = 'ok', last_error = null, connected_at = now()`,
    [user.id, user.username, idTokenEmail(t.id_token || ''), prev?.calendar_id ?? null, store.seal(t.refresh_token), store.seal(vikunjaKey)]);
  accessCache.set(user.id, { token: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
  return syncAccount(user.id);
}

export async function disconnect(userId, { deleteCalendar = false } = {}) {
  const acct = await getAccount(userId);
  if (!acct) return { connected: false };
  let calendarDeleted = false;
  try {
    if (deleteCalendar && acct.calendar_id) {
      await gcal(await accessToken(acct), 'DELETE', `/calendars/${encodeURIComponent(acct.calendar_id)}`);
      calendarDeleted = true;
    }
    await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(store.open(acct.refresh_token_enc))}`, { method: 'POST' }).catch(() => {});
  } catch (e) { console.error(`[google] disconnect ${acct.username}: ${e.message}`); }
  await store.query('delete from google_accounts where vikunja_user_id = $1', [userId]);
  accessCache.delete(userId);
  return { connected: false, calendar_deleted: calendarDeleted };
}

export const getAccount = async (userId) =>
  (await store.query('select * from google_accounts where vikunja_user_id = $1', [userId])).rows[0] ?? null;

export const listAccounts = async () =>
  (await store.query('select vikunja_user_id, username, google_email, status, last_error, last_sync_at, last_result, connected_at from google_accounts order by username')).rows;

export const statusOf = (a) => a && {
  connected: true, username: a.username, google_email: a.google_email, calendar: CALENDAR_NAME,
  status: a.status, last_error: a.last_error, last_sync_at: a.last_sync_at, last_result: a.last_result, connected_at: a.connected_at,
};

// ---------------------------------------------------------------- task -> event
const pad = (n) => String(n).padStart(2, '0');
function localParts(date) {
  // Date/time of `date` in the server's TZ (the container runs with TZ set).
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
const nextDay = (ymd) => {
  const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
const strip = (html) => String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
const hasDue = (t) => t.due_date && !t.due_date.startsWith('0001');

export function eventFor(task, projectPath) {
  const due = new Date(task.due_date);
  let { date, hm } = localParts(due);
  // "Due by end of day" -> all-day event; otherwise a 30-minute slot at the due time.
  // End of day is 23:59:59 in the CREATOR's time zone (vk, date-only picks),
  // which may differ from this server's -- but it always ends in :59:59 UTC
  // for whole-hour zones, and 12 h before it is still that same calendar day
  // in UTC for any zone between UTC-12 and UTC+12.
  const endOfDay = due.getUTCMinutes() === 59 && due.getUTCSeconds() === 59;
  if (endOfDay) date = new Date(due.getTime() - 12 * 3600_000).toISOString().slice(0, 10);
  const allDay = endOfDay || hm === '00:00' || hm === '23:59';
  const prio = task.priority >= 5 ? '‼ ' : task.priority >= 4 ? '! ' : '';
  const body = {
    summary: `${prio}${task.title}`,
    description: [`${projectPath}  ·  ${PUBLIC}tasks/${task.id}`, strip(task.description)].filter(Boolean).join('\n\n'),
    start: allDay ? { date } : { dateTime: due.toISOString(), timeZone: TZ },
    end: allDay ? { date: nextDay(date) } : { dateTime: new Date(due.getTime() + 30 * 60_000).toISOString(), timeZone: TZ },
    source: { title: 'Vikunja', url: `${PUBLIC}tasks/${task.id}` },
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  body.extendedProperties = { private: { vikunja: '1', vikunja_task: String(task.id), vikunja_hash: hash } };
  return { body, hash };
}

// Compare what is actually in Google with what should be there -- not the
// stored hash: Google keeps our private properties when someone edits the
// event by hand, so only the real fields show the edit.
const when = (x) => (x?.date ? `d:${x.date}` : x?.dateTime ? `t:${Date.parse(x.dateTime)}` : '');
function sameContent(ev, body) {
  return (ev.summary || '') === body.summary && (ev.description || '') === body.description
    && when(ev.start) === when(body.start) && when(ev.end) === when(body.end);
}

// ---------------------------------------------------------------- sync
async function ensureCalendar(token, acct) {
  if (acct.calendar_id) {
    try { await gcal(token, 'GET', `/calendars/${encodeURIComponent(acct.calendar_id)}`); return acct.calendar_id; }
    catch (e) { if (e.status !== 404 && e.status !== 410) throw e; } // they deleted it: make a new one
  }
  const cal = await gcal(token, 'POST', '/calendars', {
    summary: CALENDAR_NAME, timeZone: TZ,
    description: `Your Vikunja tasks (open, with a due date, assigned to you). Kept in sync automatically -- edit tasks in Vikunja: ${PUBLIC}`,
  });
  await store.query('update google_accounts set calendar_id = $2 where vikunja_user_id = $1', [acct.vikunja_user_id, cal.id]);
  return cal.id;
}

async function ourEvents(token, calId) {
  const out = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ privateExtendedProperty: 'vikunja=1', maxResults: '2500', showDeleted: 'false', ...(pageToken && { pageToken }) });
    const r = await gcal(token, 'GET', `/calendars/${encodeURIComponent(calId)}/events?${q}`);
    out.push(...(r?.items || []));
    pageToken = r?.nextPageToken || '';
  } while (pageToken);
  return out;
}

async function desiredEvents(acct) {
  const api = createClient(VIKUNJA_URL, store.open(acct.vikunja_key_enc));
  const projects = await api.all('/projects');
  const byId = new Map(projects.map((p) => [p.id, p]));
  const pathOf = (id) => { const parts = []; for (let p = byId.get(id); p; p = byId.get(p.parent_project_id)) parts.unshift(p.title); return parts.join(' / '); };
  const tasks = await api.all(`/tasks?filter=${encodeURIComponent('done = false')}`);
  const want = new Map();
  for (const t of tasks) {
    if (t.done || !hasDue(t) || !(t.assignees || []).some((a) => a.id === acct.vikunja_user_id)) continue;
    want.set(String(t.id), eventFor(t, pathOf(t.project_id)));
  }
  return want;
}

const running = new Map(); // one sync per person at a time; a request during a run waits for it, then runs again
export function syncAccount(userId) {
  const prev = running.get(userId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => doSync(userId));
  running.set(userId, next);
  next.finally(() => { if (running.get(userId) === next) running.delete(userId); }).catch(() => {});
  return next;
}

async function doSync(userId) {
  const acct = await getAccount(userId);
  if (!acct) throw new Error('not connected');
  const result = { at: new Date().toISOString(), created: 0, updated: 0, deleted: 0, unchanged: 0, errors: [] };
  try {
    const token = await accessToken(acct);
    const calId = await ensureCalendar(token, acct);
    const want = await desiredEvents(acct);
    const have = new Map();
    for (const ev of await ourEvents(token, calId)) {
      const id = ev.extendedProperties?.private?.vikunja_task;
      if (!id) continue;
      if (have.has(id)) { have.get(id).dupes.push(ev); } else have.set(id, { ev, dupes: [] });
    }
    const base = `/calendars/${encodeURIComponent(calId)}/events`;
    const step = async (fn, label) => { try { await fn(); } catch (e) { result.errors.push(`${label}: ${e.message}`); } };
    for (const [id, { body, hash }] of want) {
      const h = have.get(id);
      if (!h) await step(async () => { await gcal(token, 'POST', base, body); result.created++; }, `create task ${id}`);
      else if (!sameContent(h.ev, body)) await step(async () => { await gcal(token, 'PUT', `${base}/${h.ev.id}`, body); result.updated++; }, `update task ${id}`);
      else result.unchanged++;
      for (const d of h?.dupes || []) await step(async () => { await gcal(token, 'DELETE', `${base}/${d.id}`); result.deleted++; }, `dedupe task ${id}`);
    }
    for (const [id, h] of have) {
      if (want.has(id)) continue;
      for (const ev of [h.ev, ...h.dupes]) await step(async () => { await gcal(token, 'DELETE', `${base}/${ev.id}`); result.deleted++; }, `delete task ${id}`);
    }
    await store.query('update google_accounts set status = $2, last_error = $3, last_sync_at = now(), last_result = $4 where vikunja_user_id = $1',
      [userId, 'ok', result.errors.length ? result.errors.slice(0, 5).join('; ') : null, result]);
  } catch (e) {
    // Google refused the refresh token (revoked / expired), or the person's Vikunja key stopped working.
    const reconnect = e.oauth === 'invalid_grant' || e.status === 401;
    const msg = e.oauth === 'invalid_grant' ? 'Google access was revoked or expired -- run `vk google connect` again'
      : e.status === 401 && !e.message.startsWith('Google') ? 'your Vikunja key no longer works -- run `vk google connect` again'
      : e.message;
    result.errors.push(msg);
    await store.query('update google_accounts set status = $2, last_error = $3, last_sync_at = now(), last_result = $4 where vikunja_user_id = $1',
      [userId, reconnect ? 'needs_reconnect' : 'ok', msg, result]);
    accessCache.delete(userId);
  }
  return result;
}

export async function syncAll() {
  if (!enabled()) return [];
  const accts = (await store.query("select vikunja_user_id, username from google_accounts where status = 'ok'")).rows;
  const out = [];
  for (const a of accts) {
    const r = await syncAccount(a.vikunja_user_id).catch((e) => ({ errors: [e.message] }));
    out.push({ username: a.username, ...r });
    if (r.created || r.updated || r.deleted || r.errors?.length) {
      console.log(`[google] ${a.username}: +${r.created || 0} ~${r.updated || 0} -${r.deleted || 0}${r.errors?.length ? ` errors: ${r.errors.join('; ')}` : ''}`);
    }
  }
  return out;
}

// Who is calling? `Authorization: Bearer <their Vikunja key>` -> their Vikunja user.
export async function authenticate(req) {
  const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!key) throw Object.assign(new Error('missing Authorization: Bearer <your Vikunja key>'), { status: 401 });
  try {
    const user = await createClient(VIKUNJA_URL, key).me();
    return { user: { id: user.id, username: user.username }, key };
  } catch (e) {
    throw Object.assign(new Error(e.status === 401
      ? 'Vikunja rejected this key (invalid, or it lacks the "user" permission -- make a new key in Settings -> API Tokens)'
      : `cannot check your key with Vikunja: ${e.message}`), { status: e.status === 401 ? 401 : 502 });
  }
}
