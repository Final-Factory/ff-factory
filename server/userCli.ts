// Logins from the command line (w1864): what `fffctl user ...` runs in the VM, as the portal's account. Creating a login or
// changing its password stays `node server/user.ts` (docs/identity.md).
//
//   node server/userCli.ts list                                   every login: id, display name, role (never a hash)
//   node server/userCli.ts delete ID --by LOGIN [--members-only]  delete a login and everything of its own
//   node server/userCli.ts admin ID --by LOGIN [--off]            make a login the portal's admin, or no longer (w8913)
//   node server/userCli.ts probe --projects IDS|none --by LOGIN    sign a throwaway member login in at the running portal and
//                                                                 check what it reaches, then delete it (w8913, server/loginProbe.ts)
//   node server/userCli.ts probe --like LOGIN --by LOGIN           the same, holding the projects that login holds (w8913)
//   node server/userCli.ts probe --projects IDS --owner ...      the same as the owner of final-factory (a member of the rest),
//                                                                 its browser approved before it signs in (w8939)
//   node server/userCli.ts probe --projects ID --open REFS ...  and open these files in that project as its page does (w11564):
//                                                                 uploads/<session>/<id>, att_<id>, /srv/fff/review/<topic>/<file>
//   node server/userCli.ts probe ... --browser NAME                and, while signed in, drive the portal in a real browser
//                                                                 with e2e/probe/NAME.spec.ts at a desktop and a phone size;
//                                                                 its stills become attachments (w8927, server/liveBrowser.ts)
//   node server/userCli.ts add ID --projects IDS --by LOGIN [--name "Display Name"]
//                                                                 a new member login of those projects, with a password nobody
//                                                                 knows: its person sets their own from the one-time link the
//                                                                 admin makes on Settings > Projects & People (w8913)
//   node server/userCli.ts link ID [--hours N] --by LOGIN          a one-time set-password link for member login ID, printed
//                                                                 for the admin who asked (w8913): it goes to them, in their
//                                                                 chat, and they send it on to its person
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
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Auth, HUB_PROJECT } from './auth.ts';
import { LOGIN_DELETE_DIR, type LoginDeleteAnswer } from './loginDelete.ts';
import { DEVICE_COOKIE, Devices, newDeviceId } from './devices.ts';
import { Projects } from './projects.ts';
import { liveScript, runLive } from './liveBrowser.ts';
import { PROBE_STILLS_DIR, stillsWaitSeconds, type ProbeStillsAnswer, type ProbeStillsRequest } from './probeStills.ts';
import { describeProbe, parseProbeOpens, parseProbeProjects, probe, probeName, type ProbeCheck } from './loginProbe.ts';

const USAGE = 'user list | delete ID --by LOGIN [--members-only] | admin ID --by LOGIN [--off] | probe --projects IDS|none|--like LOGIN --by LOGIN [--owner] [--browser NAME] [--open REFS] | add ID --projects IDS --by LOGIN [--name NAME] | link ID [--hours N] --by LOGIN';
const die = (msg: string, code = 2): never => {
  console.error(`user: ${msg}`);
  process.exit(code);
};

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, strict: true, options: { by: { type: 'string' }, 'members-only': { type: 'boolean' }, off: { type: 'boolean' }, projects: { type: 'string' }, like: { type: 'string' }, name: { type: 'string' }, hours: { type: 'string' }, browser: { type: 'string' }, open: { type: 'string' }, owner: { type: 'boolean' } } });
} catch (e) {
  die(`${(e as Error).message} (${USAGE})`);
}
const { values: o, positionals: args } = parsed!;
const sub = args[0];
const cfg = loadConfig();
const waitSeconds = Number(process.env.FFF_USER_DELETE_WAIT_SEC) || 30;
if (o.browser !== undefined && sub !== 'probe') die('--browser is for probe only');
if (o.owner && sub !== 'probe') die('--owner is for probe only');
if (o.open !== undefined && sub !== 'probe') die('--open is for probe only');

if (sub === 'list') {
  if (args.length !== 1 || Object.keys(o).length) die('list takes nothing more');
  // w8913: every login, with its Final Factory role ("-": none) and the projects it holds.
  const all = new Auth(cfg.dataDir, { trustProxy: false }).accounts();
  // A login of Final Factory only prints as it did before projects; the rest name their projects after the name.
  const more = (u: (typeof all)[number]) => {
    const keys = Object.keys(u.projects);
    const plain = !u.admin && keys.length === 1 && keys[0] === 'final-factory';
    // w8944: the portal grant (the admin always holds it).
    const portal = u.portal && !u.admin ? ' [portal]' : '';
    return plain ? portal : `${u.admin ? ' [admin]' : ''}${portal} [${Object.entries(u.projects).map(([k, v]) => `${k}=${v}`).join(',') || 'no projects'}]`;
  };
  console.log(all.length ? all.map((u) => `${u.userId.padEnd(24)} ${(u.projects['final-factory'] ?? '-').padEnd(7)} ${u.displayName}${more(u)}`).join('\n') : 'no logins');
} else if (sub === 'delete') {
  if (args.length !== 2 || o.projects) die('delete ID --by LOGIN [--members-only]');
  const by = o.by ?? die('--by LOGIN: the login this is run as or for (the person who asked); it is never the one deleted');
  const answer = await askDelete(args[1], by, !!o['members-only']);
  // The portal's own refusal exits 2; no answer from it, 1.
  if (!answer.ok) die(answer.error, answer.noAnswer ? 1 : 2);
  else console.log(answer.lines.join('\n'));
} else if (sub === 'add') {
  // w8913: a new login for a person of some projects (Ben, 2026-12-09: "a new user for my friend kyle daling (kyled for
  // username) with access to light tree only"), as Settings > Projects & People adds one: a member of each project named,
  // never the admin, with a random password nobody sees or keeps. Its person sets their own from the one-time link the
  // admin gets (`user link` below, or that page's POST /api/admin/people/<id>/link) and sends on; no password is ever shown.
  // The running portal reads the logins on every request; each cell learns of the login when the hub next sends it its
  // people (at once on the cell's first refusal of it, docs/multi-project.md §4.10).
  if (args.length !== 2 || o['members-only'] || o.off || o.like) die('add ID --projects IDS --by LOGIN [--name "Display Name"]');
  const id = args[1];
  const by = o.by ?? die('--by LOGIN: the person who asked for this login');
  const auth = new Auth(cfg.dataDir, { trustProxy: false });
  if (!auth.accounts().some((u) => u.userId === by)) die(`--by ${by}: no such login`);
  if (auth.accounts().some((u) => u.userId.toLowerCase() === id.toLowerCase())) die(`the login "${id}" exists already (fffctl user list): nothing changed`);
  const granted = parseProbeProjects(o.projects, new Projects(cfg.dataDir, () => 'hub').list());
  if (typeof granted === 'string') die(granted);
  if (!(granted as string[]).length) die('--projects: a login holds at least one project (not none)');
  if (o.name !== undefined && !/^[\p{L}\p{N}][\p{L}\p{N} .'_-]{0,47}$/u.test(o.name)) die('--name: letters, digits, spaces and . \' _ -, at most 48');
  try {
    await auth.setUser(id, randomBytes(32).toString('base64url'), { displayName: o.name }, { admin: false, projects: Object.fromEntries((granted as string[]).map((p) => [p, 'member' as const])) });
  } catch (e) {
    die((e as Error).message);
  }
  const u = auth.account(id)!;
  console.log(`${u.userId} ("${u.displayName}") added, projects ${Object.entries(u.projects).map(([k, v]) => `${k}=${v}`).join(',')} (asked by ${by})`);
  console.log(`its password is random and kept by nobody: its person signs in first from a one-time link for the admin to send on (fffctl user link ${u.userId} --by ${by}, or Settings > Projects & People, ${u.userId}: "Link")`);
} else if (sub === 'link') {
  // w8913: the one-time set-password link Settings > Projects & People makes ("Link", POST /api/admin/people/<id>/link),
  // for the admin who asked for it. Ben, 2026-12-09: "give me the link yourself so i can send it to kyle, stop telling me to
  // click in the UI for this stuff": so the link is printed, for the ops worker to hand to the admin who asked, in their
  // chat; the admin sends it on. Only a member login's (an owner's or the admin's password is theirs), only for the
  // admin. It replaces any earlier link of that login, opens once, and its token is kept on the portal only as a SHA-256
  // (Auth.mintPasswordLink). The line before the link names who made it for whom, never the token.
  if (args.length !== 2 || o['members-only'] || o.off || o.like || o.projects || o.name) die('link ID [--hours N] --by LOGIN');
  const id = args[1];
  const by = o.by ?? die('--by LOGIN: the admin who asked for the link; it goes to them');
  const auth = new Auth(cfg.dataDir, { trustProxy: false });
  const asker = auth.account(by) ?? die(`--by ${by}: no such login`);
  if (!asker.admin) die(`--by ${by}: not the portal's admin; a set-password link goes only to the admin`);
  const them = auth.account(id) ?? die(`no login "${id}" (fffctl user list)`);
  if (them.admin || Object.values(them.projects).some((r) => r !== 'member')) die(`"${id}" is an admin's or an owner's login: its password is its person's own`);
  const hours = o.hours === undefined ? 24 : Number(o.hours);
  if (!(hours > 0 && hours <= 168)) die('--hours: more than 0, at most 168');
  const base = cfg.publicUrl?.replace(/\/+$/, '') ?? die('config.json has no publicUrl: a link to this portal would not open from outside');
  const { token, expires } = auth.mintPasswordLink(them.userId, hours * 3600 * 1000);
  console.log(`${by} made a set-password link for ${them.userId} ("${them.displayName}"), open once, until ${new Date(expires).toISOString()}; it replaces any earlier one`);
  console.log(`${base}/set-password#t=${token}`);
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
  if (args.length !== 1 || o['members-only'] || o.off || o.name || (o.like === undefined) === (o.projects === undefined)) die('probe --projects IDS|none --by LOGIN, or probe --like LOGIN --by LOGIN');
  const by = o.by ?? die('--by LOGIN: the person this check is for');
  const auth = new Auth(cfg.dataDir, { trustProxy: false });
  if (!auth.accounts().some((u) => u.userId === by)) die(`--by ${by}: no such login`);
  const all = new Projects(cfg.dataDir, () => 'hub').list();
  // --like: a person's own login is never signed in here (its password is theirs), so the probe holds the same projects.
  let like: string | undefined;
  if (o.like !== undefined) {
    const them = auth.account(o.like) ?? die(`--like ${o.like}: no such login`);
    if (them.admin || Object.values(them.projects).some((r) => r !== 'member')) die(`--like ${o.like}: an admin's or an owner's login; the probe is a member of each project`);
    like = Object.keys(them.projects).join(',') || 'none';
    console.log(`as ${them.userId} holds: ${like}`);
  }
  const granted = parseProbeProjects(like ?? o.projects, all);
  if (typeof granted === 'string') die(granted);
  const ids = granted as string[];
  // w11564: --open REFS, files to open in the one project it holds.
  const opens = o.open === undefined ? [] : parseProbeOpens(o.open);
  if (typeof opens === 'string') die(opens);
  if (o.open !== undefined && ids.length !== 1) die('--open goes with --projects naming the one project to open them in');
  // w8939: --owner, the hub's owner (its owner-only pages, the master view's portal choice), a member of the rest.
  const owner = o.owner ? HUB_PROJECT : undefined;
  if (owner && o.like !== undefined) die('--owner goes with --projects, not --like');
  if (owner && !ids.includes(owner)) die(`--owner: --projects must name ${owner}, the project it owns`);
  // w8927: --browser NAME, an allow-listed script of this release (e2e/probe/NAME.spec.ts).
  const root = path.resolve(import.meta.dirname, '..');
  const script = o.browser === undefined ? undefined : liveScript(root, o.browser);
  if (script instanceof Error) die(script.message);
  const live = randomUUID();
  const stillsDir = path.join(cfg.dataDir, PROBE_STILLS_DIR, live);
  let stills: string[] = [];
  const name = probeName((n) => auth.accounts().some((u) => u.userId.toLowerCase() === n), () => randomBytes(4).toString('hex'));
  let checks: ProbeCheck[] = [];
  let failed: string | undefined;
  try {
    const password = randomBytes(24).toString('base64url');
    await auth.setUser(name, password, { displayName: 'w8913 probe', probe: true }, { ...(owner === HUB_PROJECT ? { portal: true } : {}), projects: Object.fromEntries(ids.map((id) => [id, id === owner ? ('owner' as const) : ('member' as const)])) });
    const devices = new Devices(cfg.dataDir);
    // w8939: an owner probe's browser is approved here before it signs in, so owner device approval neither holds it
    // nor tells the owners; the record goes with the login.
    let device: string | undefined;
    if (owner) {
      const dev = newDeviceId();
      devices.upsert(name, createHash('sha256').update(dev).digest('hex'), { headers: { 'user-agent': 'fffctl user probe' } } as unknown as http.IncomingMessage, '127.0.0.1', 'approved', `fffctl user probe --by ${by}`);
      device = `${DEVICE_COOKIE}=${dev}`;
    }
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
    const signedIn =
      typeof script === 'string'
        ? async (cookie: string) => {
            const r = await runLive({ root, script, base, cookie, login: name, projects: ids, outDir: stillsDir, tmp: path.join(process.env.FFF_PROBE_TMP || path.join(cfg.dataDir, 'probe-live'), live), browsers: process.env.PLAYWRIGHT_BROWSERS_PATH || undefined });
            stills = r.stills;
            return r.checks;
          }
        : undefined;
    checks = await probe({ base, fetch, approveWaiting, readyMs, signedIn, device, opens: opens as string[] }, name, password, ids, all);
  } catch (e) {
    failed = (e as Error).message;
  } finally {
    // An owner probe is not a member login, so the members-only guard would refuse it; it is still only this probe- login.
    const gone = await askDelete(name, by, !owner);
    const shown = script === undefined ? [] : await handStills(live, stills, by);
    console.log([...describeProbe(name, ids, checks, owner), ...shown, ...(failed ? [`the probe stopped: ${failed}`] : []), gone.ok ? `${name} is deleted` : `${name} is NOT deleted: ${gone.error} (fffctl user delete ${name} --by ${by})`].join('\n'));
    if (failed || !gone.ok || !checks.length || checks.some((c) => !c.ok)) process.exitCode = 1;
  }
} else die(USAGE);

/** w8927: hands the browser check's stills to the running portal's attachment store (server/probeStills.ts): one line each. */
async function handStills(id: string, files: string[], by: string): Promise<string[]> {
  const dir = path.join(cfg.dataDir, PROBE_STILLS_DIR);
  if (!files.length) {
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    return ['stills: none saved'];
  }
  const file = path.join(dir, `${id}.json`);
  const request: ProbeStillsRequest = { files, by };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  const result = path.join(dir, `${id}.result.json`);
  const wait = stillsWaitSeconds(waitSeconds, files.length);
  const until = Date.now() + wait * 1000;
  while (!fs.existsSync(result) && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  if (!fs.existsSync(result)) {
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    return [`stills: the portal did not take them in ${wait} s (fffctl status)`];
  }
  const answer = JSON.parse(fs.readFileSync(result, 'utf8')) as ProbeStillsAnswer;
  fs.rmSync(result, { force: true });
  if (!answer.ok) return [`stills: not kept: ${answer.error}`];
  return ['stills (attachments; fetch_attachment reads them):', ...answer.stills.map((s) => `  ${s.id}  ${s.name}`)];
}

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
