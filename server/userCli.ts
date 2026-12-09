// Logins from the command line (w1864): what `fffctl user ...` runs in the VM, as the portal's account. Creating a login or
// changing its password stays `node server/user.ts` (docs/identity.md).
//
//   node server/userCli.ts list                                   every login: id, display name, role (never a hash)
//   node server/userCli.ts delete ID --by LOGIN [--members-only]  delete a login and everything of its own
//   node server/userCli.ts admin ID --by LOGIN [--off]            make a login the portal's admin, or no longer (w8913)
//   node server/userCli.ts probe --projects IDS|none --by LOGIN    sign a throwaway member login in at the running portal and
//                                                                 check what it reaches, then delete it (w8913, server/loginProbe.ts)
//
// delete hands the running portal a request (data/login-delete/<id>.json) and prints its answer: the portal holds the
// login's sessions, settings and orchestrator in memory, so it does the delete itself (server/loginDelete.ts). --by is the
// login this is run as or for, never deleted by its own request; --members-only (the orchestration worker's form) refuses
// an owner login. The answer names what went and never a key or a password.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { Auth } from './auth.ts';
import { LOGIN_DELETE_DIR, type LoginDeleteAnswer } from './loginDelete.ts';
import { Devices } from './devices.ts';
import { Projects } from './projects.ts';
import { describeProbe, parseProbeProjects, probe, probeName, type ProbeCheck } from './loginProbe.ts';

const USAGE = 'user list | delete ID --by LOGIN [--members-only] | admin ID --by LOGIN [--off] | probe --projects IDS|none --by LOGIN';
const die = (msg: string, code = 2): never => {
  console.error(`user: ${msg}`);
  process.exit(code);
};

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, strict: true, options: { by: { type: 'string' }, 'members-only': { type: 'boolean' }, off: { type: 'boolean' }, projects: { type: 'string' } } });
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
  if (args.length !== 2 || o.projects) die('delete ID --by LOGIN [--members-only]');
  const by = o.by ?? die('--by LOGIN: the login this is run as or for (the person who asked); it is never the one deleted');
  const answer = await askDelete(args[1], by, !!o['members-only']);
  // The portal's own refusal exits 2; no answer from it, 1.
  if (!answer.ok) die(answer.error, answer.noAnswer ? 1 : 2);
  else console.log(answer.lines.join('\n'));
} else if (sub === 'admin') {
  // w8913: the portal's admin (docs/multi-project.md §3.2) sees Settings > People and grants projects. The running portal
  // reads users.json on every request (Auth.users()), so this takes effect at once, with no restart. Auth.setGrants
  // refuses taking the flag from the last admin.
  if (args.length !== 2 || o['members-only'] || o.projects) die('admin ID --by LOGIN [--off]');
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
} else if (sub === 'probe') {
  // w8913: the per-role check (server/loginProbe.ts). The password is made here, used once over loopback, never shown.
  if (args.length !== 1 || o['members-only'] || o.off) die('probe --projects IDS|none --by LOGIN');
  const by = o.by ?? die('--by LOGIN: the person this check is for');
  const auth = new Auth(cfg.dataDir, { trustProxy: false });
  if (!auth.accounts().some((u) => u.userId === by)) die(`--by ${by}: no such login`);
  const all = new Projects(cfg.dataDir, () => 'hub').list();
  const granted = parseProbeProjects(o.projects, all);
  if (typeof granted === 'string') die(granted);
  const ids = granted as string[];
  const name = probeName((n) => auth.accounts().some((u) => u.userId.toLowerCase() === n), () => randomBytes(4).toString('hex'));
  let checks: ProbeCheck[] = [];
  let failed: string | undefined;
  try {
    const password = randomBytes(24).toString('base64url');
    await auth.setUser(name, password, { displayName: 'w8913 probe' }, { projects: Object.fromEntries(ids.map((id) => [id, 'member' as const])) });
    const devices = new Devices(cfg.dataDir);
    const approveWaiting = () => {
      const waiting = devices.all().filter((d) => d.username === name && d.status === 'pending');
      for (const d of waiting) devices.decide(d.id, 'approve', by);
      return waiting.length > 0;
    };
    // The portal where it listens (FFF_PROBE_BASE: a test's portal on a port of its own).
    const host = !cfg.host || cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
    const base = process.env.FFF_PROBE_BASE || `http://${host}:${cfg.port}`;
    // How long a granted tab may say "getting ready" (FFF_PROBE_READY_SEC; 45 s).
    const readyMs = (Number(process.env.FFF_PROBE_READY_SEC) || 45) * 1000;
    checks = await probe({ base, fetch, approveWaiting, readyMs }, name, password, ids, all);
  } catch (e) {
    failed = (e as Error).message;
  } finally {
    const gone = await askDelete(name, by, true);
    console.log([...describeProbe(name, ids, checks), ...(failed ? [`the probe stopped: ${failed}`] : []), gone.ok ? `${name} is deleted` : `${name} is NOT deleted: ${gone.error} (fffctl user delete ${name} --by ${by})`].join('\n'));
    if (failed || !gone.ok || !checks.length || checks.some((c) => !c.ok)) process.exitCode = 1;
  }
} else die(USAGE);

/** Hands the running portal a delete (server/loginDelete.ts) and waits for its answer. */
async function askDelete(user: string, by: string, membersOnly: boolean): Promise<LoginDeleteAnswer & { noAnswer?: true }> {
  const dir = path.join(cfg.dataDir, LOGIN_DELETE_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ user, by, ...(membersOnly ? { membersOnly: true } : {}) }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  const result = path.join(dir, `${id}.result.json`);
  const until = Date.now() + waitSeconds * 1000;
  while (!fs.existsSync(result) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(result)) {
    // Not taken: take the request back so a portal that starts later does not run it unasked.
    const taken = !fs.existsSync(file);
    fs.rmSync(file, { force: true });
    return { ok: false, noAnswer: true, error: taken ? `the portal took the request but gave no answer in ${waitSeconds} s: read fffctl logs ("login deleted" or "login delete:")` : `the portal did not answer in ${waitSeconds} s: it must be running (fffctl status); nothing was deleted` };
  }
  const answer = JSON.parse(fs.readFileSync(result, 'utf8')) as LoginDeleteAnswer;
  fs.rmSync(result, { force: true });
  return answer;
}
