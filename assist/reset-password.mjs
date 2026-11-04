// Reset one person's password to a new random one and print it ONCE to the
// terminal of whoever runs it (the server admin). The password is never written
// to disk (attempts are logged to data/assist/reset-password.log, without it);
// run via scripts/reset-password.sh, whose `run --rm` leaves no container logs.
//
// Uses Vikunja's own CLI (talks to the DB directly), so it works even when the
// admin's password in .env is out of date. Existing Claude Code tokens are NOT
// revoked -- the person can do that in Settings -> MCP.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const { VIKUNJA_ADMIN_USER, BOT_USERNAME = 'bot-automation', VIKUNJA_SERVICE_PUBLICURL = '', DATA_DIR = '/data', RESET_BY = '?' } = process.env;
const username = process.argv[2];

// Audit log of every attempt (who ran it, for whom, result) -- never the password.
// data/assist/reset-password.log on the host.
const LOG = `${DATA_DIR}/reset-password.log`;
function audit(result, detail = '') {
  const line = `${new Date().toISOString()} by=${RESET_BY} user=${JSON.stringify(username ?? '')} ${result}${detail && ` ${detail}`}\n`;
  try { fs.appendFileSync(LOG, line, { mode: 0o600 }); } catch (e) { console.error(`reset-password: could not write ${LOG}: ${e.message}`); }
}
const fail = (m) => { audit('ERROR', m); console.error(`reset-password: ERROR: ${m} (logged to data/assist/reset-password.log)`); process.exit(1); };

function vikunja(args) {
  try {
    return execFileSync('vikunja', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: '/tmp', // the CLI auto-loads ./config.yml and needs writable file storage
      env: { ...process.env, VIKUNJA_SERVICE_ROOTPATH: '/tmp/vikunja', VIKUNJA_FILES_BASEPATH: '/tmp/vikunja/files' },
    });
  } catch (e) {
    const out = `${e.stdout}${e.stderr}`;
    fail(`vikunja ${args[0]} ${args[1]} failed: ${out.split('\n').filter((l) => /error|fatal|invalid/i.test(l)).join(' ') || out.slice(-300)}`);
  }
}

if (!username) fail('usage: reset-password.sh <username>');
if (username === VIKUNJA_ADMIN_USER) fail(`"${username}" is the admin from .env: change it in the Vikunja UI, then update VIKUNJA_ADMIN_PASSWORD in .env.`);
if (username === BOT_USERNAME || username.startsWith('bot-')) fail(`"${username}" is a bot account; it has no password login.`);

// `vikunja user list` prints a box table: │ ID │ USERNAME │ EMAIL │ ...
const row = vikunja(['user', 'list'])
  .split('\n')
  .map((l) => l.split('│').map((c) => c.trim()))
  .find((c) => c[2] === username);
if (!row) fail(`no user "${username}" (usernames are case-sensitive).`);

const password = crypto.randomBytes(12).toString('base64url');
vikunja(['user', 'reset-password', row[1], '--direct', '--password', password]);
audit('OK', `id=${row[1]}`);

const web = VIKUNJA_SERVICE_PUBLICURL.replace(/\/?$/, '/');
console.log(`
==================================================================
 Password reset for ${username}  -- shown once, saved nowhere
   Web UI:    ${web}
   Username:  ${username}
   Password:  ${password}
 Send it privately; they should change it in Settings -> Password.
==================================================================`);
