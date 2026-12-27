// w6919: the Mac and Linux reinstall's file moves (reinstallPosix.ts; docs/worker-install.md "Reinstalling"): the old
// install goes aside and comes back whole when the new one fails, with its pinned node, on a temp folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER } from '../../server/uvGhPin.ts';
import { writeWorkers } from '../../machine/sandboxWorkers.ts';
import { tmpDir } from '../../server/testTmp.ts';
import { leftoverAside, processesNaming, putOldInstallBack, setOldInstallAside } from './reinstallPosix.ts';
import { ancestorsRun, otherPortals, strangersLeft, reinstallProblems, type Manifest } from './worker.ts';

function oldInstall(): string {
  const root = tmpDir('ffreinst-');
  fs.writeFileSync(path.join(root, 'root.json'), '{"machineId":"m5"}');
  fs.mkdirSync(path.join(root, 'daemon', 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon', 'daemon.json'), '{"old":true}');
  fs.mkdirSync(path.join(root, 'daemon', DAEMON_NODE_FOLDER, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon', DAEMON_NODE_FOLDER, 'bin', 'node'), 'node');
  fs.mkdirSync(path.join(root, 'daemon', 'node-package'));
  for (const d of ['sandboxes', 'secrets', 'repo', 'tmp']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'secrets', 'token'), 't');
  return root;
}

test('reinstall in place: the old install goes aside but the kept folders and the pinned node stay; a failure puts it all back', () => {
  const root = oldInstall();
  const a = setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S1');
  assert.deepEqual(a.moved.sort(), ['daemon', 'sandboxes']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.reinstall', 'daemon', 'repo', 'root.json', 'secrets', 'tmp']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).sort(), ['node-package', DAEMON_NODE_FOLDER].sort(), 'the new daemon folder starts with only the pinned node');
  assert.equal(fs.readFileSync(path.join(a.old, 'daemon', 'daemon.json'), 'utf8'), '{"old":true}');
  assert.ok(fs.existsSync(path.join(a.old, 'root.json')), "root.json's copy goes with the old install");
  assert.deepEqual(leftoverAside(root), [a.old]);

  // The new install makes its own files, then fails.
  fs.writeFileSync(path.join(root, 'daemon', 'daemon.json'), '{"new":true}');
  fs.mkdirSync(path.join(root, 'sandboxes', 'slot1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'root.json'), '{"machineId":"new"}');
  const back = putOldInstallBack(a);
  assert.deepEqual(back.errors, []);
  assert.equal(fs.readFileSync(path.join(root, 'daemon', 'daemon.json'), 'utf8'), '{"old":true}');
  assert.ok(fs.existsSync(path.join(root, 'daemon', DAEMON_NODE_FOLDER, 'bin', 'node')), 'the pinned node is back in the old daemon folder');
  assert.ok(fs.existsSync(path.join(root, 'daemon', 'app')));
  assert.deepEqual(fs.readdirSync(path.join(root, 'sandboxes')), [], 'the old, empty sandboxes folder');
  assert.equal(fs.readFileSync(path.join(root, 'root.json'), 'utf8'), '{"machineId":"m5"}');
  assert.equal(fs.readFileSync(path.join(root, 'secrets', 'token'), 'utf8'), 't');
  assert.ok(fs.existsSync(path.join(back.failed, 'daemon', 'daemon.json')), 'what the new install made is in failed-<stamp> for the caller to delete');
  assert.deepEqual(leftoverAside(root), [], 'old-<stamp> is gone');
});

test('w8987: a reinstall keeps the pinned shellcheck and gitleaks and their archives in the daemon folder, so nothing is downloaded again', () => {
  const root = oldInstall();
  const kept = [DAEMON_SHELLCHECK_FOLDER, 'shellcheck-package', DAEMON_GITLEAKS_FOLDER, 'gitleaks-package'];
  for (const k of kept) fs.mkdirSync(path.join(root, 'daemon', k));
  setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S8987');
  for (const k of kept) assert.ok(fs.existsSync(path.join(root, 'daemon', k)), `${k} stays in the new daemon folder`);
});

test('reinstall in place: a pinned tool that will not come back into the new daemon folder puts everything back (review r401 finding 3)', () => {
  const root = oldInstall();
  const before = fs.readdirSync(root).sort();
  const flaky = (from: string, to: string) => {
    if (from.endsWith(`${path.sep}daemon${path.sep}node-package`) && to.startsWith(path.join(root, 'daemon'))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.throws(() => setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S4', flaky), /pinned tools .*EBUSY.*Nothing was changed/);
  assert.deepEqual(fs.readdirSync(root).filter((x) => x !== '.reinstall').sort(), before);
  assert.equal(fs.readFileSync(path.join(root, 'daemon', 'daemon.json'), 'utf8'), '{"old":true}');
  assert.ok(fs.existsSync(path.join(root, 'daemon', DAEMON_NODE_FOLDER, 'bin', 'node')), 'the pinned node is back in the old daemon folder');
  assert.ok(fs.existsSync(path.join(root, 'daemon', 'node-package')));
  assert.deepEqual(leftoverAside(root), []);
});

test('reinstall in place: an entry that will not come back while undoing is named, and the old install stays aside for a person', () => {
  const root = oldInstall();
  let n = 0;
  const flaky = (from: string, to: string) => {
    n++;
    if (n === 2 || (from.includes('old-S5') && from.endsWith(`${path.sep}daemon`))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.throws(() => setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S5', flaky), /did not come back .*old-S5.*daemon \(EBUSY\)/);
  assert.equal(leftoverAside(root).length, 1, 'old-<stamp> stays, holding what would not come back');
});

test('reinstall in place: an entry that will not move leaves nothing half done', () => {
  const root = oldInstall();
  const before = fs.readdirSync(root).sort();
  let n = 0;
  const flaky = (from: string, to: string) => {
    if (++n === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.throws(() => setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S2', flaky), /could not set .* aside \(EBUSY\).*Nothing was changed/);
  assert.deepEqual(fs.readdirSync(root).filter((x) => x !== '.reinstall').sort(), before);
  assert.equal(fs.readFileSync(path.join(root, 'daemon', 'daemon.json'), 'utf8'), '{"old":true}');
  assert.deepEqual(leftoverAside(root), []);

  // Putting back: one entry that will not move is reported, the rest still move, and old-<stamp> stays for a person.
  const a = setOldInstallAside(root, ['secrets', 'repo', 'tmp', '.reinstall'], 'S3');
  const stuck = (from: string, to: string) => {
    if (from === path.join(a.old, 'sandboxes')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  const back = putOldInstallBack(a, stuck);
  assert.equal(back.errors.length, 1);
  assert.match(back.errors[0]!, /sandboxes.*EBUSY/);
  assert.equal(fs.readFileSync(path.join(root, 'daemon', 'daemon.json'), 'utf8'), '{"old":true}');
  assert.deepEqual(leftoverAside(root), [a.old]);
});

test('reinstall in place: the processes that hold the install, not the installer, its shell or the daemon it stops', () => {
  const ps = [
    '  1     0 /sbin/launchd',
    ' 100     1 /Users/u/ffw/daemon/node-v24.22.1/bin/node /Users/u/ffw/daemon/app/machine/daemon.ts',
    ' 200   100 /Users/u/ffw/daemon/node-v24.22.1/bin/node /Users/u/ffw/daemon/app/machine/agentHost.ts',
    ' 300     1 /Applications/Unity/Unity -projectPath /Users/u/ffw/sandboxes/slot1',
    ' 400     1 sshd: u@ttys001',
    ' 401   400 -zsh',
    ' 402   401 bash /Users/u/ffw/tmp/src/scripts/worker/install.sh --reinstall --root /Users/u/ffw',
    ' 403   402 node /Users/u/ffw/tmp/src/scripts/worker/worker.ts reinstall --root /Users/u/ffw',
    ' 500     1 vim /Users/u/ffw2/notes.txt',
    ' 600     1 tail -f /Users/u/ffw',
  ].join('\n');
  const isDaemon = (c: string) => c.includes('/Users/u/ffw/daemon/') && /machine\/(daemon|agentHost)\.ts/.test(c);
  const found = processesNaming(ps, ['/Users/u/ffw'], 403, isDaemon);
  assert.deepEqual(found.map((x) => x.split(':')[0]), ['300', '600'], 'Unity in a sandbox and a shell on the root; not ffw2, not the installer chain');
  assert.equal(ancestorsRun(ps, 403, isDaemon), false, 'over ssh');
  assert.equal(ancestorsRun(`${ps}\n 700   200 bash -c reinstall\n 701   700 node worker.ts reinstall`, 701, isDaemon), true, "from an agent's shell under the daemon");
});

test('reinstallProblems on a Mac or Linux PC: no elevated session or Dev Drive asked; the daemon\'s own shell and a leftover aside refuse', () => {
  const manifest = { machineId: 'm5' } as unknown as Manifest;
  const base = { root: '/Users/u/ffw', windows: false, elevated: false, manifest, agents: [], processes: [], risks: [], seedBytes: 0, freeBytes: 100 * 1024 ** 3 };
  assert.deepEqual(reinstallProblems(base).problems, []);
  assert.match(reinstallProblems({ ...base, underDaemon: true }).problems.join(), /runs under the install's own daemon/);
  assert.match(reinstallProblems({ ...base, leftover: ['/Users/u/ffw/.reinstall/old-1'] }).problems.join(), /old-1 holds an earlier reinstall's old install/);
  assert.match(reinstallProblems({ ...base, manifest: undefined }).problems.join(), /no root\.json/);
  assert.match(reinstallProblems({ ...base, others: ['final-factory'] }).problems.join(), /workers of another portal run on this install \(final-factory\)/);
  assert.match(reinstallProblems({ ...base, windows: true }).problems.join(), /elevated session/, 'Windows still needs one');
});

test('w11563: an install that another portal shares says which project it is, and an unreadable list counts as one', (t) => {
  const dir = tmpDir('ff-others-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(otherPortals(dir), []);
  fs.writeFileSync(path.join(dir, 'children.json'), JSON.stringify([{ project: 'final-factory', cap: 4, reserve: 0, profile: 'full' }, { project: 'wingman', cap: 2, reserve: 1 }]));
  assert.deepEqual(otherPortals(dir), ['final-factory', 'wingman']);
  fs.writeFileSync(path.join(dir, 'children.json'), '[{"proj');
  assert.match(otherPortals(dir)[0] ?? '', /could not be read/);
});

test('w11563: a reinstall says which folders workers of a portal that is gone from the computer left', () => {
  const root = tmpDir('ff-strangers-');
  const [sandboxes, daemon] = [path.join(root, 'sandboxes'), path.join(root, 'daemon')];
  const make = (dir: string, workers: string[], file?: string) => {
    fs.mkdirSync(path.join(sandboxes, dir), { recursive: true });
    if (file) fs.writeFileSync(path.join(sandboxes, dir, file), 'x');
    writeWorkers(path.join(sandboxes, dir), workers);
  };
  fs.mkdirSync(daemon);
  fs.writeFileSync(path.join(daemon, 'cleanup-facts.json'), JSON.stringify({ known: ['04aee803'] }));
  make('slot1', ['04aee803'], 'a');
  make('slot2', ['e3fcc507']);
  make('agent-work/agent1', ['04aee803', 'e3fcc507'], 'notes.md');
  assert.deepEqual(strangersLeft(root, sandboxes, daemon), [`${path.join(sandboxes, 'agent-work', 'agent1')} (worker e3fcc507)`]);
  fs.writeFileSync(path.join(daemon, 'cleanup-facts.json'), JSON.stringify({ known: [], lastKnown: { portal: 'p', ids: ['04aee803', 'e3fcc507'] } }));
  assert.deepEqual(strangersLeft(root, sandboxes, daemon), [], 'a daemon that was not welcomed since its restart still says whose they are');
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'));
  const slots = path.join(root, 'ffu-sandboxes', 'slots.json');
  fs.writeFileSync(slots, JSON.stringify({ slots: [{ id: 'slot1', holder: '04aee803' }, { id: 'slot2', holder: 'b27e1b00' }, { id: 'slot3' }] }));
  assert.deepEqual(strangersLeft(root, sandboxes, daemon), ['ffu slot2 (worker b27e1b00)']);
  fs.writeFileSync(slots, JSON.stringify({ slots: [{ id: 'slot2', freedFrom: 'b27e1b00' }], rescues: [{ holder: 'b27e1b00', branch: 'rescue/a', pushed: false }, { holder: 'b27e1b00', branch: 'rescue/b', pushed: true }, { holder: 'b27e1b00', branch: 'rescue/c', pushed: true, leftOut: [{ path: 'big.bin' }] }] }));
  assert.deepEqual(strangersLeft(root, sandboxes, daemon), ['ffu slot2 (worker b27e1b00)', ...['a', 'c'].map((b) => `branch rescue/${b} in ${path.join(root, 'ffu-sandboxes', 'repo')}, not all of it on a remote (worker b27e1b00)`)]);
  fs.writeFileSync(slots, '{');
  assert.match(strangersLeft(root, sandboxes, daemon).join(), /could not be read/);
  fs.rmSync(slots);
  assert.deepEqual(strangersLeft(root, path.join(root, 'none'), daemon), []);
});

test('w11563: the installer needs no npm package: it runs from a clone before any npm ci', () => {
  const repo = path.resolve(import.meta.dirname, '../..');
  const seen = new Set<string>();
  const outside = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^(?:import\s+(?!type\b)|export\s+(?=[{*]))(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      if (m[1]!.startsWith('.')) walk(path.resolve(path.dirname(file), m[1]!));
      else if (!m[1]!.startsWith('node:')) outside.add(`${m[1]} (${path.relative(repo, file)})`);
    }
  };
  walk(path.join(repo, 'scripts/worker/worker.ts'));
  assert.ok(seen.size > 20, `${seen.size} modules read`);
  assert.deepEqual([...outside], []);
});
