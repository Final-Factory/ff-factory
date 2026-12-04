import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DAEMON_ONLY_TREES, KEEP_RETIRED_APPS, RETIRED_APP, daemonGiveList, daemonOnlySample, giveArgs, giveList, givePlan, giveRootList, isDaemonOnlyTree, notOwnedBy, pruneRetiredApps, retiredAppsToPrune } from './worker.ts';
import { refsDanglingLstat } from '../../server/testRefs.ts';

const LINK = process.platform === 'win32' ? 'junction' : 'dir';

test("review w7005 (w5616): the installer's ownership walk under claude never goes through a link, a slot home's projects junction included", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claude = path.join(root, 'claude');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(claude, 'projects', 'p1'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'plugins'));
  fs.writeFileSync(path.join(claude, '.claude.json'), '{}');
  fs.mkdirSync(path.join(claude, 'ff-slots', 'slot1', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'ff-slots', 'slot1', 'settings.json'), '{}');
  fs.mkdirSync(outside);
  fs.symlinkSync(path.join(claude, 'projects'), path.join(claude, 'ff-slots', 'slot1', 'projects'), LINK);
  fs.symlinkSync(outside, path.join(claude, 'planted'), LINK);
  fs.symlinkSync(outside, path.join(claude, 'ff-slots', 'slot2'), LINK);
  // review w7023: links whose target is gone, which lstat cannot read on a Dev Drive (simulated), never fail the walk
  fs.mkdirSync(path.join(root, 'gone'));
  fs.symlinkSync(path.join(root, 'gone'), path.join(claude, 'ff-slots', 'slot3'), LINK);
  fs.symlinkSync(path.join(root, 'gone'), path.join(claude, 'ff-slots', 'slot1', 'stray'), LINK);
  fs.rmdirSync(path.join(root, 'gone'));
  refsDanglingLstat(t);

  const got = giveList(claude, ['ff-slots', '*']).map((g) => `${path.relative(root, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`).sort();
  assert.deepEqual(got, [
    'claude',
    'claude/.claude.json /T',
    'claude/ff-slots',
    'claude/ff-slots/slot1',
    'claude/ff-slots/slot1/plugins /T',
    'claude/ff-slots/slot1/settings.json /T',
    'claude/plugins /T',
    'claude/projects /T',
  ]);
});

test('w8015: a file is given without /T (its /T walks the whole tree for its name), a link never, a folder with a link inside one entry at a time', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const r = path.join(root, 'ffw');
  fs.mkdirSync(path.join(r, 'clean', 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(r, 'clean', 'a', 'b', 'x.txt'), '1');
  fs.writeFileSync(path.join(r, 'root.json'), '{}');
  fs.mkdirSync(path.join(r, 'tmp', 'run', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(r, 'tmp', 'quiet'), { recursive: true });
  fs.writeFileSync(path.join(r, 'tmp', 'run', 'log.txt'), '1');
  fs.writeFileSync(path.join(r, 'tmp', 'quiet', 'q.txt'), '1');
  fs.mkdirSync(path.join(root, 'sandboxes', 'sb1'), { recursive: true });
  fs.symlinkSync(path.join(root, 'sandboxes'), path.join(r, 'tmp', 'run', 'sandboxes'), LINK);
  fs.symlinkSync(path.join(root, 'sandboxes'), path.join(r, 'linked'), LINK);
  const rel = (gs: { path: string; recursive: boolean }[]) => gs.map((g) => `${path.relative(r, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`).sort();

  assert.deepEqual(rel(givePlan(path.join(r, 'root.json'))), ['root.json'], 'a file: no /T, even asked for recursive');
  assert.deepEqual(giveArgs(givePlan(path.join(r, 'root.json'))[0], 'Lothsahn'), [path.join(r, 'root.json'), '/setowner', 'Lothsahn', '/C', '/Q']);
  assert.deepEqual(rel(givePlan(path.join(r, 'clean'))), ['clean /T'], 'a folder with no link under it: one walk');
  assert.deepEqual(giveArgs(givePlan(path.join(r, 'clean'))[0], 'Lothsahn'), [path.join(r, 'clean'), '/setowner', 'Lothsahn', '/T', '/C', '/Q']);
  assert.deepEqual(rel(givePlan(path.join(r, 'clean'), false)), ['clean'], 'not recursive: the folder alone');
  assert.deepEqual(rel(givePlan(path.join(r, 'linked'))), [], 'a link: not given, not walked');
  assert.deepEqual(rel(givePlan(path.join(r, 'gone.log'))), [], 'a missing file: nothing (its /T would walk the tree, exit 0)');
  assert.deepEqual(rel(givePlan(path.join(r, 'tmp'))), ['tmp', 'tmp/quiet /T', 'tmp/run', 'tmp/run/deep /T', 'tmp/run/log.txt'], 'around the link, never through it');
});

test("w8045: giveRoot's daemon folder leaves out the retired app copies, and an update prunes all but the newest two", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const daemon = path.join(root, 'ffw', 'daemon');
  const names = ['app', 'app.old', 'app.failed', 'app.broken-w7090', 'app.new', 'agents', 'logs'];
  const stamps = ['20261012010101', '20261101010101', '20261127010101', '20261128010101'];
  for (const n of [...names, ...stamps.map((s) => `app.old-${s}`)]) fs.mkdirSync(path.join(daemon, n, 'machine'), { recursive: true });
  fs.writeFileSync(path.join(daemon, 'daemon.json'), '{}');
  fs.writeFileSync(path.join(daemon, 'run-daemon.ps1.old'), '');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), '1');
  fs.symlinkSync(outside, path.join(daemon, 'app.old-29990101010101'), LINK);
  // Ages: the stamps' order, the hand-made broken copy oldest.
  const age = (n: string, daysAgo: number) => fs.utimesSync(path.join(daemon, n), new Date(Date.now() - daysAgo * 86400_000), new Date(Date.now() - daysAgo * 86400_000));
  stamps.forEach((s, i) => age(`app.old-${s}`, 10 - i));
  age('app.broken-w7090', 30);

  for (const n of ['app.old', 'app.OLD-20261012010101', 'app.failed', 'app.broken', 'app.broken-w7090']) assert.ok(RETIRED_APP.test(n), n);
  for (const n of ['app', 'app.new', 'apple', 'app.older', 'agents', 'daemon.json', 'run-daemon.ps1.old']) assert.ok(!RETIRED_APP.test(n), n);

  const given = daemonGiveList(daemon).map((g) => `${path.relative(root, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`).sort();
  assert.deepEqual(given, ['ffw/daemon', 'ffw/daemon/agents /T', 'ffw/daemon/app /T', 'ffw/daemon/app.new /T', 'ffw/daemon/daemon.json /T', 'ffw/daemon/logs /T', 'ffw/daemon/run-daemon.ps1.old /T'], 'the folder itself without /T, so no walk reaches a retired copy');
  // What icacls then runs: no step names or walks a retired copy (givePlan gives the files without /T).
  const steps = daemonGiveList(daemon).flatMap((g) => givePlan(g.path, g.recursive));
  assert.ok(steps.every((g) => !RETIRED_APP.test(path.basename(g.path)) || !g.path.startsWith(daemon + path.sep)), JSON.stringify(steps));
  assert.deepEqual(steps.filter((g) => g.recursive && g.path === daemon), []);

  assert.equal(KEEP_RETIRED_APPS, 2);
  const drop = retiredAppsToPrune(daemon).map((p) => path.basename(p)).sort();
  assert.deepEqual(drop, ['app.broken-w7090', 'app.old-20261012010101', 'app.old-20261101010101'], 'the newest two app.old-* stay; app.old, app.failed and the link are never pruned');
  const said: string[] = [];
  pruneRetiredApps(daemon, (s) => said.push(s));
  assert.deepEqual(fs.readdirSync(daemon).sort(), ['agents', 'app', 'app.failed', 'app.new', 'app.old', 'app.old-20261127010101', 'app.old-20261128010101', 'app.old-29990101010101', 'daemon.json', 'logs', 'run-daemon.ps1.old']);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), 'nothing through a link');
  assert.match(said.join('\n'), /Removed 3 retired daemon app copies/);
  said.length = 0;
  pruneRetiredApps(daemon, (s) => said.push(s));
  assert.deepEqual(said, [], 'a second update has nothing to prune and says nothing');
});

test('w8045: the retired-copy checks read Windows paths (a root on D: under work) by name only', () => {
  const p = path.win32;
  const d = String.raw`D:\work\ffw\daemon`;
  assert.deepEqual(p.parse(d).dir.split('\\'), ['D:', 'work', 'ffw'], 'a real Windows path (review w8048: no escapes lost)');
  const kept = ['app', 'agents', 'daemon.json'].map((e) => p.join(d, e));
  const all = [...kept, ...['app.old', 'app.old-20261128010101', 'app.failed', 'app.broken-w7090'].map((e) => p.join(d, e))];
  assert.deepEqual(all.filter((x) => !RETIRED_APP.test(p.basename(x))), kept);
});

test('w8045 review w8048: the prune goes by the stamp in the name, oldest first, and stops at its time budget', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const daemon = path.join(root, 'daemon');
  const stamps = ['20261001000000', '20261002000000', '20261003000000', '20261004000000', '20261005000000'];
  for (const n of [...stamps.map((s) => `app.old-${s}`), 'app.broken', 'app.old']) fs.mkdirSync(path.join(daemon, n, 'x'), { recursive: true });
  // The oldest stamp was half-removed by an earlier prune: its folder is the newest by modified time.
  fs.utimesSync(path.join(daemon, `app.old-${stamps[0]}`), new Date(), new Date(Date.now() + 60_000));
  assert.deepEqual(
    retiredAppsToPrune(daemon).map((p) => path.basename(p)),
    ['app.broken', ...stamps.slice(0, 3).map((s) => `app.old-${s}`)],
    'oldest first by the stamp; an unstamped copy counts as older; mtime never keeps the half-removed one',
  );
  // A budget that runs out after two removals: the rest is left for the next update, and said.
  let clock = 0;
  const said: string[] = [];
  pruneRetiredApps(daemon, (s) => said.push(s), 3, () => clock++);
  assert.match(said[0], /Removed 2 .*; 2 left for the next update/);
  assert.deepEqual(fs.readdirSync(daemon).sort(), ['app.old', ...stamps.slice(1).map((s) => `app.old-${s}`)]);
  said.length = 0;
  pruneRetiredApps(daemon, (s) => said.push(s));
  assert.deepEqual(fs.readdirSync(daemon).sort(), ['app.old', ...stamps.slice(3).map((s) => `app.old-${s}`)]);
});

test("w8045 review w8048: giveRoot's whole list, daemon in the root or in a Dev Drive root's host folder, never walks a retired copy", (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const mkDaemon = (d: string) => {
    for (const n of ['app', 'app.new', 'app.old', 'app.failed', 'app.broken-w7090', 'app.old-20261128010101', 'logs']) fs.mkdirSync(path.join(d, n, 'machine'), { recursive: true });
    fs.writeFileSync(path.join(d, 'daemon.json'), '{}');
  };
  const steps = (l: { root: string; sandboxes: string; daemon: string; secrets: string }) =>
    giveRootList(l).flatMap((g) => givePlan(g.path, g.recursive)).map((g) => `${path.relative(base, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}`);
  const check = (got: string[], daemonRel: string) => {
    for (const s of got) {
      const [p, T] = s.split(' ');
      assert.ok(!(p.startsWith(`${daemonRel}/`) && RETIRED_APP.test(p.slice(daemonRel.length + 1).split('/')[0])), `a retired copy given: ${s}`);
      assert.ok(!(T && daemonRel.startsWith(p)), `a /T over the daemon folder: ${s}`);
    }
    for (const want of [daemonRel, `${daemonRel}/app /T`, `${daemonRel}/app.new /T`, `${daemonRel}/logs /T`, `${daemonRel}/daemon.json`]) assert.ok(got.includes(want), `${want} given: ${JSON.stringify(got)}`);
  };

  // 1. The daemon's folder in the root.
  const r1 = path.join(base, 'ffw');
  mkDaemon(path.join(r1, 'daemon'));
  fs.mkdirSync(path.join(r1, 'sandboxes'), { recursive: true });
  fs.mkdirSync(path.join(r1, 'tmp'));
  const s1 = steps({ root: r1, sandboxes: path.join(r1, 'sandboxes'), daemon: path.join(r1, 'daemon'), secrets: path.join(r1, 'secrets') });
  check(s1, 'ffw/daemon');
  assert.ok(s1.includes('ffw/tmp /T') && s1.includes('ffw') && s1.includes('ffw/sandboxes'), JSON.stringify(s1));

  // 2. A Dev Drive root: the daemon's folder and the credential in the host folder (w1070).
  const host = path.join(base, 'host');
  const r2 = path.join(base, 'dd', 'ffw');
  mkDaemon(path.join(host, 'daemon'));
  fs.mkdirSync(path.join(host, 'secrets'), { recursive: true });
  fs.mkdirSync(path.join(r2, 'sandboxes'), { recursive: true });
  const s2 = steps({ root: r2, sandboxes: path.join(r2, 'sandboxes'), daemon: path.join(host, 'daemon'), secrets: path.join(host, 'secrets') });
  check(s2, 'host/daemon');
  assert.ok(s2.includes('host/secrets /T'), JSON.stringify(s2));
});

test('w8045 review w8048: a daemon folder that cannot be listed is never walked (missing: nothing)', () => {
  assert.deepEqual(daemonGiveList(path.join(os.tmpdir(), 'no-such-daemon-w8045')), []);
});

test("w8082: giveRoot reads the owners of cache's and cache-medium's folders and walks none of them, in both layouts", (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'give-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const fill = (r: string) => {
    for (const d of ['cache/uv/x', 'cache/cargo/registry', 'cache/slots/agent1/uv/a', 'cache/slots/agent1/npm', 'cache/slots/slot2/pip', 'cache-medium/cargo', 'tmp/run', 'sandboxes']) fs.mkdirSync(path.join(r, d), { recursive: true });
    fs.writeFileSync(path.join(r, 'cache', 'slots', 'agent1', '.ff-slot-cache.json'), '{}');
    fs.writeFileSync(path.join(r, 'cache', 'uv', 'x', 'f'), '1');
    fs.mkdirSync(path.join(base, 'elsewhere'), { recursive: true });
    fs.symlinkSync(path.join(base, 'elsewhere'), path.join(r, 'cache', 'slots', 'agent1', 'planted'), LINK);
  };
  const rel = (r: string, gs: { path: string; recursive: boolean; ifNotOwned?: boolean }[]) =>
    gs.map((g) => `${path.relative(r, g.path).split(path.sep).join('/')}${g.recursive ? ' /T' : ''}${g.ifNotOwned ? ' ?' : ''}`);
  const want = [
    'cache',
    'cache/cargo /T ?',
    'cache/slots /T ?',
    'cache/slots/agent1 /T ?',
    'cache/slots/agent1/npm /T ?',
    'cache/slots/agent1/uv /T ?',
    'cache/slots/slot2 /T ?',
    'cache/slots/slot2/pip /T ?',
    'cache/uv /T ?',
    'cache-medium',
    'cache-medium/cargo /T ?',
  ].sort();
  const daemonOnly = (r: string, gs: ReturnType<typeof giveRootList>) => rel(r, gs).filter((s) => /^cache/.test(s)).sort();
  // 1. The daemon's folder in the root (D:\work\ffw on LothDesktop before its Dev Drive).
  const r1 = path.join(base, 'ffw');
  fill(r1);
  const l1 = giveRootList({ root: r1, sandboxes: path.join(r1, 'sandboxes'), daemon: path.join(r1, 'daemon'), secrets: path.join(r1, 'secrets') });
  assert.deepEqual(daemonOnly(r1, l1), want);
  assert.ok(rel(r1, l1).includes('tmp /T'), 'the rest of the root is walked as before');
  // Nothing under cache is walked unless asked (ifNotOwned), and the planted link is not even read.
  assert.ok(l1.every((g) => !isDaemonOnlyTree(r1, g.path) || !g.recursive));
  assert.ok(!rel(r1, l1).some((s) => s.includes('planted')));
  // 2. A Dev Drive root (V:\ffw), the daemon and credential in the host folder (D:\work\ffw).
  const host = path.join(base, 'host');
  const r2 = path.join(base, 'dd', 'ffw');
  fill(r2);
  fs.mkdirSync(path.join(host, 'daemon', 'app'), { recursive: true });
  const l2 = giveRootList({ root: r2, sandboxes: path.join(r2, 'sandboxes'), daemon: path.join(host, 'daemon'), secrets: path.join(host, 'secrets') });
  assert.deepEqual(daemonOnly(r2, l2), want);
  assert.deepEqual(DAEMON_ONLY_TREES, ['cache', 'cache-medium']);
  assert.deepEqual(daemonOnlySample(path.join(r1, 'nope')), []);
});

test('w8082: the daemon-only trees by Windows path: the cache on a Dev Drive V:, the root on D:', () => {
  const p = path.win32;
  assert.ok(isDaemonOnlyTree(String.raw`V:\ffw`, String.raw`V:\ffw\cache`, p));
  assert.ok(isDaemonOnlyTree('V:\\ffw\\',String.raw`v:\FFW\Cache-Medium`, p), 'any case, a trailing backslash');
  assert.ok(isDaemonOnlyTree(String.raw`D:\work\ffw`, String.raw`D:\work\ffw\cache`, p));
  for (const x of [String.raw`D:\work\ffw\cache\slots`, String.raw`D:\work\ffw\tmp`, String.raw`D:\work\ffw\daemon`, String.raw`D:\work\cache`, String.raw`D:\work\ffw\cache2`]) assert.ok(!isDaemonOnlyTree(String.raw`D:\work\ffw`, x, p), x);
  assert.ok(!isDaemonOnlyTree(String.raw`V:\ffw`, String.raw`V:\ffw\cache2`, p), 'cache2 on the Dev Drive root');
  assert.ok(!isDaemonOnlyTree(String.raw`V:\ffw`, String.raw`D:\work\ffw\cache`, p), 'the host folder is not the Dev Drive root');
});

test('w8082: notOwnedBy reads owners by SID (Windows): this account\'s folder is owned, a missing path is not', { skip: process.platform !== 'win32' }, async (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'own-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const me = process.env.USERNAME ?? os.userInfo().username;
  const missing = path.join(d, 'gone');
  assert.deepEqual(await notOwnedBy(me, [d, missing]), [missing]);
  assert.deepEqual((await notOwnedBy(String.raw`NT AUTHORITY\SYSTEM`, [d])).length, 1, 'another account: not owned');
});
