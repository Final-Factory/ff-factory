import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { TAKE_SWEEP_LOG, takeSweep, takeSweepMode, takeSweepModeLine, takeSweepModeOf, writeTakeSweepFile, linuxPartialWhy, pgrepLsofProcs } from '../machine/ffuSlotTakeSweep.ts';
import { withParents } from '../machine/procView.ts';
import { FFU_SLOT_RPC_OWNED, liveTakeSweepMode, runTakeSweep } from '../machine/ffuSlots.ts';
import { writeCargoUnit, type FakeUnit } from './cargoGraphFixture.ts';

/**
 * w8544: the sweep `ffu-slot take` runs on a slot that changed hands (machine/ffuSlotTakeSweep.ts). The last holder's units
 * under an older hash (another CARGO_HOME) go; what it built within the released 1 h window stays.
 */

const NOW = Date.now();
const HOUR = 3_600_000;

function slotWorld(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8544-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const slot = path.join(root, 'ffu-sandboxes', 'slot1');
  const target = path.join(slot, 'target');
  fs.mkdirSync(path.join(slot, 'ffu'), { recursive: true });
  const serde: FakeUnit = { name: 'serde', hash: '1111111111111111', fp: 18_000_000_000_000_000_001n, ageH: 30, bytes: 4096 };
  const serdeOld: FakeUnit = { name: 'serde', hash: '2222222222222222', fp: 17_000_000_000_000_000_003n, ageH: 30, bytes: 8192 };
  const simNow: FakeUnit = { name: 'ffu_sim', hash: '3333333333333333', fp: 16_000_000_000_000_000_005n, deps: [serde], workspace: true, ageH: 0.5, bytes: 4096 };
  const simOld: FakeUnit = { name: 'ffu_sim', hash: '4444444444444444', fp: 15_000_000_000_000_000_007n, deps: [serdeOld], workspace: true, ageH: 5, bytes: 8192 };
  for (const u of [serde, serdeOld, simNow, simOld]) writeCargoUnit(target, u, NOW);
  const has = (hash: string) => fs.readdirSync(path.join(target, 'debug', '.fingerprint')).some((n) => n.endsWith(`-${hash}`));
  const log = () => fs.readFileSync(path.join(root, 'ffu-sandboxes', TAKE_SWEEP_LOG), 'utf8');
  return { root, slot, target, has, log };
}

const idle = { procs: async () => [], places: async () => [], partialView: () => undefined };

test('w8544: warn lists the last holder\'s stale units and deletes nothing; on deletes them and keeps the recent graph', async (t) => {
  const w = slotWorld(t);
  const warn = await takeSweep({ root: w.root, slot: 'slot1', mode: 'warn', now: NOW, ...idle });
  assert.ok(warn.bytes > 0 && warn.entries > 0, warn.line);
  assert.equal(warn.deleted, false);
  assert.match(warn.line, /slot1 \[warn\] would take 2 stale unit\(s\) of 4/);
  assert.ok(w.has('2222222222222222') && w.has('4444444444444444'), 'warn deletes nothing');
  assert.match(w.log(), /\[warn\] would take/);

  const on = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle });
  assert.equal(on.deleted, true, on.line);
  assert.match(on.line, /\[on\] took 2 stale unit\(s\) of 4.*delete \d+ ms/);
  assert.ok(!w.has('2222222222222222') && !w.has('4444444444444444'), 'the old graph goes');
  assert.ok(w.has('1111111111111111') && w.has('3333333333333333'), 'the last build and what it uses stay');
  assert.equal(w.log().trim().split('\n').length, 2, 'one line per take');

  const again = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle });
  assert.match(again.line, /nothing stale/);
});

test('w8544: a build or a program running from the slot keeps it whole; an idle incremental cache goes with the sweep', async (t) => {
  const w = slotWorld(t);
  const building = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, procs: async () => [{ pid: 7, ppid: 1, cmd: `rustc --out-dir ${w.target}/debug/deps` }], places: async () => [] });
  assert.match(building.line, /kept whole: a running process uses it/);
  const working = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, procs: async () => [{ pid: 8, ppid: 1, cmd: 'python3 tools/run_tests_parallel.py' }], places: async () => [{ pid: 8, cwd: path.join(w.slot, 'ffu') }] });
  assert.match(working.line, /kept whole: a process works in it/);
  const blind = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, procs: async () => undefined, places: async () => [] });
  assert.match(blind.line, /kept whole: the process list could not be read/);
  assert.ok(w.has('2222222222222222'), 'nothing was deleted');

  const inc = path.join(w.target, 'debug', 'incremental', 'ffu_sim-abc');
  fs.mkdirSync(inc, { recursive: true });
  fs.writeFileSync(path.join(inc, 'query-cache.bin'), Buffer.alloc(1000));
  const old = (NOW - 2 * HOUR) / 1000;
  for (const p of [path.join(inc, 'query-cache.bin'), inc, path.dirname(inc)]) fs.utimesSync(p, old, old);
  const on = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle });
  assert.match(on.line, /debug\/incremental/);
  assert.ok(!fs.existsSync(path.dirname(inc)), 'the idle incremental cache goes');
});

test('w9593: idle examples and hot-reload directories go with takeSweep; fresh ones stay', async (t) => {
  const w = slotWorld(t);
  const exDir = path.join(w.target, 'debug', 'examples');
  const hrDir = path.join(w.target, 'debug', 'hot-reload');
  fs.mkdirSync(exDir, { recursive: true });
  fs.mkdirSync(hrDir, { recursive: true });
  const hudExe = path.join(exDir, 'hud.exe');
  const hudPdb = path.join(exDir, 'hud.pdb');
  const hrBin = path.join(hrDir, 'ffu.exe');
  fs.writeFileSync(hudExe, Buffer.alloc(4096));
  fs.writeFileSync(hudPdb, Buffer.alloc(4096));
  fs.writeFileSync(hrBin, Buffer.alloc(2048));
  const old = (NOW - 2 * HOUR) / 1000;
  for (const p of [hudExe, hudPdb, exDir]) fs.utimesSync(p, old, old);
  // hot-reload is fresh (written now): must stay
  const on = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle });
  assert.equal(on.deleted, true, on.line);
  assert.match(on.line, /examples\/hot-reload/);
  assert.ok(!fs.existsSync(exDir), 'idle debug/examples goes');
  assert.ok(fs.existsSync(hrDir), 'fresh debug/hot-reload stays');
  // Once hot-reload ages past settle time, it goes too
  for (const p of [hrBin, hrDir]) fs.utimesSync(p, old, old);
  const on2 = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle });
  assert.equal(on2.deleted, true, on2.line);
  assert.ok(!fs.existsSync(hrDir), 'idle debug/hot-reload goes');
});

test('w8544: the mode and the start line; off does nothing; a slot with no target yet says so', async (t) => {
  assert.equal(takeSweepMode({}), 'on');
  assert.equal(takeSweepMode({ FF_FFU_TAKE_SWEEP: 'WARN' }), 'warn');
  assert.equal(takeSweepMode({ FF_FFU_TAKE_SWEEP: 'off' }), 'off');
  assert.equal(takeSweepModeOf({}), 'on');
  assert.equal(takeSweepModeOf({ ffuTakeSweepMode: 'warn' }), 'warn');
  assert.equal(takeSweepModeOf({ ffuTakeSweepMode: 'yes' }), 'on');
  assert.match(takeSweepModeLine({}), /: on \(the default\) \(w8544\)/);
  assert.match(takeSweepModeLine({ ffuTakeSweepMode: 'yes' }), /is not "on", "warn" or "off"/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8544e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'ffu-sandboxes', 'slot2'), { recursive: true });
  assert.match((await takeSweep({ root, slot: 'slot2', mode: 'on', ...idle })).line, /no target yet/);
});

test('w8544: the script runs as its own process and says its line on stderr only', (t) => {
  const w = slotWorld(t);
  const script = path.join(import.meta.dirname, '..', 'machine', 'ffuSlotTakeSweep.ts');
  const r = spawnSync(process.execPath, [script, w.root, 'slot1'], { env: { ...process.env, FF_FFU_TAKE_SWEEP: 'warn' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', 'stdout is the take\'s environment: nothing of the sweep goes there');
  assert.match(r.stderr, /ffu-slot take sweep \(w8544\): slot1 \[warn\]/);
  assert.ok(w.has('2222222222222222'), 'warn deleted nothing');
});

test('w8544: the default process list sees a program whose command line names the target, on every OS, and keeps it whole', async (t) => {
  const w = slotWorld(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', w.target], { stdio: 'ignore' });
  t.after(() => child.kill());
  await new Promise((r) => child.once('spawn', r));
  const r = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW });
  assert.match(r.line, /kept whole: a running process (uses|names) it/, r.line);
  assert.ok(w.has('2222222222222222'), 'nothing was deleted');
});

test('w8544 review: a partial process view (Windows below Medium, Linux in a Landlock domain) makes mode on only plan', async (t) => {
  const w = slotWorld(t);
  const r = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle, partialView: () => 'at low integrity the process list is partial (w8544)' });
  assert.equal(r.deleted, false, r.line);
  assert.match(r.line, /would take 2 stale unit\(s\) of 4.*; not deleted: at low integrity the process list is partial/);
  assert.ok(w.has('2222222222222222'), 'nothing was deleted');
  // Linux: a same-user process whose cwd refuses a read is a Landlock fence; one that ended meanwhile is not
  assert.equal(linuxPartialWhy([{ pid: 10 }, { pid: 11, code: 'ENOENT' }]), undefined);
  assert.match(linuxPartialWhy([{ pid: 10 }, { pid: 12, code: 'EACCES' }]) ?? '', /1 of this user's processes refuse .*pid 12.*partial/);
  assert.match(linuxPartialWhy([{ pid: 13, code: 'EPERM' }]) ?? '', /partial/);
  assert.match(linuxPartialWhy([{ pid: 0, code: 'NOPROC' }]) ?? '', /no \/proc/);
});

/** What the daemon, outside any fence, was refused on biscuit (2026-12-24): the login session's own five, plus two it could read. */
const SESSION = [
  { pid: 6772, code: 'EACCES', ppid: 1, argv: ['/usr/lib/systemd/systemd', '--user', '--deserialize=19'] },
  { pid: 6795, code: 'EACCES', ppid: 6772, argv: ['(sd-pam)'] },
  { pid: 7253, code: 'EACCES', ppid: 6772, argv: ['/usr/bin/ssh-agent', '-D'], name: 'ssh-agent' },
  { pid: 9750, code: 'EACCES', ppid: 7251, argv: ['/usr/bin/ssh-agent', '-D', '-a', '/run/user/1000/gcr/.ssh'], name: 'ssh-agent' },
  { pid: 9752, code: 'EACCES', ppid: 6772, argv: ['/usr/bin/gpg-agent', '--supervised'], name: 'gpg-agent' },
  { pid: 7251 },
  { pid: 50000 },
];

test('w11118: the login session\'s own processes, which refuse everyone, do not stop the sweep; it deletes', async (t) => {
  assert.equal(linuxPartialWhy(SESSION), undefined);
  const w = slotWorld(t);
  const r = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, ...idle, partialView: () => linuxPartialWhy(SESSION) });
  assert.equal(r.deleted, true, r.line);
  assert.ok(!w.has('2222222222222222'), 'the stale unit went');
});

test('w11118: any other process that refuses the read still keeps the slot, and the line names it', () => {
  const refused = (argv: string[] | undefined, ppid = 6772) => linuxPartialWhy([...SESSION, { pid: 777, code: 'EACCES', ppid, ...(argv ? { argv } : {}) }]);
  assert.match(refused(['cargo', 'test']) ?? '', /^1 of this user's processes refuse .*\(pid 777 cargo\)/);
  assert.match(refused(undefined) ?? '', /^1 of .*\(pid 777\)/, 'one nobody could identify');
  assert.match(refused(['/usr/bin/bash']) ?? '', /777 bash/);
  // a program that only has the name: from a folder a worker writes, or no path at all
  for (const p of ['/home/x/ffw/ffu-sandboxes/slot1/target/debug/ssh-agent', '/usr/local/bin/gpg-agent', '/usr/bin/../../home/x/ssh-agent']) assert.ok(refused([p]), p);
  const agent = (argv0: string, name?: string) => linuxPartialWhy([{ pid: 777, code: 'EACCES', ppid: 1, argv: [argv0], ...(name ? { name } : {}) }]);
  assert.equal(agent('ssh-agent', 'ssh-agent'), undefined, 'eval $(ssh-agent)');
  assert.ok(agent('ssh-agent', 'cargo') && agent('/usr/bin/ssh-agent') && agent('/usr/bin/gpg-agent', 'ssh-agent'), 'the kernel names it otherwise');
  assert.match(refused(['sshd-session: x@pts/0']) ?? '', /pid 777 sshd-session\)/);
  // systemd before 254 lets its working folder be read, so only its helper refuses
  const old = () => [{ pid: 900 }, { pid: 901, code: 'EACCES', ppid: 900, argv: ['(sd-pam)'] }];
  assert.equal(linuxPartialWhy(withParents(old(), (pid) => (pid === 900 ? { ppid: 1, argv: ['/lib/systemd/systemd', '--user'] } : {}))), undefined);
  assert.ok(linuxPartialWhy(withParents(old(), () => ({ ppid: 1, argv: ['/usr/bin/bash'] }))));
  assert.ok(refused(['(sd-pam)'], 50000), 'sd-pam is the service manager\'s own child');
  assert.ok(refused(['/usr/lib/systemd/systemd', '--user'], 50000), 'a second systemd, not started by init');
  // inside a fence nearly everything refuses, so the view stays partial
  assert.match(linuxPartialWhy([1, 2, 3, 4].map((n) => ({ pid: 100 + n, code: 'EACCES', ppid: 1, argv: ['/usr/bin/node'] }))) ?? '', /^4 of .*pid 101 node, pid 102 node, pid 103 node, \.\.\./);
});

test('w8544 review: the line names the last holder and whether the cargo home changed', async (t) => {
  const w = slotWorld(t);
  const r = await takeSweep({ root: w.root, slot: 'slot1', mode: 'warn', now: NOW, ...idle, from: { holder: 'aaaa1111', homeChanged: true } });
  assert.match(r.line, /\(from aaaa1111, cargo home changed\)$/);
  const s = await takeSweep({ root: w.root, slot: 'slot1', mode: 'warn', now: NOW, ...idle, from: { homeChanged: false } });
  assert.match(s.line, /\(from nobody, cargo home same\)$/);
});

test('w8544 review: the daemon\'s mode file beats the environment, so off reaches agents started before the flip', (t) => {
  const w = slotWorld(t);
  assert.equal(liveTakeSweepMode(w.root, { FF_FFU_TAKE_SWEEP: 'on' }), 'on', 'no file: the environment');
  writeTakeSweepFile(w.root, 'off');
  assert.equal(liveTakeSweepMode(w.root, { FF_FFU_TAKE_SWEEP: 'on' }), 'off');
  // runTakeSweep starts no process and logs nothing when the file says off
  assert.equal(runTakeSweep(w.root, 'slot1', { ...process.env, FF_FFU_TAKE_SWEEP: 'on' }), undefined);
  assert.ok(!fs.existsSync(path.join(w.root, 'ffu-sandboxes', TAKE_SWEEP_LOG)), 'no sweep ran');
  assert.ok(w.has('2222222222222222'));
  assert.equal(takeSweepModeOf({ ffuTakeSweepMode: 'On' }), 'on', 'daemon.json is read without regard to case');
  assert.ok((FFU_SLOT_RPC_OWNED as readonly string[]).includes(TAKE_SWEEP_LOG), 'the daemon\'s write of the log is no worker\'s');
});

test('w8544 review: a sweep that fails is logged by the take, with the last holder', (t) => {
  const w = slotWorld(t);
  writeTakeSweepFile(w.root, 'warn');
  const said = runTakeSweep(w.root, 'slot1', { ...process.env, NODE_OPTIONS: '--require=./no-such-module-w8544.cjs' }, { holder: 'bbbb2222', homeChanged: false });
  assert.match(said ?? '', /slot1 ended 1 \(from bbbb2222, cargo home same\)/);
  assert.match(fs.readFileSync(path.join(w.root, 'ffu-sandboxes', TAKE_SWEEP_LOG), 'utf8'), /slot1 ended 1 \(from bbbb2222/);
});

test('w8651: with no process list, warn still plans and gives the bytes, saying on would keep it whole; on keeps it whole', async (t) => {
  const w = slotWorld(t);
  const warn = await takeSweep({ root: w.root, slot: 'slot1', mode: 'warn', now: NOW, procs: async () => undefined, places: async () => [] });
  assert.ok(warn.bytes > 0, warn.line);
  assert.match(warn.line, /\[warn\] would take 2 stale unit\(s\) of 4.*view partial: the process list could not be read, so on would keep it whole/);
  assert.ok(w.has('2222222222222222'), 'warn deletes nothing');
  const on = await takeSweep({ root: w.root, slot: 'slot1', mode: 'on', now: NOW, procs: async () => undefined, places: async () => [] });
  assert.match(on.line, /\[on\] kept whole: the process list could not be read/);
  assert.equal(on.deleted, false);
});

test('w8651: macOS without ps: pgrep lines joined with lsof parents; a process lsof does not see gets ppid 0', () => {
  const procs = pgrepLsofProcs('1 /sbin/launchd\n500 -zsh\n501 cargo build --target-dir /w/slot1/target\n77 /usr/libexec/other\n', 'p1\nR0\nfcwd\np500\nR1\nfcwd\np501\nR500\nfcwd\n');
  assert.deepEqual(procs, [
    { pid: 1, ppid: 0, cmd: '/sbin/launchd' },
    { pid: 500, ppid: 1, cmd: '-zsh' },
    { pid: 501, ppid: 500, cmd: 'cargo build --target-dir /w/slot1/target' },
    { pid: 77, ppid: 0, cmd: '/usr/libexec/other' },
  ]);
});
