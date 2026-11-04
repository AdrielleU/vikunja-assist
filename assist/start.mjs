// vikunja-assist entrypoint: check config, run setup, start the service.
//
// Fail-safe by design -- the service always starts:
//   * setup is idempotent: everything that already exists (admin, bot, tokens,
//     people, orgs, our database tables) is checked and left alone.
//   * setup exit 0  all done
//          exit 3  core is fine (admin, bot, tokens) but some of workspace.yml
//                  could not be applied: logged, the service runs; fix the file
//                  and run ./scripts/apply-workspace.sh
//          other   core setup failed (Vikunja unreachable, admin password
//                  wrong...): the service runs on the tokens it already has
//                  (if any) and setup is retried every SETUP_RETRY_MINUTES.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const env = process.env;
const RETRY_MIN = Number(env.SETUP_RETRY_MINUTES || 5);
const log = (m) => console.log(`[assist] ${m}`);

// ---- what is (not) set up, so the log says it up front
const checks = [
  ['VIKUNJA_ADMIN_USER / _PASSWORD', !!(env.VIKUNJA_ADMIN_USER && env.VIKUNJA_ADMIN_PASSWORD), 'setup cannot create the admin, bot or tokens'],
  ['VIKUNJA_DATABASE_* (Vikunja CLI)', !!(env.VIKUNJA_DATABASE_HOST && env.VIKUNJA_DATABASE_PASSWORD), 'setup cannot create people'],
  ['WEBHOOK_SECRET', !!env.WEBHOOK_SECRET, 'webhooks unsigned, admin endpoints open'],
  ['ASSIST_DB_PASSWORD (vikunja-assist-db)', !!env.ASSIST_DB_PASSWORD, 'no database: Google Calendar sync off'],
  ['workspace.yml', fs.existsSync(env.WORKSPACE_FILE || '/config/workspace.yml'), 'no people/orgs to apply'],
  ['custom rules', fs.existsSync(env.RULES_FILE || '/rules/rules.js'), 'using the built-in rules'],
  ['Google Calendar (GOOGLE_CLIENT_ID / _SECRET)', !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET), 'off (optional)'],
  ['VIKUNJA_PUBLIC_URL', !/localhost|127\.0\.0\.1/.test(env.VIKUNJA_SERVICE_PUBLICURL || 'localhost'), 'still localhost: other machines need the server address'],
];
log('configuration:');
for (const [name, ok, otherwise] of checks) console.log(`  ${ok ? 'ok  ' : 'MISS'} ${name}${ok ? '' : ` -- ${otherwise}`}`);

function runSetup() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['setup.mjs'], { stdio: 'inherit', cwd: new URL('.', import.meta.url).pathname });
    p.on('exit', (code) => resolve(code ?? 1));
    p.on('error', (e) => { console.error(`[assist] setup could not start: ${e.message}`); resolve(1); });
  });
}

// First run is awaited (a fresh install then has tokens before the first
// webhook); after a core failure, retries continue in the background.
async function setup() {
  const code = await runSetup();
  if (code === 0) return log('setup complete');
  if (code === 3) return log('setup: core OK, some workspace.yml entries failed (see above) -- fix and run ./scripts/apply-workspace.sh');
  log(`setup failed (exit ${code}) -- the service runs on existing tokens; retrying setup in ${RETRY_MIN} min`);
  setTimeout(setup, RETRY_MIN * 60_000);
}

// Until the server installs its own handlers, `stop` should not wait out the grace period.
let serving = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { if (!serving) process.exit(0); });

await setup();
serving = true;
await import('./server.js');
