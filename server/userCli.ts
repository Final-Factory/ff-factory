// Logins from the command line (w1864): what `fffctl user ...` runs in the VM, as the portal's account. Creating a login or
// changing its password stays `node server/user.ts` (docs/identity.md).
//
//   node server/userCli.ts list                                   every login: id, display name, role (never a hash)
//   node server/userCli.ts delete ID --by LOGIN [--members-only]  delete a login and everything of its own
//   node server/userCli.ts admin ID --by LOGIN [--off]            make a login the portal's admin, or no longer (w8913)
//
// delete hands the running portal a request (data/login-delete/<id>.json) and prints its answer: the portal holds the
// login's sessions, settings and orchestrator in memory, so it does the delete itself (server/loginDelete.ts). --by is the
// login this is run as or for, never deleted by its own request; --members-only (the orchestration worker's form) refuses
// an owner login. The answer names what went and never a key or a password.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { Auth } from './auth.ts';
import { LOGIN_DELETE_DIR, type LoginDeleteAnswer } from './loginDelete.ts';

const USAGE = 'user list | delete ID --by LOGIN [--members-only] | admin ID --by LOGIN [--off]';
const die = (msg: string, code = 2): never => {
  console.error(`user: ${msg}`);
  process.exit(code);
};

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, strict: true, options: { by: { type: 'string' }, 'members-only': { type: 'boolean' }, off: { type: 'boolean' } } });
} catch (e) {
  die(`${(e as Error).message} (${USAGE})`);
}
const { values: o, positionals: args } = parsed!;
const sub = args[0];
const cfg = loadConfig();
const waitSeconds = Number(process.env.FFF_USER_DELETE_WAIT_SEC) || 30;

if (sub === 'list') {
  if (args.length !== 1 || Object.keys(o).length) die('list takes nothing more');
  // w8913: every login, with its Final Factory role ("-": none) and the projects it holds.
  const all = new Auth(cfg.dataDir, { trustProxy: false }).accounts();
  // A login of Final Factory only prints as it did before projects; the rest name their projects after the name.
  const more = (u: (typeof all)[number]) => {
    const keys = Object.keys(u.projects);
    const plain = !u.admin && keys.length === 1 && keys[0] === 'final-factory';
    return plain ? '' : `${u.admin ? ' [admin]' : ''} [${Object.entries(u.projects).map(([k, v]) => `${k}=${v}`).join(',') || 'no projects'}]`;
  };
  console.log(all.length ? all.map((u) => `${u.userId.padEnd(24)} ${(u.projects['final-factory'] ?? '-').padEnd(7)} ${u.displayName}${more(u)}`).join('\n') : 'no logins');
} else if (sub === 'delete') {
  if (args.length !== 2) die('delete ID --by LOGIN [--members-only]');
  const by = o.by ?? die('--by LOGIN: the login this is run as or for (the person who asked); it is never the one deleted');
  const dir = path.join(cfg.dataDir, LOGIN_DELETE_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ user: args[1], by, ...(o['members-only'] ? { membersOnly: true } : {}) }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  const result = path.join(dir, `${id}.result.json`);
  const until = Date.now() + waitSeconds * 1000;
  while (!fs.existsSync(result) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(result)) {
    // Not taken: take the request back so a portal that starts later does not run it unasked.
    const taken = !fs.existsSync(file);
    fs.rmSync(file, { force: true });
    die(taken ? `the portal took the request but gave no answer in ${waitSeconds} s: read fffctl logs ("login deleted" or "login delete:")` : `the portal did not answer in ${waitSeconds} s: it must be running (fffctl status); nothing was deleted`, 1);
  }
  const answer = JSON.parse(fs.readFileSync(result, 'utf8')) as LoginDeleteAnswer;
  fs.rmSync(result, { force: true });
  if (!answer.ok) die(answer.error);
  else console.log(answer.lines.join('\n'));
} else if (sub === 'admin') {
  // w8913: the portal's admin (docs/multi-project.md §3.2) sees Settings > People and grants projects. The running portal
  // reads users.json on every request (Auth.users()), so this takes effect at once, with no restart. Auth.setGrants
  // refuses taking the flag from the last admin.
  if (args.length !== 2 || o['members-only']) die('admin ID --by LOGIN [--off]');
  const by = o.by ?? die('--by LOGIN: the login this is run as or for (the person who asked)');
  const auth = new Auth(cfg.dataDir, { trustProxy: false });
  if (!auth.accounts().some((u) => u.userId === by)) die(`--by ${by}: no such login`);
  try {
    auth.setGrants(args[1], { admin: !o.off });
  } catch (e) {
    die((e as Error).message, 1);
  }
  const u = auth.accounts().find((a) => a.userId === args[1])!;
  console.log(`${u.userId} ("${u.displayName}")${u.admin ? ', admin' : ', not admin'}, projects ${Object.entries(u.projects).map(([k, v]) => `${k}=${v}`).join(',') || 'none'} (asked by ${by})`);
} else die(USAGE);
