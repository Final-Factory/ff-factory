/**
 * Updates over the daemon's own link end to end (w1596, docs/worker-install.md "Updates over the daemon's link"), against
 * the throwaway portal, on a real Windows PC, Mac or Linux computer: the real installer, the real OS supervisor (a scheduled
 * task, a LaunchAgent, a systemd user unit as on FFBox and biscuit, w5727), the real daemon and the real job outside it. Never against the live portal; the test root has its own
 * service name and its own job name, so it runs beside a real install and never touches it or its agents.
 *
 *   node scripts/worker/test/link-e2e.ts <scratch folder> [port=8795]
 *
 * On Linux the user's systemd manager must answer `systemctl --user` (the installer's own route, server/machineDeployLinux.ts):
 * on a CI runner, which has no login session, `sudo loginctl enable-linger $USER` and XDG_RUNTIME_DIR=/run/user/<uid>
 * (.github/workflows/worker-update.yml does both).
 *
 * LINK_E2E_INSTALL_FROM=<commit> installs from that older commit instead of this checkout (w5715): the update to B then
 * proves a daemon of that commit updates over its link to this checkout's code (B is this checkout plus one commit).
 * On GitHub Actions a run without it then runs itself again once per OLDER_DAEMONS commit, so the worker-update job
 * proves it on Windows and macOS with no change to the workflow.
 *
 * The portal runs from a clone of this checkout with a commit of its own on top (B), so the install (from this checkout,
 * A) has something to update to; then a commit whose daemon exits at start (C), so the update has to be put back.
 * Each line PASS or FAIL (exit 1 on any FAIL):
 * - the daemon offers the update over its link, and the portal sees it;
 * - an update to B: the bundle checked and fetched, the job run as the OS's own, the daemon on B and seen online, restarted
 *   once, its job's task or LaunchAgent removed afterwards, no credential in the job's log;
 * - an update to C, whose daemon never comes back: the job puts B back by itself, and the portal sees B online again;
 * - a restart over the link: the supervisor starts the daemon again and it is back online;
 * - an unload over the link: the daemon's task or LaunchAgent is gone, the daemon offline, its files kept.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOLDER_FILE, lockFolder } from '../../../machine/folderLock.ts';
import { layoutOf } from '../worker.ts';
import { linuxCodeFolder } from '../linuxCode.ts';

const [scratchArg, portArg = '8795'] = process.argv.slice(2);
if (!scratchArg) throw new Error('usage: node scripts/worker/test/link-e2e.ts <scratch folder> [port]');
const scratch = path.resolve(scratchArg);
const port = Number(portArg);
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const service = isWin ? 'FFWorkerLinkTest' : 'com.fffactory.linktest';
const node = [process.execPath, ...process.execArgv];
const elevated = isWin ? spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore' }).status === 0 : false;
let failed = 0;
const check = (ok: boolean, what: string, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${what}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, stdio: 'pipe' }).toString().trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
fs.mkdirSync(scratch, { recursive: true });
const root = path.join(scratch, 'root');
const l = layoutOf(root);
/** w8201: daemon.json's testUpdateQuietMs for this root (worker.ts updateWaitFor). */
const TEST_QUIET_MS = 30_000;

// A game repo of its own: no GitHub, no credential.
const game = path.join(scratch, 'game.git');
const work = path.join(scratch, 'game-work');
fs.mkdirSync(work);
git(work, 'init', '-q', '-b', 'develop');
fs.writeFileSync(path.join(work, 'README.md'), 'test game\n');
git(work, 'add', '-A');
git(work, 'commit', '-qm', 'init');
git(scratch, 'clone', '-q', '--bare', work, game);

// The portal's code: this checkout's commit (A) and one on top (B). The update goes to the portal's own commit.
const A = git(SRC, 'rev-parse', 'HEAD');
// w5715: an older daemon (e.g. main before w5576's pin) installed, to update to this checkout's code.
const FROM = process.env.LINK_E2E_INSTALL_FROM?.trim() || undefined;
const INSTALL_SRC = FROM ? path.join(scratch, 'install-code') : SRC;
if (FROM) {
  git(scratch, 'clone', '-q', '--no-hardlinks', SRC, INSTALL_SRC);
  git(INSTALL_SRC, 'checkout', '-q', '--detach', FROM);
  fs.symlinkSync(path.join(SRC, 'node_modules'), path.join(INSTALL_SRC, 'node_modules'), isWin ? 'junction' : 'dir');
}
const INSTALLED = git(INSTALL_SRC, 'rev-parse', 'HEAD');
/**
 * Older daemons a machine may still run that must update to this code (w5715). 5790dce0: main just before w5576's pin
 * (#1206), the last daemon with no pin at all. Drop one once no machine can run it (list_machines, machine_rollout).
 */
const OLDER_DAEMONS = ['5790dce081a54cf88c2c0e69d79c3abae7085c6c'];
const P = path.join(scratch, 'portal-code');
git(scratch, 'clone', '-q', '--no-hardlinks', SRC, P);
git(P, 'checkout', '-q', '--detach', A);
fs.symlinkSync(path.join(SRC, 'node_modules'), path.join(P, 'node_modules'), isWin ? 'junction' : 'dir');
fs.writeFileSync(path.join(P, 'machine', 'LINK_E2E'), 'B\n');
git(P, 'add', 'machine/LINK_E2E');
git(P, 'commit', '-qm', 'link-e2e: B');
const B = git(P, 'rev-parse', 'HEAD');
// w5516: a daemon takes over its link only a commit on the published main; here that is P's main (daemon.json
// updateOrigin, set after the install), moved to each commit as it is "published".
git(P, 'branch', '-f', 'main', B);

// Claude Code is a prerequisite the install checks, never used here (as update-e2e.ts).
// On Windows in the native install's folder (~\.local\bin): the update job runs as a scheduled task, without this
// process's PATH, and finds Claude Code where withStandardPaths looks (the CI runner has none; w1596's first Windows run).
if (isWin && spawnSync('where', ['claude'], { stdio: 'ignore', windowsHide: true }).status !== 0) {
  const bin = path.join(os.homedir(), '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo 0.0.0 (Claude Code stand-in, link-e2e)\r\n');
  process.env.PATH = `${bin};${process.env.PATH}`;
}
if (!isWin) {
  const bin = path.join(os.homedir(), '.local', 'bin');
  const claude = path.join(bin, 'claude');
  if (!fs.existsSync(claude)) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(claude, '#!/bin/sh\necho "0.0.0 (Claude Code stand-in, link-e2e)"\n', { mode: 0o755 });
  }
}

const portal = spawn(node[0], [...node.slice(1), path.join(P, 'scripts', 'worker', 'test', 'portal.ts'), path.join(scratch, 'portal'), String(port), 'wlink'], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise<void>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('the test portal did not start in 60 s')), 60_000);
  portal.stdout!.on('data', (d: Buffer) => {
    process.stdout.write(d);
    if (String(d).includes('test portal on')) {
      clearTimeout(t);
      resolve();
    }
  });
  portal.on('exit', (c) => reject(new Error(`the test portal exited ${c}`)));
});
const portalUrl = `http://127.0.0.1:${port}`;
const driver = `http://127.0.0.1:${port + 1}`;
const credential = fs.readFileSync(path.join(scratch, 'portal', 'credential.txt'), 'utf8').trim();
const linkState = async () => (await (await fetch(`${driver}/link`)).json()) as { canLink: boolean; online: boolean; daemon: string | null };
// Not fetch: its 300 s wait for the answer's headers is shorter than an update whose daemon never comes back (the job waits
// for it, then puts B back: 268 s on a green windows-latest run, run 46309899502), so a slower install crashed the test with
// HeadersTimeoutError and none of its logs (w7004 step 6, run 46310261712). The driver answers when the job does.
const postLink = (body: string) =>
  new Promise<string>((resolve, reject) => {
    const req = http.request(`${driver}/link`, { method: 'POST', timeout: 20 * 60_000 }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (out += c));
      res.on('end', () => resolve(out));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the test portal did not answer a link action in 20 min')));
    req.on('error', reject);
    req.end(body);
  });
/** The pinned tools' lines of an update's report, with how long each took (w7004 step 6), printed whatever the result. */
const toolLines = (what: string, log?: string) => console.log(`${what}: ${(log ?? '').split(/\r?\n/).filter((x) => /Agents' python|Agent uv|Agent gh/.test(x)).join(' | ') || '(no pinned-tool lines)'}`);
const link = async (action: string, flags?: Record<string, number>) => JSON.parse(await postLink(JSON.stringify({ action, flags }))) as { ok: boolean; error?: string; report?: { ok: boolean; rollback?: string; note?: string; before?: string; after?: string; log: string } };
const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 120_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond().catch(() => false)) return true;
    await sleep(2000);
  }
  console.log(`(timed out waiting for ${what})`);
  return false;
};
const connects = () =>
  fs.existsSync(l.logs)
    ? fs.readdirSync(l.logs).reduce((n, f) => n + fs.readFileSync(path.join(l.logs, f), 'utf8').split('\n').filter((x) => /connected to|started the daemon/.test(x)).length, 0)
    : 0;
const version = () => fs.readFileSync(path.join(l.daemon, 'app', 'machine', 'VERSION'), 'utf8').trim();
const short = (sha: string) => sha.slice(0, 7);
/** Linux (w5727): whether the user's systemd manager has this unit loaded (a transient unit run with --collect unloads once it ends). */
const unitLoaded = (unit: string) => {
  const r = spawnSync('systemctl', ['--user', 'show', '-p', 'LoadState', '--value', unit], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() !== '' && r.stdout.trim() !== 'not-found';
};
// The job's transient unit (machine/osJob.ts launchJob), the daemon's unit file (server/machineDeployLinux.ts unitFile).
const jobRegistered = () =>
  isWin
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `if (Get-ScheduledTask -TaskName '${service}Job' -ErrorAction SilentlyContinue) { 'yes' }`], { encoding: 'utf8', windowsHide: true }).stdout.includes('yes')
    : isLinux
      ? unitLoaded(`${service}.job.service`)
      : fs.existsSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${service}.job.plist`));
const daemonRegistered = () =>
  isWin
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `if (Get-ScheduledTask -TaskName '${service}' -ErrorAction SilentlyContinue) { 'yes' }`], { encoding: 'utf8', windowsHide: true }).stdout.includes('yes')
    : isLinux
      ? fs.existsSync(path.join(os.homedir(), '.config', 'systemd', 'user', `${service}.service`)) || unitLoaded(`${service}.service`)
      : fs.existsSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${service}.plist`));
const registration = isWin ? 'task' : isLinux ? 'systemd unit' : 'LaunchAgent';
const daemonLog = () => (fs.existsSync(path.join(l.logs, 'daemon.log')) ? fs.readFileSync(path.join(l.logs, 'daemon.log'), 'utf8') : '');
/**
 * w11567: which daemon took its folder's lock last; each of this code takes it, so the one before it let go: after an update, a
 * put-back and a restart. Not from daemon.log: on Windows the supervisor moves that aside at every start.
 */
const lockHolder = () => {
  const file = path.join(lockFolder(l.daemon), HOLDER_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};
/** Another daemon than `before` has it; an empty read is one being written. */
const lockMoved = (before: string) => {
  const now = lockHolder();
  return now !== '' && now !== before;
};
const jobLog = () => fs.readFileSync(path.join(l.daemon, 'logs', 'update-job.log'), 'utf8');
/** w7121: a process that takes the daemon's update lock (scripts/worker/updateLock.ts) as another updater would, and holds it until `go`. */
function holdUpdateLock(what: string) {
  const dir = fs.mkdtempSync(path.join(scratch, 'lock-holder-'));
  const file = path.join(dir, 'hold.mjs');
  const [ready, go] = [path.join(dir, 'ready'), path.join(dir, 'go')];
  fs.writeFileSync(file, `import fs from 'node:fs';
const { takeUpdateLock } = await import(process.argv[2]);
const [daemon, what, ready, go] = process.argv.slice(3);
const lock = await takeUpdateLock(daemon, what, { mode: 'enforce', say: (l) => console.log(l), waitMs: 60000 });
fs.writeFileSync(ready, '');
const until = Date.now() + 600000;
while (!fs.existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
lock.release();
`);
  const p = spawn(node[0], [...node.slice(1), file, new URL('../updateLock.ts', import.meta.url).href, l.daemon, what, ready, go], { stdio: 'inherit' });
  return { ready, go, done: new Promise<number>((resolve) => p.on('close', (c) => resolve(c ?? -1))) };
}

try {
  if (isLinux) {
    // Without a user manager the installer cannot start its unit and the job falls back to a plain process: say so first.
    const um = spawnSync('systemctl', ['--user', 'show-environment'], { encoding: 'utf8' });
    check(um.status === 0, "the user's systemd manager answers (systemctl --user)", (um.stderr || '').trim().slice(0, 200));
    if (um.status !== 0) throw new Error('no systemd user manager: enable lingering and set XDG_RUNTIME_DIR');
  }
  // 1. The install, from this checkout (A) or LINK_E2E_INSTALL_FROM, as a person runs it, with no portal ssh (as a join now installs).
  const install = spawnSync(node[0], [...node.slice(1), path.join(INSTALL_SRC, 'scripts', 'worker', 'worker.ts'), 'install', '--root', root, '--portal-url', portalUrl, '--credential-stdin', '--max-sandboxes', '2', '--max-agents-per-sandbox', '1', '--max-unity', '1', '--service', service, '--repo-url', game, '--no-firewall', '--no-cleanup', '--no-ssh', '--no-dev-drive', '--unity-slots-dir', path.join(scratch, 'slots'), ...(elevated ? ['--owner', os.userInfo().username] : [])], { input: credential + '\n', encoding: 'utf8', timeout: 20 * 60_000 });
  process.stdout.write(install.stdout ?? '');
  process.stderr.write(install.stderr ?? '');
  check(install.status === 0, `the test install (from ${FROM ? `the older ${short(INSTALLED)}` : 'A'}, no portal ssh)`, `exit ${install.status}`);
  if (install.status !== 0) throw new Error('the install failed');
  check(version().startsWith(short(INSTALLED)), `the installed daemon's code is ${short(INSTALLED)}`, version());
  check(await waitFor('the daemon to offer updates over its link', async () => (await linkState()).canLink), 'the daemon offers updates over its link, and the portal sees it');
  const cfgFile = path.join(l.daemon, 'daemon.json');
  // w8201: testUpdateQuietMs (a test install's only, worker.ts updateWaitFor): the update to C, whose daemon exits at its
  // start, is restarted once the install's own wait gives up and then waits 30 s of quiet, not 5 min, before its job puts
  // B back (that wait was 5 of each leg's 11 min on windows-latest). Checked below to survive B's update.
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')), updateOrigin: { url: P, branch: 'main' }, testUpdateQuietMs: TEST_QUIET_MS }, null, 2));

  // 2. An update to the portal's commit (B), over the link, while another updater (a hand-run installer, LothDesktop's
  // 2026-11-29 overlap) holds the daemon's update lock (w7121): the job waits for it, changing nothing, and the daemon stays up.
  const before = connects();
  const holder = holdUpdateLock('link-e2e: a hand-run installer (w7121)');
  check(await waitFor('the stand-in installer to hold the update lock', async () => fs.existsSync(holder.ready), 60_000), 'a stand-in installer holds the update lock (w7121)');
  const upP = link('update');
  const waiting = await waitFor("the job to wait for the update lock", async () => /Update lock \(w7121\): link-e2e: a hand-run installer \(w7121\) \(pid \d+[^\n]*waiting for it to end/.test(jobLog()), 180_000);
  check(waiting, 'the update job waits for the update lock another updater holds, naming it (w7121)', (jobLog().match(/Update lock[^\n]*/g) ?? []).join(' | ') || '(no update lock line in the job log)');
  const held = await linkState();
  check(held.online && held.daemon?.startsWith(short(INSTALLED)) === true && version().startsWith(short(INSTALLED)), 'while it waits the daemon stays online on its code, and nothing was swapped (w7121)', `online ${held.online}, daemon ${held.daemon}, code ${version()}`);
  fs.writeFileSync(holder.go, '');
  check((await holder.done) === 0, 'the stand-in installer released the update lock');
  const up = await upP;
  check(/Update lock \(w7121\): link-e2e: a hand-run installer[^\n]* ended; this update goes on/.test((up.report?.log ?? '') + jobLog()), 'then the update goes on (w7121)');
  check(!fs.existsSync(path.join(l.daemon, 'update.lock')), 'and its job released the update lock when it ended (w7121)');
  toolLines('the update to B', up.report?.log);
  check(up.ok && !!up.report?.ok, 'an update to B over the link', up.error ?? up.report?.note ?? '');
  check(version().startsWith(short(B)), "the daemon's code is B", version());
  check(await waitFor('the portal to see B', async () => (await linkState()).daemon?.startsWith(short(B)) === true, 60_000), 'the portal sees the daemon online on B');
  check(await waitFor("B's daemon to take the folder lock", async () => lockMoved(''), 60_000), "B's daemon holds its folder's lock (w11567)");
  const lockB = lockHolder();
  check(connects() > before, 'the daemon restarted for it (a new connection in its log)', `${before} -> ${connects()}`);
  // w5727: on Linux the job is the user manager's own transient unit, not launchJob's fallback (a plain detached process).
  if (isLinux) check(/started as the transient systemd unit/.test(daemonLog()), 'the job ran as a transient systemd user unit', (daemonLog().match(/job \S+ started as [^\n]*/g) ?? []).pop() ?? '(no "started as" line)');
  check(!jobLog().includes(credential) && !/ffm_wlink_[A-Za-z0-9_-]{20,}/.test(jobLog() + JSON.stringify(up)), "no credential in the job's log or report");
  check(/The portal sees wlink online running/.test(up.report?.log ?? ''), "the report carries the installer's own lines");
  // w6662: the job runs on the daemon's Medium-labelled node, under a supervisor this UAC-off runner runs High, so the
  // supervisor check cannot read its command line and counts it from the task's own instance, saying so. An older daemon
  // (FROM) runs the job on the runner's node, at High, where the command line reads and no such line is printed.
  // w7695: read from the job's own log, not only its report: the report keeps the last 12,000 characters of the job's
  // section (linkJob.ts jobLog), and the line, printed mid-install, fell before them in run 46881815084 ('(no line)').
  if (isWin) {
    const report = up.report?.log ?? '';
    const inReport = /The supervisor check saw \(w6662\): [^\n]*/.exec(report)?.[0];
    const saw = inReport ?? [...jobLog().matchAll(/The supervisor check saw \(w6662\): [^\n]*/g)].pop()?.[0]?.trimEnd();
    const where = inReport ? 'in the report' : `in the job's log only; the report's ${report.length} characters start after it`;
    console.log(saw ? `${saw} (${where})` : `the update printed no "supervisor check saw (w6662)" line: ${(jobLog().match(/Supervisor: [^\n]*/g) ?? []).pop() ?? 'nor a "Supervisor:" line'}`);
    if (!FROM && process.env.GITHUB_ACTIONS) check(!!saw && /runs at Medium/.test(saw) && /with [1-9]\d* powershell\.exe under it/.test(saw), "the job's supervisor check ran at Medium and counted the supervisor from its task (w6662)", saw ?? '(no line)');
  }
  check(await waitFor("the job's registration to go", async () => !jobRegistered(), 60_000), `the job's ${registration} is removed once reported`);

  // w8201: the update to B carried testUpdateQuietMs, so the update to C below waits 30 s, not 5 min (no timing is checked).
  const quietAfterB = (JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')) as { testUpdateQuietMs?: unknown }).testUpdateQuietMs;
  check(quietAfterB === TEST_QUIET_MS, "daemon.json's testUpdateQuietMs survived the update to B (w8201)", String(quietAfterB));

  // 3. An update to a commit whose daemon exits at start (C): the job puts B back by itself.
  const daemonTs = path.join(P, 'machine', 'daemon.ts');
  fs.writeFileSync(daemonTs, fs.readFileSync(daemonTs, 'utf8').replace("if (isMainModule(import.meta.filename)) {", "if (isMainModule(import.meta.filename)) {\n  console.error('link-e2e: this daemon exits at start');\n  process.exit(3);"));
  git(P, 'commit', '-qam', 'link-e2e: C, a daemon that exits at start');
  const C = git(P, 'rev-parse', 'HEAD');
  // w5516: C is not on the published main yet, so the daemon refuses it and changes nothing.
  const unpublished = await link('update');
  check(!unpublished.ok && /is not on main/.test(unpublished.error ?? ''), 'an update to a commit not on the published main is refused', unpublished.error ?? JSON.stringify(unpublished.report ?? {}).slice(0, 200));
  check(version().startsWith(short(B)), "the daemon's code is still B after the refusal", version());
  git(P, 'branch', '-f', 'main', C);
  const bad = await link('update');
  toolLines('the update to C', bad.report?.log);
  check(bad.ok && bad.report?.ok === false, 'an update to C, whose daemon never comes back, is reported failed', bad.error ?? '');
  check(bad.report?.rollback === 'ok', 'its job put B back by itself', bad.report?.note ?? '');
  check(version().startsWith(short(B)), "the daemon's code is B again", version());
  // w6434: on Linux the code folders sit in <daemon>/code behind the app link (scripts/worker/linuxCode.ts).
  const failedDir = linuxCodeFolder(l.daemon, 'app.failed');
  check(fs.existsSync(path.join(failedDir, 'machine', 'VERSION')) && fs.readFileSync(path.join(failedDir, 'machine', 'VERSION'), 'utf8').trim().startsWith(short(C)), "C's code is kept aside in app.failed");
  if (process.platform === 'linux') check(fs.lstatSync(path.join(l.daemon, 'app')).isSymbolicLink() && fs.readlinkSync(path.join(l.daemon, 'app')) === path.join('code', 'app'), 'the daemon runs behind the code link after the updates and the rollback (w6434)');
  check(await waitFor('the portal to see B again', async () => (await linkState()).daemon?.startsWith(short(B)) === true, 60_000), 'the portal sees the daemon online on B again');
  check(await waitFor('the folder lock after the put-back', async () => lockMoved(lockB), 90_000), 'the daemon put back holds the lock again (w11567)');
  const lockBack = lockHolder();

  // 4. A restart over the link.
  const c0 = connects();
  const rs = await link('restart');
  check(rs.ok, 'a restart over the link is answered', rs.error ?? '');
  // canLink, not only online (w4926): an unload sent between the reconnect and the daemon's hello was refused ("does not
  // take a uninstall over its link") on a slow macOS runner, run 44784287853.
  check(await waitFor('a new connection', async () => connects() > c0 && (await linkState()).canLink), 'the supervisor started the daemon again and it is back online, offering updates over its link');
  check(await waitFor('the folder lock after the restart', async () => lockMoved(lockBack), 90_000), 'the restarted daemon holds the lock again (w11567)');

  // 4b. w7121: app left without code (the 2026-11-29 overlap) and good code in app.old: the installer's update puts app.old
  // back first, so the daemon runs again whatever the update meets, then updates. app.old here is a copy of the code in app.
  const appCode = linuxCodeFolder(l.daemon, 'app');
  const oldCode = linuxCodeFolder(l.daemon, 'app.old');
  fs.rmSync(oldCode, { recursive: true, force: true });
  fs.cpSync(appCode, oldCode, { recursive: true, verbatimSymlinks: true });
  fs.rmSync(path.join(appCode, 'machine'), { recursive: true, force: true });
  // B's code as a checkout of its own: with no --source the update would install the portal's commit (C here, a daemon
  // that exits at its start, and only in this scratch repo, so refused as "not on main").
  const healSrc = path.join(scratch, 'heal-code');
  git(scratch, 'clone', '-q', '--no-hardlinks', P, healSrc);
  git(healSrc, 'checkout', '-q', '--detach', B);
  fs.symlinkSync(path.join(SRC, 'node_modules'), path.join(healSrc, 'node_modules'), isWin ? 'junction' : 'dir');
  const healed = spawnSync(node[0], [...node.slice(1), path.join(SRC, 'scripts', 'worker', 'worker.ts'), 'update', '--root', root, '--source', healSrc, ...(elevated ? ['--owner', os.userInfo().username] : [])], { encoding: 'utf8', timeout: 20 * 60_000 });
  process.stdout.write(healed.stdout ?? '');
  process.stderr.write(healed.stderr ?? '');
  check(/holds no code \(no machine\/daemon\.ts or VERSION\), and app\.old holds ff-factory \w+: putting it back/.test(healed.stdout ?? ''), "the installer's update finds app without code and puts app.old back first (w7121)");
  check(/Put back: ff-factory \w+ is in app again/.test(healed.stdout ?? ''), 'its put-back worked (w7121)');
  check(healed.status === 0 && fs.existsSync(path.join(appCode, 'machine', 'daemon.ts')), 'then the update ends with good code in app (w7121)', `exit ${healed.status}`);
  check(version().startsWith(short(B)), "and that code is B's (w7121)", version());
  check(await waitFor('the daemon back online after the heal and the update', async () => (await linkState()).canLink), 'and the daemon is online, offering updates over its link (w7121)');

  // 5. An unload over the link.
  const un = await link('uninstall');
  check(un.ok, 'an unload over the link is answered', un.error ?? '');
  check(await waitFor('the daemon offline', async () => !(await linkState()).online), 'the daemon is offline');
  check(await waitFor('its registration gone', async () => !daemonRegistered(), 60_000), `the daemon's ${registration} is gone`);
  check(fs.existsSync(path.join(l.daemon, 'app', 'machine', 'daemon.ts')) && fs.existsSync(l.token), 'its files are kept (the code, the credential)');
  check(await waitFor("the unload job's registration to go", async () => !jobRegistered(), 60_000), `the unload job removed its own ${registration}`);
} catch (e) {
  // w7111: a throw (a leg the driver never answered) is a failure too, so its evidence below is printed.
  check(false, 'the test ran to its end', (e as Error).message);
  throw e;
} finally {
  // A failure's evidence, before the uninstall removes the root: the job's log and the daemon's.
  if (failed) {
    for (const f of ['update-job.log', 'daemon.log', 'daemon.err.log', 'supervisor.log']) {
      const file = path.join(l.daemon, 'logs', f);
      console.log(`\n== ${f} (the end)\n${fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-60).join('\n') : '(none)'}`);
    }
  }
  const un = spawnSync(node[0], [...node.slice(1), path.join(SRC, 'scripts', 'worker', 'worker.ts'), 'uninstall', '--root', root, '--yes', '--force'], { encoding: 'utf8' });
  console.log(`(uninstall of the test root: exit ${un.status})`);
  portal.kill();
}
if (!FROM && process.env.GITHUB_ACTIONS === 'true') {
  for (const [i, older] of OLDER_DAEMONS.entries()) {
    console.log(`\n=== w5715: the same, installed from the older ${short(older)}, updating to this checkout's code ===`);
    const r = spawnSync(node[0], [...node.slice(1), fileURLToPath(import.meta.url), `${scratch}-older${i}`, String(port + 10 + 2 * i)], { stdio: 'inherit', env: { ...process.env, LINK_E2E_INSTALL_FROM: older }, timeout: 20 * 60_000 });
    check(r.status === 0, `a daemon installed from the older ${short(older)} updates over its link to this code, then restarts and unloads`, `exit ${r.status}`);
  }
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed.');
process.exitCode = failed ? 1 : 0;
