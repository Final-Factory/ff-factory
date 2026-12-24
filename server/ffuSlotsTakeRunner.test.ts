import { HOUR, git, world, deps, target, plan, rel, ffuItems, unitTarget, sweptHashes, at, own } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffuSlotMain, slotCheckout, takeSlot, releaseSlot, setAside, slotRunnerNode, slotRunnerProblem, cargoConfigRunnerNode, writeSlotCargoConfig, crlfCopies, type FfuSlotDeps } from '../machine/ffuSlots.ts';

/**
 * w3764: ffu slots (a refused take fetch cadence, the cargo runner node, line endings). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w7548: a refused take fetches the shared clone at most every FETCH_FRESH_MS; a take that gets a slot always fetches', (t) => {
  const { root, remote } = world(t);
  const count = (d: FfuSlotDeps) => {
    let n = 0;
    const g = d.git;
    d.git = (args, cwd, env) => {
      // the shared clone's fetch from origin (a slot clone's refs then come from it: w5616)
      if (args[0] === 'fetch' && args.at(-1) === 'origin') n++;
      return g(args, cwd, env);
    };
    return () => n;
  };
  const a = deps(root, 'aaaa1111', { max: 1 });
  a.now = () => Date.now();
  const fa = count(a);
  takeSlot(a, { remote });
  assert.equal(fa(), 1);
  const b = deps(root, 'bbbb2222', { max: 1, live: ['aaaa1111', 'bbbb2222'] });
  b.now = () => Date.now();
  const fb = count(b);
  for (let i = 0; i < 3; i++) assert.equal(ffuSlotMain(['take'], b), 4);
  assert.equal(fb(), 0, 'three refused takes within 2 min of the last fetch: none fetched');
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(fa(), 2, 'a take that gets (or keeps) a slot fetches even when the last fetch is fresh');
});

test('review w7552 P2-1: a waiter is never set aside a slot it holds itself, so another worker may take it', () => {
  const slot = (id: string, holder?: string) => ({ id, ...(holder ? { holder } : {}) });
  const w = (session: string) => ({ session, since: '2026-12-01T22:00:00Z', seen: '2026-12-01T22:00:00Z' });
  // H holds slot1 (free for others: stale, its work rescued first) and waits for a second slot: slot1 is no use to H.
  assert.deepEqual(setAside([w('hhhh')], [slot('slot1', 'hhhh')], 0), { left: [slot('slot1', 'hhhh')], makeable: 0, served: 0 });
  // Two waiters, two free slots, one held by the first: each gets one it can use, nothing is left for a third.
  const two = setAside([w('hhhh'), w('wwww')], [slot('slot1', 'hhhh'), slot('slot2')], 0);
  assert.deepEqual([two.left.length, two.served], [0, 2]);
  // A new slot the cap allows goes to a waiter when no free one suits it.
  assert.deepEqual(setAside([w('hhhh')], [slot('slot1', 'hhhh')], 1), { left: [slot('slot1', 'hhhh')], makeable: 0, served: 1 });
});

test("w7946: a slot's cargo runner starts the workers' node, never the daemon's, and a runner node that is gone is caught and rewritten", (t) => {
  // LothDesktop, 2026-12-03: the daemon's slot report wrote its own node (V:/ffw/daemon/node-v24.22.1, closed to Low workers)
  // into every slot, and `cargo test` there failed with "Access is denied".
  const R = 'V:\\ffw';
  const agent = path.win32.join(R, 'tools', 'node', 'node.exe');
  const daemonNode = path.win32.join(R, 'daemon', 'node-v24.22.1', 'node.exe');
  const has = (...files: string[]) => (p: string) => files.includes(p);
  assert.equal(slotRunnerNode(R, 'win32', has(agent, daemonNode), daemonNode), agent, "the daemon's report names the agent node");
  assert.equal(slotRunnerNode(R, 'win32', has(agent), agent), agent, "a worker's take names the same node");
  assert.equal(slotRunnerNode(R, 'win32', has(daemonNode), daemonNode), undefined, 'no agent node yet: no runner, never the daemon node');
  const posixNode = '/srv/ffw/daemon/node-v24/bin/node';
  assert.equal(slotRunnerNode('/srv/ffw', 'linux', has(posixNode), posixNode), posixNode, 'macOS and Linux: the node the shims run');
  assert.equal(slotRunnerNode('/srv/ffw', 'darwin', has(), '/gone/node'), undefined, 'a node that is gone is never named');

  assert.equal(cargoConfigRunnerNode('[build]\nincremental = false\n'), undefined);
  assert.equal(cargoConfigRunnerNode(`[target.'cfg(all())']\nrunner = ["V:/ffw/daemon/node-v24.22.1/node.exe", "--experimental-strip-types", "V:/ffw/ffu-sandboxes/slot2/.cargo/ffu-test-runner.ts"]\n`), 'V:/ffw/daemon/node-v24.22.1/node.exe');

  const { root } = world(t);
  const cfgFile = path.join(root, 'ffu-sandboxes', 'slot2', '.cargo', 'config.toml');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const gone = path.join(root, 'daemon', 'node-v0.0.0', 'node.exe').split(path.sep).join('/');
  fs.writeFileSync(cfgFile, `[build]\nincremental = false\n[target.'cfg(all())']\nrunner = [${JSON.stringify(gone)}, "runner.ts"]\n`);
  assert.match(slotRunnerProblem(root, 'slot2') ?? '', /slot2's cargo runner names .*node-v0\.0\.0/, 'the check catches a runner node that is not there');
  // the same code path the take and the daemon's slot report (refreshSlotCargoConfigs) run, so an update repairs every slot
  writeSlotCargoConfig(root, 'slot2');
  assert.equal(slotRunnerProblem(root, 'slot2'), undefined, 'the rewrite names a node that is there, or none');
  assert.doesNotMatch(fs.readFileSync(cfgFile, 'utf8'), /node-v0\.0\.0/);
  assert.equal(slotRunnerProblem(root, 'slot9'), undefined, 'a slot with no config has no problem');

  // the parser reads what the writer writes, node flags included
  const fake = path.join(root, 'fake-node', 'node');
  fs.mkdirSync(path.dirname(fake), { recursive: true });
  fs.writeFileSync(fake, '');
  writeSlotCargoConfig(root, 'slot2', fake, undefined, ['--experimental-strip-types']);
  assert.equal(cargoConfigRunnerNode(fs.readFileSync(cfgFile, 'utf8')), fake.split(path.sep).join('/'));
  assert.equal(slotRunnerProblem(root, 'slot2'), undefined);
  // a Windows runner in the daemon's folder is caught even where a Low worker's existence check answers true
  const inDaemon = path.join(root, 'daemon', 'node-v24.22.1', 'node.exe');
  fs.mkdirSync(path.dirname(inDaemon), { recursive: true });
  fs.writeFileSync(inDaemon, '');
  writeSlotCargoConfig(root, 'slot2', inDaemon);
  assert.match(slotRunnerProblem(root, 'slot2', fs.existsSync, 'win32') ?? '', /in the daemon's folder/);
  assert.equal(slotRunnerProblem(root, 'slot2', fs.existsSync, 'linux'), undefined, "off Windows the daemon's node is the shims' node");
});

test('w8459: crlfCopies picks the LF files written CRLF, not an eol=crlf file, a binary or one committed CRLF', () => {
  const out = [
    'i/lf    w/crlf  attr/                 \tCargo.toml',
    'i/lf    w/crlf  attr/text eol=crlf    \trun.cmd',
    'i/lf    w/lf    attr/                 \tsrc/lib.rs',
    'i/-text w/-text attr/-text            \tsave.bin',
    'i/crlf  w/crlf  attr/                 \told.txt',
    'i/lf    w/crlf  attr/                 \tdir with space/a.json\r',
    '',
  ].join('\n');
  assert.deepEqual(crlfCopies(out), ['Cargo.toml', 'dir with space/a.json']);
  // -z: NUL-separated entries, paths unquoted (as lfCheckout reads them)
  const z = ['i/lf    w/crlf  attr/                 \tünï cödé.rs', 'i/lf    w/crlf  attr/text eol=crlf    \trun.cmd', 'i/lf    w/lf    attr/                 \ta.rs', ''].join('\0');
  assert.deepEqual(crlfCopies(z), ['ünï cödé.rs']);
});

test("w8459: slots check out LF as committed: the shared clone sets core.autocrlf=input, and a take rewrites an older checkout's CRLF copies once, keeping *.cmd eol=crlf", (t) => {
  const { root, remote } = world(t);
  // origin gains a .gitattributes eol rule and a .cmd file, as ffu has
  const work = path.join(path.dirname(remote), 'w8459');
  git(['clone', '-q', remote, work]);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, '.gitattributes'), '*.cmd text eol=crlf\n');
  fs.writeFileSync(path.join(work, 'run.cmd'), '@echo off\necho hi\n');
  fs.writeFileSync(path.join(work, 'data.json'), '{\n  "a": 1\n}\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'attrs'], work);
  git(['push', '-q', 'origin', 'main'], work);
  const a = deps(root, 'aaaa1111');
  const id = takeSlot(a, { remote });
  const wt = slotCheckout(root, id);
  const repo = path.join(path.dirname(path.dirname(wt)), 'repo');
  assert.equal(git(['config', '--local', '--get', 'core.autocrlf'], repo), 'input');
  const crs = (f: string) => (fs.readFileSync(path.join(wt, f), 'latin1').match(/\r/g) ?? []).length;
  assert.equal(crs('Cargo.toml'), 0);
  assert.equal(crs('run.cmd'), 2, 'the eol=crlf rule still holds');
  assert.deepEqual(releaseSlot(a), [id]);
  // a checkout written before the fix, under core.autocrlf=true: CRLF copies of the LF files, status clean
  for (const f of ['Cargo.toml', 'data.json']) fs.rmSync(path.join(wt, f));
  git(['-c', 'core.autocrlf=true', 'checkout', '--', 'Cargo.toml', 'data.json'], wt);
  assert.equal(crs('Cargo.toml'), 1);
  // the index records the CRLF copies' stat, so status is clean under input too; an index newer than the files, as an old
  // checkout's is, keeps git from comparing their content again (racy git)
  const later = new Date(Date.now() + HOUR);
  fs.utimesSync(git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], wt), later, later);
  assert.equal(git(['status', '--porcelain'], wt), '', 'CRLF copies the index has the stat of are no change under input');
  const b = deps(root, 'bbbb2222');
  assert.equal(takeSlot(b, { remote }), id);
  assert.equal(crs('Cargo.toml'), 0);
  assert.equal(crs('data.json'), 0);
  assert.equal(crs('run.cmd'), 2);
  assert.ok(b.said.some((s) => s.includes('rewrote 2 file(s)')), b.said.join(''));
  assert.deepEqual(releaseSlot(b), [id]);
  // nothing left to rewrite: the next take says nothing of it
  const c = deps(root, 'cccc3333');
  assert.equal(takeSlot(c, { remote }), id);
  assert.ok(!c.said.some((s) => s.includes('rewrote')), c.said.join(''));
});

// w8522: on m3 (2026-12-05 22:36Z to 2026-12-06 00:42Z) three passes in a row were cut off by daemon updates in their slow steps
// while every slot was held, so the cap step, the only one that swept a held slot, never ran and the targets grew to 25 GB.
// ffuFirstSweepMode gives the first step the cap step's verdicts for held slots: warn lists them, on takes them, off as before.
test('w8522: the first step sweeps a held, idle slot with ffuFirstSweepMode on, lists it in warn (the default), leaves it off', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8522-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tg = unitTarget(root, 'slot1');
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0004' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0004')];
  const listedOf = (p: { listed?: { path: string; why: string }[] }) => (p.listed ?? []).filter((l) => l.why.startsWith('warn-only (ffuFirstSweepMode'));

  const on = await plan(root, { inUse, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'on' } });
  const it = on.items.find((i) => i.rule === 'ffu-slot-target');
  assert.equal(it?.path, tg);
  assert.deepEqual(sweptHashes(it), ['2222222222222222', '4444444444444444'], 'only the superseded sim and the dependency only it used');
  assert.equal(it?.ffuSlot, undefined, 'a sweep of a held slot carries no slot mark (the mark refuses an item whose holder runs)');
  assert.deepEqual(listedOf(on), []);

  const warn = await plan(root, { inUse, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'warn' } });
  assert.deepEqual(ffuItems(root, warn), [], 'warn removes nothing');
  const l = listedOf(warn);
  assert.deepEqual(l.map((x) => rel(root, x.path)), ['ffu-sandboxes/slot1/target']);
  assert.match(l[0].why, /^warn-only \(ffuFirstSweepMode warn, w8522\): the first step would take /);

  const off = await plan(root, { inUse, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'off' } });
  assert.deepEqual(ffuItems(root, off), []);
  assert.deepEqual(listedOf(off), []);
  assert.equal((off as { held?: unknown[] }).held, undefined, 'off: a held slot is not looked at, as before w8522');
  assert.ok(fs.existsSync(path.join(tg, 'debug', '.fingerprint')), 'planning removes nothing');

  // The first part (scope 'ffu-slots') is the w6044 step in every mode: the held slot is not looked at there.
  for (const m of ['on', 'warn', 'off']) {
    const first = await plan(root, { inUse, scope: 'ffu-slots', settings: { ffuFirstSweepMode: m } });
    assert.deepEqual(ffuItems(root, first), [], m);
    assert.equal((first as { held?: unknown[] }).held, undefined, m);
    assert.deepEqual(listedOf(first), [], m);
  }
});
