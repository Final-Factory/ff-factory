import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeWithGit, planFolders, renderFolders, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import type { SessionOwner } from './resumable.ts';

/**
 * w9542: three big leftovers on m5 that `ff-leftovers` judged KEEP for want of a rule (disk 16 GB free of 926): a ParrelSync
 * clone of slot2 (24 GB, idle since 2026-11-26), a second cargo target in ffu slot4 (target-mine, 11.4 GB, idle since
 * 2026-12-05) and an old local release lane's Mac players in slot1/cicd/builds (6.8 GB, 2026-10-07). One fixture per rule,
 * plus the slot caches' summary row.
 */
const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';
const DAY = 86_400_000;

/** Sets every file and folder under `p` (and `p`) to `ms` ago. */
function age(p: string, ms: number) {
  const t = (Date.now() - ms) / 1000;
  const walk = (q: string) => {
    const st = fs.lstatSync(q);
    if (st.isDirectory()) for (const n of fs.readdirSync(q)) walk(path.join(q, n));
    if (!st.isSymbolicLink()) fs.utimesSync(q, t, t);
  };
  walk(p);
}

function world(t: { after: (fn: () => void) => void }, owners: Record<string, SessionOwner> = {}, live: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w9542-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sandboxes = ['slot1', 'slot2'].map((id) => ({ id, path: path.join(root, 'sandboxes', id) }));
  for (const sb of sandboxes) fs.mkdirSync(path.join(sb.path, 'Assets'), { recursive: true });
  // The ParrelSync clone of slot2: its marker, a link to the sandbox's Assets, its own Library.
  const clone = path.join(root, 'sandboxes', 'slot2_clone_0');
  fs.mkdirSync(path.join(clone, 'Library', 'Artifacts', 'ab'), { recursive: true });
  fs.writeFileSync(path.join(clone, 'Library', 'Artifacts', 'ab', 'x.info'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(clone, '.clone'), '');
  fs.writeFileSync(path.join(clone, '.parrelsyncarg'), 'client');
  fs.symlinkSync(path.join(sandboxes[1]!.path, 'Assets'), path.join(clone, 'Assets'));
  // The release lane's output in slot1.
  const cicd = path.join(sandboxes[0]!.path, 'cicd');
  fs.mkdirSync(path.join(cicd, 'builds', 'abc123-mac', 'Game.app'), { recursive: true });
  fs.writeFileSync(path.join(cicd, 'builds', 'abc123-mac', 'Game.app', 'bin'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(cicd, 'build-green.log'), 'ok');
  fs.writeFileSync(path.join(cicd, 'release-lane.json'), '{}');
  // ffu slot4: its own target/ and a second one a worker pointed CARGO_TARGET_DIR at.
  const slot = path.join(root, 'ffu-sandboxes', 'slot4');
  for (const tgt of ['target', 'target-mine']) {
    fs.mkdirSync(path.join(slot, tgt, 'debug', 'deps'), { recursive: true });
    fs.writeFileSync(path.join(slot, tgt, 'debug', 'deps', 'libffu.rlib'), 'x'.repeat(1000));
    fs.writeFileSync(path.join(slot, tgt, 'CACHEDIR.TAG'), TAG);
  }
  fs.mkdirSync(path.join(slot, 'ffu', 'src'), { recursive: true });
  fs.mkdirSync(path.join(slot, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot4', holder: 'a1a1a1a1' }] }));
  // Two slot caches, which are never a candidate.
  for (const id of ['agent1', 'agent2']) fs.mkdirSync(path.join(root, 'cache', 'slots', id, 'npm'), { recursive: true });
  const facts: CleanupFacts = {
    at: new Date(Date.now() + 1000).toISOString(),
    connected: true,
    root,
    tempRoot: path.join(root, 'tmp'),
    sandboxes,
    live: ['a1a1a1a1', ...live],
    resumable: [],
    owners,
    open: [],
    closed: [],
    contextAt: new Date().toISOString(),
  };
  const ctx = (procs: string[] = []): SlotContext => ({ host: 'test', alive: () => false, procs });
  return { root, clone, cicd, slot, facts, ctx };
}

test('w9542 rule 1: an idle ParrelSync clone is DELETE whole; its Library alone while a worker is in its sandbox; KEEP while fresh or open', async (t) => {
  const { clone, facts, ctx } = world(t);
  age(clone, 10 * DAY);
  const whole = await judgeWithGit(clone, facts, Date.now(), ctx());
  assert.equal(whole.verdict, 'delete', whole.why);
  assert.equal(whole.kind, 'parrel-clone');
  assert.match(whole.why, /ParrelSync clone slot2_clone_0 of sandbox slot2: its Library was not written for 10 days \(over 7\)/);
  // A Unity editor on the clone keeps it, and so do unread processes.
  const open = await judgeWithGit(clone, facts, Date.now(), ctx([`/Applications/Unity/Unity.app/Contents/MacOS/Unity -projectPath ${clone}`]));
  assert.equal(open.verdict, 'keep');
  assert.match(open.why, /held open: a Unity process names it/);
  assert.equal((await judgeWithGit(clone, facts, Date.now(), { host: 'test', alive: () => false })).verdict, 'keep');
  // A UnityLockfile left by a killed editor, in a Temp untouched as long, does not keep it; a fresh one does.
  fs.mkdirSync(path.join(clone, 'Temp'));
  fs.writeFileSync(path.join(clone, 'Temp', 'UnityLockfile'), '');
  age(path.join(clone, 'Temp'), 10 * DAY);
  assert.equal((await judgeWithGit(clone, facts, Date.now(), ctx())).verdict, 'delete');
  fs.utimesSync(path.join(clone, 'Temp', 'UnityLockfile'), new Date(), new Date());
  assert.match((await judgeWithGit(clone, facts, Date.now(), ctx())).why, /open \(Temp\/UnityLockfile, Temp written 0 min ago\)/);
  fs.rmSync(path.join(clone, 'Temp'), { recursive: true });
  // Its own other files are never a candidate.
  assert.equal((await judgeWithGit(path.join(clone, '.parrelsyncarg'), facts, Date.now(), ctx())).verdict, 'keep');
  // Written within 7 days: KEEP.
  fs.writeFileSync(path.join(clone, 'Library', 'Artifacts', 'ab', 'y.info'), 'y');
  fs.utimesSync(path.join(clone, 'Library', 'Artifacts', 'ab'), new Date(), new Date());
  const fresh = await judgeWithGit(clone, facts, Date.now(), ctx());
  assert.equal(fresh.verdict, 'keep');
  assert.match(fresh.why, /within 7 days/);
});

test('w9542 rule 1: a clone of a sandbox a worker is in gives up only its Library; no .clone marker is no clone', async (t) => {
  const { clone, facts, ctx, root } = world(t, { b2b2b2b2: { sandbox: 'slot2', requests: [{ id: 'w1', status: 'open' }] } as unknown as SessionOwner }, ['b2b2b2b2']);
  age(clone, 10 * DAY);
  const whole = await judgeWithGit(clone, facts, Date.now(), ctx());
  assert.equal(whole.verdict, 'keep');
  assert.match(whole.why, /slot2 is in use .*only its Library is a candidate/);
  const lib = await judgeWithGit(path.join(clone, 'Library'), facts, Date.now(), ctx());
  assert.equal(lib.verdict, 'delete', lib.why);
  assert.match(lib.why, /slot2_clone_0 of sandbox slot2's Library/);
  const plan = await planFolders(facts, { now: Date.now(), slots: ctx(), sizes: 'none' });
  assert.ok(plan.some((r) => r.path === path.join(clone, 'Library') && r.verdict === 'delete'), 'planFolders lists the Library of a kept clone');
  fs.rmSync(path.join(clone, '.clone'));
  assert.match((await judgeWithGit(clone, facts, Date.now(), ctx())).why, /no ParrelSync \.clone marker/);
  assert.ok(root);
});

test('w9542 rule 2: a second cargo target in an ffu slot is DELETE after 24 h with nothing naming the slot, even while the slot is held', async (t) => {
  const { slot, facts, ctx } = world(t);
  age(path.join(slot, 'target-mine'), 2 * DAY);
  const at = (rel: string, procs?: string[]) => judgeWithGit(path.join(slot, rel), facts, Date.now(), ctx(procs));
  const mine = await at('target-mine');
  assert.equal(mine.verdict, 'delete', mine.why);
  assert.equal(mine.kind, 'ffu-slot-target');
  assert.match(mine.why, /extra cargo target target-mine\/ in ffu slot4/);
  // The held slot's own target stays warm; its other files stay.
  assert.equal((await at('target')).verdict, 'keep');
  assert.equal((await at('notes')).verdict, 'keep');
  // A process in the slot keeps it; so does a write within 24 h.
  assert.equal((await at('target-mine', [`cargo build --manifest-path ${slot}/ffu/Cargo.toml`])).verdict, 'keep');
  fs.utimesSync(path.join(slot, 'target-mine', 'debug', 'deps'), new Date(), new Date());
  const fresh = await at('target-mine');
  assert.equal(fresh.verdict, 'keep');
  assert.match(fresh.why, /within idleCacheHours \(24 h\)/);
});

test('w9542 rule 3: a sandbox\'s cicd/builds and cicd/build-*.log older than 7 days are DELETE; newer ones and the lane\'s other files KEEP', async (t) => {
  const { cicd, facts, ctx } = world(t);
  age(cicd, 30 * DAY);
  const build = await judgeWithGit(path.join(cicd, 'builds', 'abc123-mac'), facts, Date.now(), ctx());
  assert.equal(build.verdict, 'delete', build.why);
  assert.equal(build.kind, 'sandbox-output');
  assert.match(build.why, /slot1's local release lane output \(cicd\/builds\/abc123-mac\): nothing in it was written for 30 days/);
  assert.equal((await judgeWithGit(path.join(cicd, 'build-green.log'), facts, Date.now(), ctx())).verdict, 'delete');
  assert.equal((await judgeWithGit(path.join(cicd, 'release-lane.json'), facts, Date.now(), ctx())).verdict, 'keep');
  assert.equal((await judgeWithGit(path.join(cicd, 'builds', 'abc123-mac'), facts, Date.now(), ctx([`steamcmd +run_app_build ${cicd}/builds/abc123-mac/x.vdf`]))).verdict, 'keep');
  fs.utimesSync(path.join(cicd, 'builds', 'abc123-mac', 'Game.app'), new Date(), new Date());
  assert.match((await judgeWithGit(path.join(cicd, 'builds', 'abc123-mac'), facts, Date.now(), ctx())).why, /within 7 days/);
});

test('w9542: `folders` lists all three as DELETE and the slot caches as one KEEP row, measured only with --cache-cost', async (t) => {
  const { clone, cicd, slot, facts, ctx, root } = world(t);
  age(clone, 10 * DAY);
  age(cicd, 30 * DAY);
  age(path.join(slot, 'target-mine'), 2 * DAY);
  const plan = await planFolders(facts, { now: Date.now(), slots: ctx(), platform: 'linux' });
  const del = plan.filter((r) => r.verdict === 'delete').map((r) => path.relative(root, r.path).replaceAll('\\', '/')).sort();
  assert.deepEqual(del, ['ffu-sandboxes/slot4/target-mine', 'sandboxes/slot1/cicd/build-green.log', 'sandboxes/slot1/cicd/builds/abc123-mac', 'sandboxes/slot2_clone_0']);
  const caches = plan.find((r) => r.path === path.join(root, 'cache', 'slots'))!;
  assert.equal(caches.verdict, 'keep');
  assert.equal(caches.bytes, undefined);
  assert.match(caches.why, /2 per-agent slot caches.*--cache-cost/);
  assert.match(renderFolders(plan, facts), /DELETE .*slot2_clone_0/);
  // --cache-cost: the row is measured; on macOS its shared part is shown apart (a stub stands in for APFS's count here).
  fs.writeFileSync(path.join(root, 'cache', 'slots', 'agent1', 'npm', 'blob'), 'x'.repeat(10_000));
  const costed = await planFolders(facts, { now: Date.now(), slots: ctx(), platform: 'darwin', cacheCost: true, privateBytes: async (ps) => ps.map((p) => (p.endsWith(path.join('cache', 'slots')) ? 1000 : null)) });
  const row = costed.find((r) => r.path === path.join(root, 'cache', 'slots'))!;
  assert.equal(row.bytes, 1000);
  assert.ok((row.cloned ?? 0) >= 9000, `cloned ${row.cloned}`);
  assert.equal(costed.freed, plan.freed, 'the KEEP row is not counted in what the DELETE rows free');
});
