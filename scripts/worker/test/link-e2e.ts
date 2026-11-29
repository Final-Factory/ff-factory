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
const jobLog = () => fs.readFileSync(path.join(l.daemon, 'logs', 'update-job.log'), 'utf8');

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
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')), updateOrigin: { url: P, branch: 'main' } }, null, 2));

  // 2. An update to the portal's commit (B), over the link.
  const before = connects();
  const up = await link('update');
  toolLines('the update to B', up.report?.log);
  check(up.ok && !!up.report?.ok, 'an update to B over the link', up.error ?? up.report?.note ?? '');
  check(version().startsWith(short(B)), "the daemon's code is B", version());
  check(await waitFor('the portal to see B', async () => (await linkState()).daemon?.startsWith(short(B)) === true, 60_000), 'the portal sees the daemon online on B');
  check(connects() > before, 'the daemon restarted for it (a new connection in its log)', `${before} -> ${connects()}`);
  // w5727: on Linux the job is the user manager's own transient unit, not launchJob's fallback (a plain detached process).
  if (isLinux) check(/started as the transient systemd unit/.test(daemonLog()), 'the job ran as a transient systemd user unit', (daemonLog().match(/job \S+ started as [^\n]*/g) ?? []).pop() ?? '(no "started as" line)');
  check(!jobLog().includes(credential) && !/ffm_wlink_[A-Za-z0-9_-]{20,}/.test(jobLog() + JSON.stringify(up)), "no credential in the job's log or report");
  check(/The portal sees wlink online running/.test(up.report?.log ?? ''), "the report carries the installer's own lines");
  // w6662: the job runs on the daemon's Medium-labelled node, under a supervisor this UAC-off runner runs High, so the
  // supervisor check cannot read its command line and counts it from the task's own instance, saying so. An older daemon
  // (FROM) runs the job on the runner's node, at High, where the command line reads and no such line is printed.
  if (isWin) {
    const saw = /The supervisor check saw \(w6662\): [^\n]*/.exec(up.report?.log ?? '')?.[0];
    console.log(saw ?? 'the update printed no "supervisor check saw (w6662)" line');
    if (!FROM && process.env.GITHUB_ACTIONS) check(!!saw && /runs at Medium/.test(saw) && /with [1-9]\d* powershell\.exe under it/.test(saw), "the job's supervisor check ran at Medium and counted the supervisor from its task (w6662)", saw ?? '(no line)');
  }
  check(await waitFor("the job's registration to go", async () => !jobRegistered(), 60_000), `the job's ${registration} is removed once reported`);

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

  // 4. A restart over the link.
  const c0 = connects();
  const rs = await link('restart');
  check(rs.ok, 'a restart over the link is answered', rs.error ?? '');
  // canLink, not only online (w4926): an unload sent between the reconnect and the daemon's hello was refused ("does not
  // take a uninstall over its link") on a slow macOS runner, run 44784287853.
  check(await waitFor('a new connection', async () => connects() > c0 && (await linkState()).canLink), 'the supervisor started the daemon again and it is back online, offering updates over its link');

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
