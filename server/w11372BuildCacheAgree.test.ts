import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CleanupGuard } from './cleanup.ts';
import { judgeWithGit, planFolders, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { planInstallLeftovers } from './installLeftovers.ts';

/**
 * w11372 (for w11176), LothLaptop, 2026-12-27: `ff-leftovers folders` said DELETE for sandboxes/slot1/Builds/cache (2.0 GB, one
 * build), of which every pass keeps the newest 2, and for four empty target/debug/incremental folders no pass ever takes.
 */
const HOUR = 3_600_000;
const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

/** Sets the age of `p` and of everything in it. */
function age(p: string, hours: number) {
  if (fs.lstatSync(p).isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n), hours);
  const at = (Date.now() - hours * HOUR) / 1000;
  fs.utimesSync(p, at, at);
}

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11372-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sb = path.join(root, 'sandboxes', 'slot1');
  fs.mkdirSync(sb, { recursive: true });
  const build = (rel: string, hours: number) => {
    const p = path.join(sb, rel);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'player.bin'), 'x'.repeat(100));
    age(p, hours);
    return p;
  };
  const facts: CleanupFacts = {
    at: new Date(Date.now() + 1000).toISOString(),
    connected: true,
    root,
    tempRoot: path.join(root, 'tmp'),
    sandboxes: [{ id: 'slot1', path: sb }],
    live: [],
    known: [],
    resumable: [],
    owners: {},
    open: [],
    closed: [],
    contextAt: new Date().toISOString(),
  };
  const ctx: SlotContext = { host: 'test', alive: () => false, procs: ['node other.js'] };
  const guard: CleanupGuard = { keep: [path.join(root, 'repo')], inUse: [], home: path.join(root, 'home') };
  const rel = (p: string) => path.relative(root, p).split(path.sep).join('/');
  /** What the daemon's pass would remove. */
  const pass = async () => (await planInstallLeftovers({ root, sandboxes: [sb], tempRoots: [], guard, procs: [{ pid: 1, ppid: 0, cmd: 'node other.js' }] })).items.map((i) => rel(i.path)).sort();
  const listed = async () => await planFolders(facts, { slots: ctx, sizes: 'none' });
  const deletes = async () => (await listed()).filter((r) => r.verdict === 'delete').map((r) => rel(r.path)).sort();
  return { root, sb, build, facts, ctx, rel, pass, listed, deletes };
}

test('w11372: a build cache keeps its newest 2 builds in ff-leftovers as in the pass, and the folder itself is never DELETE', async (t) => {
  const w = world(t);
  const lone = w.build('Builds/cache/aaa-win', 62 * 24);
  assert.deepEqual(await w.pass(), []);
  assert.deepEqual(await w.deletes(), [], 'the one build stays, however old');
  const row = (await w.listed()).find((r) => r.path === lone);
  assert.match(row!.why, /one of the newest 2 cached builds/);

  w.build('Builds/cache/bbb-win', 48);
  w.build('Builds/cache/ccc-win', 24);
  w.build('.nightly-builds/cache/ddd', 90);
  w.build('.nightly-builds/cache/eee', 80);
  w.build('.nightly-builds/cache/fff', 70);
  const old = ['sandboxes/slot1/.nightly-builds/cache/ddd', 'sandboxes/slot1/Builds/cache/aaa-win'];
  assert.deepEqual(await w.pass(), old);
  assert.deepEqual(await w.deletes(), old);

  const check = async (p: string) => (await judgeWithGit(p, w.facts, Date.now(), w.ctx)).verdict;
  assert.equal(await check(path.join(w.sb, 'Builds', 'cache')), 'keep');
  assert.equal(await check(path.join(lone, 'player.bin')), 'keep', 'never part of a build');
  assert.equal(await check(lone), 'delete');
});

test('w11372: a build beyond the newest 2 stays while it was written within the 6 h, or while its sandbox has a worker', async (t) => {
  const w = world(t);
  for (const [n, h] of [['aaa', 5], ['bbb', 4], ['ccc', 3]] as const) w.build(`Builds/cache/${n}`, h);
  assert.deepEqual(await w.pass(), []);
  assert.deepEqual(await w.deletes(), []);
  assert.match((await w.listed()).find((r) => r.path.endsWith('aaa'))!.why, /written in the last 6 h/);

  age(path.join(w.sb, 'Builds', 'cache', 'aaa'), 50);
  assert.deepEqual(await w.deletes(), ['sandboxes/slot1/Builds/cache/aaa']);
  const owned = { ...w.facts, live: ['a1a1a1a1'], known: ['a1a1a1a1'], owners: { a1a1a1a1: { sandbox: 'slot1', requests: [{ id: 'w1', status: 'active' }] } } } as unknown as CleanupFacts;
  assert.ok((await planFolders(owned, { slots: w.ctx, sizes: 'none' })).every((r) => r.verdict === 'keep'));
});

test('w11372: an empty incremental cache of an ffu slot is not listed, as the pass never takes it; one with a file in it is', async (t) => {
  const w = world(t);
  const slot = path.join(w.root, 'ffu-sandboxes', 'slot1');
  const inc = path.join(slot, 'target', 'debug', 'incremental');
  fs.mkdirSync(inc, { recursive: true });
  fs.writeFileSync(path.join(slot, 'target', 'CACHEDIR.TAG'), TAG);
  fs.writeFileSync(path.join(w.root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1' }] }));
  age(slot, 30);
  const at = 'ffu-sandboxes/slot1/target/debug/incremental';
  assert.ok(!(await w.pass()).includes(at));
  assert.ok(!(await w.listed()).some((r) => w.rel(r.path) === at), 'not listed at all');
  const empty = await judgeWithGit(inc, w.facts, Date.now(), w.ctx);
  assert.equal(empty.verdict, 'keep');
  assert.match(empty.why, /is empty: nothing to free/);

  fs.writeFileSync(path.join(inc, 'query-cache.bin'), 'x'.repeat(100));
  age(slot, 30);
  assert.ok((await w.pass()).includes(at));
  assert.ok((await w.deletes()).includes(at));
});
