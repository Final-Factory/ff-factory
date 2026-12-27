// w11626: disk_usage counted every slot cache's APFS clones in full; it now says how much of a slot cache is shared clones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DiskUsage, type DiskUsageDeps } from './diskUsage.ts';
import { isSlotCache, slotCloneBytes, slotClonesCommand } from './slotClones.ts';
import { renderDiskUsage, rollUp, type DiskUsageReport, type WalkNode, type WalkResult } from '../shared/diskUsage.ts';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const tmp = (t: { after: (fn: () => void) => void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11626-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const node = (p: string, b = 0, more: Partial<WalkNode> = {}): WalkNode => ({ p, b, f: 1, d: 0, m: 0, ...more });
const result = (nodes: WalkNode[]): WalkResult => ({ root: '/ffw', sizeKind: 'allocated', maxDepth: 3, complete: true, entries: 1, ms: 1, nodes });

test('w11626: the slot caches are cache/slots/<name>, nothing else', () => {
  assert.deepEqual(['cache/slots/agent1', 'cache/slots', 'cache/uv', 'cache/slots/agent1/npm', 'sandboxes/slot1/Library'].map(isSlotCache), [true, false, false, false, false]);
});

test('w11626: shared bytes add up to the parents, the root line and the "+N more" line; a line without them is unchanged', () => {
  const nodes = [node(''), node('cache'), node('cache/uv', 2 * GB), node('cache/slots'), ...[1, 2, 3].map((i) => node(`cache/slots/agent${i}`, 2 * GB, { u: 1, at: 5, s: 1.5 * GB }))];
  assert.equal(rollUp({ nodes }).shared, 4.5 * GB);
  const r: DiskUsageReport = { v: 1, startedAt: new Date(0).toISOString(), finishedAt: new Date(9).toISOString(), why: 'asked', how: 'x', volumes: [], roots: [result(nodes)] };
  const text = renderDiskUsage(r, { now: 10, perFolder: 2 });
  assert.match(text, /^\/ffw {2}8\.00 GB \(4\.50 GB of it shared clones: takes at most 3\.50 GB\), /m);
  assert.match(text, / slots {2}6\.00 GB \(4\.50 GB of it shared clones: takes at most 1\.50 GB\), /);
  assert.match(text, / agent1 {2}2\.00 GB \(1\.50 GB of it shared clones: takes at most 0\.50 GB\), /);
  assert.match(text, /\+1 more: 2\.00 GB \(1\.50 GB of it shared clones: takes at most 0\.50 GB\), /);
  assert.match(text, / uv {2}2\.00 GB, /);
  assert.match(text, /copy-on-write clones counted in full per copy/);
});

/** A DiskUsage over two slot caches and one sandbox folder, 2 GB each; `reach`: the units the walker gets to. */
function scanner(appDir: string, slotClones: NonNullable<DiskUsageDeps['slotClones']>, o: { reach?: () => string[]; now?: () => number } = {}) {
  const log: string[] = [];
  const units = ['cache/slots/a', 'cache/slots/b', 'sandboxes/s/Library'];
  const d = new DiskUsage({
    appDir,
    roots: () => [{ path: '/ffw', depth: 3 }],
    walk: async (s) => {
      if (!s.units) return { results: [result([node(''), ...units.map((p) => node(p, 0, { f: 0, u: 1 }))])] };
      const reach = o.reach?.();
      return { results: s.units.filter((u) => !reach || reach.includes(path.basename(u))).map((u) => ({ ...result([node('', 2 * GB)]), root: u })) };
    },
    slotClones,
    stopWalks: () => 0,
    statfs: async () => undefined,
    low: () => false,
    log: (x) => log.push(x),
    ...(o.now ? { now: o.now } : {}),
  });
  const shared = (r: DiskUsageReport) => Object.fromEntries(r.roots[0]!.nodes.filter((n) => n.u).map((n) => [path.basename(n.p), n.s]));
  return { d, log, shared };
}
const A = path.join('/ffw', 'cache', 'slots', 'a');
const B = path.join('/ffw', 'cache', 'slots', 'b');

test('w11626: a scan asks for the slot caches only, never keeps more shared than the size, and keeps the figure with the counts it belongs to', async (t) => {
  let now = 1_000_000;
  let reach = ['a', 'b', 'Library'];
  const asked: string[][] = [];
  let answer = new Map([[A, GB], [B, 5 * GB]]);
  const s = scanner(tmp(t), async (u) => (asked.push([...u].sort()), { shared: answer }), { reach: () => reach, now: () => now });
  assert.deepEqual(s.shared(await s.d.run('asked')), { a: GB, b: 2 * GB, Library: undefined });
  assert.deepEqual(asked, [[A, B]]);
  // Only b is walked again: a keeps its earlier counts and the shared bytes read with them.
  now += 1000;
  reach = ['b'];
  answer = new Map([[A, 7], [B, 9]]);
  assert.deepEqual(s.shared(await s.d.run('asked')), { a: GB, b: 9, Library: undefined });
  // No slot cache walked: nothing to read.
  now += 1000;
  reach = ['Library'];
  await s.d.run('asked');
  assert.equal(asked.length, 2);
});

test('w11626: a reading that fails leaves plain sizes, says so in the log and does not fail the scan', async (t) => {
  const s = scanner(tmp(t), async () => ({ shared: new Map(), error: 'the walker ended with 1' }));
  const r = await s.d.run('asked');
  assert.equal(r.roots[0]!.complete, true);
  assert.deepEqual(s.shared(r), { a: undefined, b: undefined, Library: undefined });
  assert.doesNotMatch(renderDiskUsage(r), /of it shared clones/);
  assert.ok(s.log.some((x) => /shared clones were read for 0 of 2: the walker ended with 1/.test(x)), s.log.join('\n'));
});

test('w11626: a shutdown while the clones are read ends the scan and keeps nothing', async (t) => {
  const dir = tmp(t);
  const s = scanner(dir, async () => (s.d.stop(), { shared: new Map() }));
  await assert.rejects(s.d.run('asked'), /shutting down/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('w11626: the reader runs at low priority, and off macOS nothing is read', async () => {
  const c = slotClonesCommand();
  assert.deepEqual([c.cmd, c.args[0]], ['/usr/bin/python3', '-I']);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);
  try {
    c.lower!(child.pid!);
    assert.equal(os.getPriority(child.pid!), os.constants.priority.PRIORITY_LOW);
  } finally {
    child.kill('SIGKILL');
  }
  if (process.platform !== 'darwin') assert.deepEqual(await slotCloneBytes(['/x/cache/slots/a']), { shared: new Map() });
});

test('w11626: real cp -c clones: the seed\'s are shared, a family only slot caches hold counts once, own files count in full', { skip: process.platform !== 'darwin' && 'APFS is macOS only' }, async (t) => {
  const cache = path.join(tmp(t), 'cache');
  const at = (...p: string[]) => path.join(cache, ...p);
  const write = (p: string, mb: number) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, Buffer.alloc(mb * MB, 7)));
  write(at('uv', 'seed.bin'), 4);
  write(at('uv', 'moved.bin'), 2);
  fs.mkdirSync(at('slots'));
  for (const s of ['a', 'b']) {
    fs.mkdirSync(at('slots', s));
    execFileSync('/bin/cp', ['-cR', at('uv'), at('slots', s, 'uv')]);
  }
  // The seed moves on: moved.bin's blocks are now held by the two slot caches alone.
  fs.rmSync(at('uv', 'moved.bin'));
  write(at('slots', 'b', 'own.bin'), 1);
  fs.linkSync(at('slots', 'b', 'own.bin'), at('slots', 'b', 'own-link.bin'));
  const r = await slotCloneBytes([at('slots', 'a'), at('slots', 'b')]);
  assert.equal(r.error, undefined);
  assert.equal(r.shared.get(at('slots', 'a')), 4 * MB, 'a: the seed\'s file is shared; moved.bin counts here, once');
  assert.equal(r.shared.get(at('slots', 'b')), 6 * MB, 'b: both clones are shared; its own file is not');
  assert.equal((await slotCloneBytes([at('slots', 'a')], { python: at('no-python') })).shared.size, 0);
});
