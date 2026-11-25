// Setup, run by vikunja-assist (start.mjs) on every container start and by
// ./scripts/apply-workspace.sh. Idempotent: anything that already exists is
// checked and left alone; it only adds what is missing and corrects roles; it
// never deletes users or projects.
//
//   1. admin account        VIKUNJA_ADMIN_USER / _EMAIL / _PASSWORD (.env)
//   2. bot user + automation tokens -> data/assist/tokens.json
//   3. workspace.yml
//        users: each NEW user gets a generated password and a Claude Code token;
//               login + the exact `claude mcp add` command are printed once and
//               saved to data/assist/users/<name>.txt (mode 600)
//        orgs:  org = top-level project + team of the same name (shared Read &
//               Write) + child projects; members get their role (admin/write/read)
//
// Exit codes (start.mjs acts on them): 0 done; 3 core (1+2) done but some of
// workspace.yml failed -- each failure is logged and the rest still applied;
// 1 core failed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';

const {
  VIKUNJA_URL = 'http://vikunja:3456',
  VIKUNJA_SERVICE_PUBLICURL = 'http://localhost:19301/',
  VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_EMAIL, VIKUNJA_ADMIN_PASSWORD,
  BOT_USERNAME = 'bot-automation',
  DATA_DIR = '/data',
  WORKSPACE_FILE = '/config/workspace.yml',
  SETUP_DEMO = 'false',
} = process.env;
const TOKENS_FILE = `${DATA_DIR}/tokens.json`;
const USERS_DIR = `${DATA_DIR}/users`;
const PUBLIC = VIKUNJA_SERVICE_PUBLICURL.replace(/\/?$/, '/');
const MCP_URL = `${PUBLIC}api/v2/mcp`;
const FOREVER = '2099-12-31T00:00:00Z';
const PERM = { read: 0, write: 1, admin: 2 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[setup] ${m}`);

// ---------------------------------------------------------------- API helpers
async function call(method, url, body, token) {
  const res = await fetch(VIKUNJA_URL + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
  if (!res.ok) throw Object.assign(new Error(`${method} ${url} -> ${res.status}: ${data?.message || data?.detail || text}`), { status: res.status });
  return data;
}
const list = (x) => x?.items || x || [];
const enc = encodeURIComponent;
const valid = async (token) => !!token && call('GET', '/api/v2/token/test', undefined, token).then(() => true, () => false);
const login = async (username, password) => (await call('POST', '/api/v1/login', { username, password })).token;
const tryLogin = (u, p) => login(u, p).catch(() => null);

/** Vikunja CLI: talks to the database directly. Returns 'created' | 'exists'. */
// Vikunja's CLI talks to the DB directly (user create/update need no API licence).
function cli(args) {
  return execFileSync('vikunja', args, {
    encoding: 'utf8',
    stdio: 'pipe',
    cwd: '/tmp', // the CLI auto-loads ./config.yml; keep it away from anything of ours
    // It also initialises file storage; /app is read-only, so use scratch space.
    env: { ...process.env, VIKUNJA_SERVICE_ROOTPATH: '/tmp/vikunja', VIKUNJA_FILES_BASEPATH: '/tmp/vikunja/files' },
  });
}
const cliError = (what, e) => {
  const out = `${e.stdout}${e.stderr}`;
  return new Error(`${what} failed: ${out.split('\n').filter((l) => /error|fatal|invalid/i.test(l)).join(' ') || out.slice(-300)}`);
};

function cliCreateUser(username, email, password) {
  try {
    cli(['user', 'create', '-u', username, '-e', email, '-p', password]);
    return 'created';
  } catch (e) {
    if (/exists/i.test(`${e.stdout}${e.stderr}`)) return 'exists';
    throw cliError(`vikunja user create ${username}`, e);
  }
}

// username -> { id, email }, parsed from the `vikunja user list` box table.
function cliUsers() {
  const users = new Map();
  for (const line of cli(['user', 'list']).split('\n')) {
    const c = line.split('│').map((x) => x.trim());
    if (/^\d+$/.test(c[1] || '')) users.set(c[2], { id: c[1], email: c[3] });
  }
  return users;
}

// Make an existing account's email match the config (.env / workspace.yml).
function syncEmail(users, username, email) {
  const u = users.get(username);
  if (!u || !email || u.email === email) return;
  try { cli(['user', 'update', u.id, '-e', email]); }
  catch (e) { throw cliError(`vikunja user update ${username} --email`, e); }
  log(`${username}: email ${u.email || '(none)'} -> ${email}`);
}

// Replace tokens with this title (stale or from an interrupted run) so they don't pile up.
async function freshToken(jwt, apiVersion, title, body) {
  const owner = body.owner_id ? `?owner_id=${body.owner_id}` : '';
  const existing = await call('GET', `/api/${apiVersion}/tokens${owner}`, undefined, jwt).catch(() => []);
  for (const t of list(existing).filter((t) => t.title === title)) {
    await call('DELETE', `/api/${apiVersion}/tokens/${t.id}${owner}`, undefined, jwt).catch(() => {});
  }
  return (await call(apiVersion === 'v1' ? 'PUT' : 'POST', `/api/${apiVersion}/tokens`, { title, expires_at: FOREVER, ...body }, jwt)).token;
}
let mcpPerms = null;
// A person's own key: Vikunja's "typed" preset (what the MCP tools need) plus
// what the `vk` CLI needs on top -- `other.user` (whoami) and task labels.
async function mcpToken(jwt) {
  if (!mcpPerms) {
    const typed = (await call('GET', '/api/v2/mcp/info', undefined, jwt)).presets.typed;
    mcpPerms = {
      ...typed,
      mcp: ['access'],
      other: [...new Set([...(typed.other || []), 'user', 'users'])],
      tasks_labels: ['create', 'delete', 'read_all'],
    };
  }
  return freshToken(jwt, 'v2', 'Claude Code (MCP)', { permissions: mcpPerms });
}

function announce(username, password, token, orgsOf) {
  const isAdmin = username === VIKUNJA_ADMIN_USER;
  const lines = [
    `Vikunja account: ${username}${isAdmin ? ' (instance admin)' : ''}`,
    `  Web UI:    ${PUBLIC}`,
    `  Username:  ${username}`,
    `  Password:  ${isAdmin ? '(VIKUNJA_ADMIN_PASSWORD in .env)' : `${password}    <- change after first login`}`,
    ...(orgsOf?.length ? [`  Orgs:      ${orgsOf.join(', ')}`] : []),
    '',
    `  Claude Code -- run on ${isAdmin ? 'your' : `${username}'s`} computer:`,
    `    claude mcp add --transport http vikunja ${MCP_URL} --header "Authorization: Bearer ${token}"`,
    '',
    '  Command line (vk, from the cli/ folder of the vikunja-projects stack):',
    `    vk login --url ${PUBLIC.replace(/\/$/, '')} --token ${token}`,
  ];
  const bar = '='.repeat(78);
  console.log(`\n${bar}\n${lines.join('\n')}\n${bar}\n`);
  fs.mkdirSync(USERS_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${USERS_DIR}/${username}.txt`, lines.join('\n') + '\n', { mode: 0o600 });
}

// ------------------------------------------------------------ workspace.yml
function loadWorkspace() {
  if (!fs.existsSync(WORKSPACE_FILE)) return { users: {}, orgs: [] };
  let ws;
  try { ws = YAML.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')) || {}; }
  catch (e) { throw new Error(`workspace.yml is not valid YAML: ${e.message}`); }
  const users = ws.users || {};
  const orgs = ws.orgs || [];
  const errors = [];
  if (typeof users !== 'object' || Array.isArray(users)) errors.push('users: must be a map of username -> { email, name }');
  if (!Array.isArray(orgs)) errors.push('orgs: must be a list');
  for (const [name, u] of Object.entries(users || {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) errors.push(`users.${name}: username may only contain letters, digits, . _ -`);
    if (name === VIKUNJA_ADMIN_USER) errors.push(`users.${name}: that is the admin from .env -- don't list it under users`);
    if (!u?.email || !/^[^@\s]+@[^@\s]+$/.test(u.email)) errors.push(`users.${name}: needs a valid email`);
  }
  const known = new Set([...Object.keys(users || {}), VIKUNJA_ADMIN_USER]);
  const seenOrgs = new Set();
  for (const [i, org] of (Array.isArray(orgs) ? orgs : []).entries()) {
    const where = `orgs[${i}]${org?.name ? ` (${org.name})` : ''}`;
    if (!org?.name) { errors.push(`${where}: needs a name`); continue; }
    if (seenOrgs.has(org.name)) errors.push(`${where}: duplicate org name`);
    seenOrgs.add(org.name);
    for (const [member, role] of Object.entries(org.members || {})) {
      if (!known.has(member)) errors.push(`${where}.members.${member}: not listed under users`);
      if (!(String(role ?? 'write') in PERM)) errors.push(`${where}.members.${member}: role must be admin, write or read (got "${role}")`);
    }
    const checkProjects = (ps, path) => {
      if (ps === undefined) return;
      if (!Array.isArray(ps)) return errors.push(`${path}: must be a list`);
      for (const p of ps) {
        if (typeof p === 'string') continue;
        if (!p?.name) errors.push(`${path}: each entry is a name, or { name, projects }`);
        else checkProjects(p.projects, `${path} > ${p.name}`);
      }
    };
    checkProjects(org.projects, `${where}.projects`);
  }
  if (errors.length) throw new Error(`workspace.yml has problems:\n  - ${errors.join('\n  - ')}`);
  return { users, orgs };
}

async function allProjects(jwt) {
  const out = [];
  for (let page = 1; page < 200; page++) {
    const batch = list(await call('GET', `/api/v1/projects?per_page=50&page=${page}&is_archived=true`, undefined, jwt));
    out.push(...batch);
    if (batch.length < 50) break;
  }
  return out.filter((p) => p.id > 0); // id <= 0 are saved filters
}

async function ensureProjects(jwt, specs, parentId, existing, created) {
  for (const spec of specs || []) {
    const name = typeof spec === 'string' ? spec : spec.name;
    let p = existing.find((x) => x.title === name && (x.parent_project_id || 0) === parentId);
    if (!p) {
      p = await call('PUT', '/api/v1/projects', { title: name, parent_project_id: parentId }, jwt);
      existing.push(p);
      created.push(name);
    }
    if (typeof spec === 'object') await ensureProjects(jwt, spec.projects, p.id, existing, created);
  }
}

async function applyOrg(jwt, org, existing) {
  const changes = [];
  // org workspace = top-level project
  let root = existing.find((p) => p.title === org.name && !p.parent_project_id);
  if (!root) {
    root = await call('PUT', '/api/v1/projects', { title: org.name, description: `${org.name} workspace (managed by workspace.yml)` }, jwt);
    existing.push(root);
    changes.push('created workspace project');
  }
  // team of the same name, shared Read & Write on the workspace
  let team = list(await call('GET', `/api/v1/teams?s=${enc(org.name)}`, undefined, jwt)).find((t) => t.name === org.name);
  if (!team) {
    team = await call('PUT', '/api/v1/teams', { name: org.name, description: `Members of ${org.name} (managed by workspace.yml)` }, jwt);
    changes.push('created team');
  }
  const teamShares = list(await call('GET', `/api/v1/projects/${root.id}/teams`, undefined, jwt));
  if (!teamShares.some((t) => t.id === team.id)) {
    await call('PUT', `/api/v1/projects/${root.id}/teams`, { team_id: team.id, permission: PERM.write }, jwt);
    changes.push('shared workspace with team');
  }
  // child projects
  const created = [];
  await ensureProjects(jwt, org.projects, root.id, existing, created);
  if (created.length) changes.push(`created projects: ${created.join(', ')}`);

  // members:  write = in team;  admin = in team as team admin + direct Admin share;
  //           read = NOT in team (team grants write) + direct Read share.
  const members = (await call('GET', `/api/v1/teams/${team.id}`, undefined, jwt)).members || [];
  const shares = list(await call('GET', `/api/v1/projects/${root.id}/users`, undefined, jwt));
  for (const [username, roleRaw] of Object.entries(org.members || {})) {
    if (username === VIKUNJA_ADMIN_USER) continue; // owns everything already
    const role = String(roleRaw ?? 'write');
    const inTeam = members.find((m) => m.username === username);
    const share = shares.find((s) => s.username === username);
    const wantInTeam = role !== 'read';
    const wantTeamAdmin = role === 'admin';
    const wantShare = role === 'write' ? null : PERM[role];

    if (wantInTeam && !inTeam) {
      await call('PUT', `/api/v1/teams/${team.id}/members`, { username, admin: wantTeamAdmin }, jwt);
    } else if (wantInTeam && inTeam && !!inTeam.admin !== wantTeamAdmin) {
      await call('POST', `/api/v1/teams/${team.id}/members/${enc(username)}/admin`, {}, jwt); // toggles
    } else if (!wantInTeam && inTeam) {
      await call('DELETE', `/api/v1/teams/${team.id}/members/${enc(username)}`, undefined, jwt);
    }
    if (wantShare === null && share) {
      await call('DELETE', `/api/v1/projects/${root.id}/users/${enc(username)}`, undefined, jwt);
    } else if (wantShare !== null && !share) {
      await call('PUT', `/api/v1/projects/${root.id}/users`, { username, permission: wantShare }, jwt);
    } else if (wantShare !== null && share.permission !== wantShare) {
      await call('POST', `/api/v1/projects/${root.id}/users/${enc(username)}`, { permission: wantShare }, jwt);
    }
    const was = !inTeam && !share ? null : share?.permission === PERM.admin || inTeam?.admin ? 'admin' : share?.permission === PERM.read && !inTeam ? 'read' : 'write';
    if (was !== role) changes.push(`${username}: ${was ?? 'added as'} ${was ? '-> ' : ''}${role}`);
  }
  // members present in Vikunja but not in the file are left alone -- say so.
  const listed = new Set(Object.keys(org.members || {}));
  const extra = [...members.map((m) => m.username), ...shares.map((s) => s.username)]
    .filter((u) => u !== VIKUNJA_ADMIN_USER && u !== BOT_USERNAME && !listed.has(u));
  if (extra.length) changes.push(`not in workspace.yml (left as is): ${[...new Set(extra)].join(', ')}`);
  log(`org "${org.name}": ${changes.length ? changes.join('; ') : 'up to date'}`);
}

// ======================================================================= main
async function main() {
  for (let i = 0; ; i++) {
    try { await call('GET', '/api/v1/info'); break; } catch {}
    if (i >= 90) throw new Error(`Vikunja not reachable at ${VIKUNJA_URL}`);
    await sleep(2000);
  }

  // ---- 1. admin
  if (!VIKUNJA_ADMIN_USER || !VIKUNJA_ADMIN_PASSWORD) throw new Error('VIKUNJA_ADMIN_USER / VIKUNJA_ADMIN_PASSWORD missing in .env');
  let tokens = {};
  try { tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch {}
  const save = () => { fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 }); fs.chmodSync(TOKENS_FILE, 0o600); };
  let users = cliUsers();
  let adminJwt = await tryLogin(VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_PASSWORD);
  if (!adminJwt && !users.has(VIKUNJA_ADMIN_USER)) {
    // VIKUNJA_ADMIN_USER changed? Rename the existing admin account (it owns every
    // org) instead of creating a second one. We remember its id in tokens.json;
    // older installs: ask the admin's own key who it belongs to.
    let oldId = tokens.admin_id;
    if (!oldId && tokens.mcp) oldId = await call('GET', '/api/v1/user', undefined, tokens.mcp).then((u) => u.id, () => null);
    if (!oldId && tokens.sync) {
      // The sync key sees the admin's projects; the admin owns every org, so the
      // most common owner is the admin.
      const ps = list(await call('GET', '/api/v1/projects?per_page=50', undefined, tokens.sync).catch(() => []));
      const count = {};
      for (const p of ps) if (p.id > 0 && p.owner) count[p.owner.id] = (count[p.owner.id] || 0) + 1;
      oldId = Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    }
    const old = [...users].find(([, u]) => String(u.id) === String(oldId));
    if (old) {
      try { cli(['user', 'update', old[1].id, '-u', VIKUNJA_ADMIN_USER]); }
      catch (e) { throw cliError(`renaming admin ${old[0]} -> ${VIKUNJA_ADMIN_USER}`, e); }
      log(`admin renamed: ${old[0]} -> ${VIKUNJA_ADMIN_USER}`);
      try { fs.renameSync(`${USERS_DIR}/${old[0]}.txt`, `${USERS_DIR}/${VIKUNJA_ADMIN_USER}.txt`); } catch {}
      users = cliUsers();
      adminJwt = await tryLogin(VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_PASSWORD);
    }
  }
  if (!adminJwt) {
    const r = cliCreateUser(VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_EMAIL || `${VIKUNJA_ADMIN_USER}@localhost`, VIKUNJA_ADMIN_PASSWORD);
    if (r === 'exists') {
      throw new Error(`admin ${VIKUNJA_ADMIN_USER} exists but cannot log in. If you changed VIKUNJA_ADMIN_PASSWORD after the first start, ` +
        'change it in the Vikunja UI too (or set it back) -- the account is only created once.');
    }
    adminJwt = await login(VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_PASSWORD);
    log(`created admin ${VIKUNJA_ADMIN_USER}`);
    users = cliUsers();
  }
  const adminId = (await call('GET', '/api/v1/user', undefined, adminJwt)).id;
  if (tokens.admin_id !== adminId) { tokens.admin_id = adminId; save(); }
  syncEmail(users, VIKUNJA_ADMIN_USER, VIKUNJA_ADMIN_EMAIL);

  // ---- 2. bot + automation tokens first, so automations work even if workspace.yml is broken
  let bot = list(await call('GET', '/api/v2/user/bots', undefined, adminJwt)).find((b) => b.username === BOT_USERNAME);
  if (!bot) {
    bot = await call('POST', '/api/v2/user/bots', { username: BOT_USERNAME, name: 'Automation Bot' }, adminJwt);
    log(`created bot user ${BOT_USERNAME}`);
  }
  // bot_v 2 adds what inbound hooks and statuses need: create tasks, read a
  // project's kanban view and buckets, move tasks between buckets, link subtasks.
  if (tokens.bot_v !== 2 || !(await valid(tokens.automation_bot))) {
    tokens.automation_bot = await freshToken(adminJwt, 'v1', 'automation rules', {
      owner_id: bot.id,
      permissions: {
        tasks: ['create', 'read_one', 'update'], tasks_comments: ['create'], tasks_labels: ['create', 'read_all'],
        tasks_assignees: ['create'], labels: ['create', 'read_all'], other: ['user', 'users'],
        projects: ['read_one', 'views_buckets', 'views_buckets_tasks_update'], projects_views: ['read_all'],
        projects_views_tasks: ['read_all'],
        tasks_relations: ['create'],
      },
    });
    tokens.bot_v = 2;
    save();
    log('created automation bot token');
  }
  // v2 adds projects_webhooks.delete: the service removes webhooks that still
  // point at an old address (e.g. the former vikunja-automations container).
  if (tokens.sync_v !== 2 || !(await valid(tokens.sync))) {
    tokens.sync = await freshToken(adminJwt, 'v1', 'automations project sync', {
      permissions: { projects: ['read_all'], projects_users: ['create', 'read_all'], projects_webhooks: ['create', 'read_all', 'delete'] },
    });
    tokens.sync_v = 2;
    save();
    log('created project sync token');
  }
  if (!(await valid(tokens.mcp))) {
    tokens.mcp = await mcpToken(adminJwt);
    save();
    announce(VIKUNJA_ADMIN_USER, null, tokens.mcp);
  }

  // ---- 3. workspace.yml -- each person and org on its own: one failure is
  // logged and the rest still applied (exit 3 at the end).
  const problems = [];
  const attempt = async (what, fn) => {
    try { await fn(); } catch (e) { problems.push(what); console.error(`[setup] ERROR ${what}: ${e.message}`); }
  };
  let ws = { users: {}, orgs: [] };
  await attempt('workspace.yml', () => { ws = loadWorkspace(); });
  if (/localhost|127\.0\.0\.1/.test(PUBLIC) && Object.keys(ws.users).length) {
    log(`NOTE: VIKUNJA_PUBLIC_URL is ${PUBLIC} -- people on other machines need it set to this server's address.`);
  }
  const orgsOf = (u) => ws.orgs.filter((o) => u in (o.members || {})).map((o) => `${o.name} (${o.members[u] ?? 'write'})`);
  for (const [username, u] of Object.entries(ws.users)) await attempt(`user ${username}`, async () => {
    const password = crypto.randomBytes(12).toString('base64url');
    if (cliCreateUser(username, u.email, password) === 'exists') return syncEmail(users, username, u.email);
    const jwt = await login(username, password);
    if (u.name) {
      // The endpoint replaces all general settings, so send the current ones back with the new name.
      await call('GET', '/api/v1/user', undefined, jwt)
        .then((me) => call('POST', '/api/v1/user/settings/general', { ...(me.settings || {}), name: u.name }, jwt))
        .catch((e) => log(`could not set display name for ${username}: ${e.message}`));
    }
    announce(username, password, await mcpToken(jwt), orgsOf(username));
    log(`created user ${username}`);
  });
  const existing = await allProjects(adminJwt);
  for (const org of ws.orgs) await attempt(`org ${org.name}`, () => applyOrg(adminJwt, org, existing));

  // ---- optional sample data
  if (SETUP_DEMO === 'true' && !existing.some((p) => p.title === 'Demo')) {
    const p = await call('PUT', '/api/v1/projects', { title: 'Demo', description: 'Sample project -- safe to delete.', hex_color: '579bfc' }, adminJwt);
    for (const title of ['Set up the team workspace', 'Write the onboarding guide', 'Review Q4 roadmap']) {
      await call('PUT', `/api/v1/projects/${p.id}/tasks`, { title }, adminJwt);
    }
    log('created Demo project');
  }
  if (problems.length) {
    log(`done, with problems in: ${problems.join(', ')}`);
    process.exitCode = 3;
  } else log('done');
}

main().catch((e) => {
  console.error(`[setup] ERROR: ${e.message}`);
  process.exit(1);
});
