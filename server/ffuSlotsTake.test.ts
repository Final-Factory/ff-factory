import { NOW, HOUR, git, world, deps, target, plan, rel, ffuItems, unitTarget, sweptHashes, at, own } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, takeSlot, releaseSlot, setAside, slotRunnerNode, slotRunnerProblem, cargoConfigRunnerNode, writeSlotCargoConfig, crlfCopies, type FfuSlotDeps } from '../machine/ffuSlots.ts';

/**
 * w3764: ffu slots (what a take picks: CARGO_HOME match, fetch cadence, runner node, line endings). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test("w5616 (review w7445): a free slot goes first to a taker whose CARGO_HOME built it, before a warmer one; a take with another home is told its dependencies rebuild", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const a = { ...deps(root, 'aaaa1111', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotA') };
  const b = { ...deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotB'), now: () => Date.now() + 60_000 };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.cargoHome, fwd(home('slotA')));
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  const a2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), cargoHome: home('slotA') };
  assert.equal(takeSlot(a2, { remote }), 'slot1', "slotA's home built slot1: it goes first though slot2 was used later");
  assert.doesNotMatch(a2.said.join(''), /another CARGO_HOME/);
  const c = { ...deps(root, 'dddd4444', { live: ['cccc3333', 'dddd4444'] }), cargoHome: home('slotC') };
  assert.equal(takeSlot(c, { remote }), 'slot2');
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot2')?.cargoHome, fwd(home('slotC')), 'it now records the new home');
});

test("w5616 (review w7454): a same-home slot whose last holder left work is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but its finished holder's work would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), "aaaa1111's work stays where it was");
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (reviews w7454, w7455): a Medium agent's take records the CARGO_HOME it keeps: a non-sandbox worker with the same one is told of no rebuild, a sandbox taker is", (t) => {
  const { root, remote } = world(t);
  const shared = path.join(root, 'cache', 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const m = { ...deps(root, 'aaaa1111', { live: ['aaaa1111'] }), cargoHome: shared, medium: '1', keptCargoHome: shared };
  assert.equal(takeSlot(m, { remote }), 'slot1');
  assert.ok(!m.out.join('').includes('CARGO_HOME'), 'take still exports no CARGO_HOME to a Medium agent (w5947)');
  assert.equal(readSlotState(root).slots[0].cargoHome, fwd(shared));
  assert.deepEqual(releaseSlot(m), ['slot1']);
  const w = { ...deps(root, 'bbbb2222', { live: ['bbbb2222'] }), cargoHome: shared };
  assert.equal(takeSlot(w, { remote }), 'slot1');
  assert.doesNotMatch(w.said.join(''), /another CARGO_HOME/, 'the same folder: nothing rebuilds');
  assert.deepEqual(releaseSlot(w), ['slot1']);
  const m2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), medium: '1', keptCargoHome: undefined };
  assert.equal(takeSlot(m2, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].cargoHome, '(inherited)', 'a Medium home that is not known');
  assert.deepEqual(releaseSlot(m2), ['slot1']);
  const s = { ...deps(root, 'dddd4444', { live: ['dddd4444'] }), cargoHome: path.join(root, 'cache', 'slots', 'slotA', 'cargo') };
  assert.equal(takeSlot(s, { remote }), 'slot1');
  assert.match(s.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (review w7456): one take runs git status at most once per free slot for the order, and on the branch's slots only when the branch has one", (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444', 'eeee5555'];
  const takers = live.slice(0, 4).map((s, i) => at(root, s, NOW + i * 60_000, { live, max: 4 }));
  takers.forEach((d, i) => assert.equal(takeSlot(d, { branch: i === 3 ? 'feat' : undefined, remote }), `slot${i + 1}`));
  for (const d of takers) releaseSlot(d);
  const statuses = (branch: string | undefined) => {
    const e = at(root, 'eeee5555', NOW + 300_000, { live, max: 4 });
    const n: Record<string, number> = {};
    const real = e.git;
    e.git = (args, cwd, env) => {
      const k = /slot\d+/.exec(cwd ?? '')?.[0] ?? 'elsewhere';
      if (args.includes('status')) n[k] = (n[k] ?? 0) + 1;
      return real(args, cwd, env);
    };
    const id = takeSlot(e, { branch, remote });
    releaseSlot(e);
    return { id, n };
  };
  // The taken slot's checkout also gets the three a take ran before this PR (measured on main: 3, on the taken slot only).
  const feat = statuses('feat');
  assert.equal(feat.id, 'slot4');
  assert.deepEqual(feat.n, { slot4: 4 }, "the branch has a clean slot: the other checkouts are not looked at, and slot4's once for the order");
  const any = statuses(undefined);
  for (const [id, k] of Object.entries(any.n)) assert.equal(k, id === any.id ? 4 : 1, `${id}: git status once for the order`);
  assert.equal(Object.keys(any.n).length, 4, 'every free slot is looked at once');
});

test("w5616 (review w7455): a RELEASED same-home slot written to after its release is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// written after the release\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but what is in it would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'the work stays where it was');
});

for (const left of ['held by a finished holder', 'released'] as const) {
  test(`w5616 (review w7455): the branch's only slot needs a rescue (${left}) and was built with another home: a clean slot built with the taker's home is taken instead, with no rescue`, (t) => {
    const { root, remote } = world(t);
    const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
    const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
    const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
    assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot2');
    assert.deepEqual(releaseSlot(b), ['slot2']);
    if (left === 'released') assert.deepEqual(releaseSlot(a), ['slot1']);
    fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
    const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot2', 'slot1 is on feat, but it needs a rescue and was built with slotB\'s home');
    assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
    assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')));
    assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
  });
}

test("w5616 (review w7454): when no slot on the branch was built with the taker's home, a clean one built with it is taken instead", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { branch: 'other', remote }), 'slot1');
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  releaseSlot(a);
  releaseSlot(b);
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot1', "slot2 is on feat, but slot1 was built with slotA's home");
  assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
});

// w7548: the slots' lock and the line for a slot (LothDesktop, 2026-12-01: nine workers waited 30-60 min on four held slots).

test('w7548: a lock left by a stopped take is taken over at once when its process is gone, and after LOCK_STALE_MS when not known', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `dead1234 ${new Date().toISOString()} pid=4242\n`);
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (p) => p !== 4242;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'no wait for a gone owner');
  assert.match(a.said.join(''), /took over the slots' lock: its owner \(process 4242\) no longer runs/);
  assert.ok(!fs.existsSync(lock), 'the lock is given back after the take');

  // An owner that runs (or an old lock with no pid) holds it: `take --wait` looks again past LOCK_WAIT_MS instead of giving up
  // (exit 3 was w7515's and w7539's), and the lock goes once it is older than LOCK_STALE_MS.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner'), `live5678 ${new Date().toISOString()}\n`);
  let clock = Date.now();
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'], max: 2 });
  b.now = () => clock;
  b.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--wait', '30'], b), 0, b.said.join(''));
  assert.match(b.said.join(''), /held over 15 min/);
  assert.ok(clock - Date.now() >= 14 * 60_000, 'it waited for the stale line, not less');
});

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

  const warn = await plan(root, { inUse, scope: 'ffu-slots-sweep' });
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
