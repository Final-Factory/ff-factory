/** w11707: closed workers' folders that can never be archived are listed with size and reason, with the archive store, and the operators are told once. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACK_IDLE_MS, PACK_MAX_BYTES, PACK_MAX_ENTRIES, PACK_STORE_BYTES, packClosedTemp, packStore, type PackDeps } from '../machine/closedTempPack.ts';
import type { ClosedPacks } from '../shared/types.ts';
import { Borrowers } from './borrowers.ts';
import { CleanupRunner, describeCleanup, describeCleanupItems } from './cleanup.ts';
import { ClosedPacksAlert, NEVER_NOTICE_BYTES, packsLine, packsOf } from './closedPacks.ts';
import { A, B, MIN, place, there } from './test/closedTemp.fixtures.ts';

const GB = 1024 ** 3;

function world(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11707-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temp = path.join(root, 'tmp');
  const folder = (id: string, files: number, bytes: number) => {
    const dir = path.join(temp, `ffa-${id}`, 'out');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < files; i++) fs.writeFileSync(path.join(dir, `${i}.bin`), Buffer.alloc(bytes, i));
    return path.dirname(dir);
  };
  let found: ClosedPacks | undefined;
  const pass = async (over: Partial<PackDeps> = {}) => {
    found = undefined;
    const closed = fs.readdirSync(temp).map((n) => path.join(temp, n));
    const done = await packClosedTemp({ root, tempRoots: [temp], closed, low: false, still: () => true, user: async () => undefined, guard: () => undefined, borrowers: new Borrowers({ roots: () => [root] }), log: () => undefined, act: true, now: () => Date.now() + PACK_IDLE_MS + MIN, free: async () => 1e12, found: (x) => (found = x), ...over });
    return { done: done.map((x) => x.dir), found: found! };
  };
  return { root, temp, folder, pass, store: packStore(root) };
}

test('the limits are 1 GB, 200,000 entries and 5 GB of archives', () => {
  assert.deepEqual([PACK_MAX_BYTES, PACK_MAX_ENTRIES, PACK_STORE_BYTES], [GB, 200_000, 5 * GB]);
});

test('a folder over the size limit is named with its whole size, not where the listing stopped; nothing of it goes', async (t) => {
  const w = world(t);
  const big = w.folder(A, 4, 1000);
  const small = w.folder(B, 1, 10);
  const { done, found } = await w.pass({ max: { bytes: 1500, entries: 100 } });
  assert.deepEqual(done, [small]);
  assert.deepEqual(found.never.map((x) => [x.path, x.bytes, x.entries]), [[big, 4000, 6]]);
  assert.match(found.never[0]!.why, /^over the 0\.0 GB one archive may hold$/);
  assert.deepEqual([found.neverCount, found.neverBytes, found.unjudged], [1, 4000, undefined]);
  assert.ok(found.store.bytes! > 0 && found.store.limitBytes === PACK_STORE_BYTES);
  assert.equal(fs.readdirSync(path.join(big, 'out')).length, 4);
});

test('a folder over the entry limit is named, before its 48 hours too; one past both limits says both', async (t) => {
  const w = world(t);
  w.folder(A, 9, 100);
  const { done, found } = await w.pass({ max: { bytes: 1e6, entries: 5 }, now: Date.now });
  assert.deepEqual(done, []);
  assert.deepEqual([found.never[0]!.entries, found.never[0]!.why], [11, 'over the 5 files and folders one archive may hold']);
  const both = await w.pass({ max: { bytes: 500, entries: 5 } });
  assert.match(both.found.never[0]!.why, /archive may hold, and over the 5 files/);
});

test('a folder the full store has no room for is named, in a dry run too, and leaves the list once there is room', async (t) => {
  const w = world(t);
  const dir = w.folder(A, 2, 1000);
  fs.mkdirSync(w.store, { recursive: true });
  const other = path.join(w.store, 'ffa-old-20260101T000000Z.tar.gz');
  fs.writeFileSync(other, Buffer.alloc(9000));
  const seen: PackDeps['seen'] = new Map();
  for (const act of [false, true]) {
    const { done, found } = await w.pass({ storeMax: 10_000, act, seen: act ? seen : new Map() });
    assert.deepEqual(done, []);
    assert.deepEqual(found.never.map((x) => [x.path, x.bytes]), [[dir, 2000]]);
    assert.match(found.never[0]!.why, /the archive store has no room for it/);
    assert.deepEqual(found.store, { path: w.store, bytes: 9000, limitBytes: 10_000 });
  }
  // Not asked again within the 6 hours, and still listed.
  assert.equal((await w.pass({ storeMax: 10_000, seen })).found.neverCount, 1);
  assert.ok(there(dir) && there(other), 'nothing was deleted');
  const later = await w.pass({ storeMax: 100_000, seen, now: () => Date.now() + PACK_IDLE_MS + 7 * 60 * MIN });
  assert.deepEqual([later.done, later.found.neverCount], [[dir], 0]);
});

test('a folder no pass came to yet is counted, and one resumed is not listed', async (t) => {
  const w = world(t);
  w.folder(A, 3, 1000); w.folder(B, 3, 1000);
  const cut = await w.pass({ max: { bytes: 100, entries: 100 }, until: 0 });
  assert.deepEqual([cut.found.neverCount, cut.found.unjudged], [1, 1]);
  const back = await w.pass({ max: { bytes: 100, entries: 100 }, still: (d) => d.endsWith(B) });
  assert.deepEqual(back.found.never.map((x) => path.basename(x.path)), [`ffa-${B}`]);
});

test("the daemon's pass keeps what it found for the summary, and forgets it when the rule does not run", async (t) => {
  const p = place(t); const dir = p.folder(A);
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
  const i = p.i as unknown as { packClosedTemp(low: boolean, dry?: boolean): Promise<unknown>; closedPacks?: ClosedPacks; welcomed: boolean };
  await i.packClosedTemp(false, true);
  assert.deepEqual([i.closedPacks!.neverCount, i.closedPacks!.store.bytes, i.closedPacks!.store.limitBytes], [0, 0, 5 * GB]);
  i.welcomed = false;
  await i.packClosedTemp(false);
  assert.equal(i.closedPacks, undefined);
});

// ---- the listing

const packs = (over: Partial<ClosedPacks> = {}, bytes = 0): ClosedPacks => ({ store: { path: '/f/closed-temp', bytes, limitBytes: 5 * GB }, never: [], neverCount: 0, neverBytes: 0, ...over });
const never = (n: number) => ({ never: [{ path: '/f/tmp/ffa-272e2472', bytes: n, entries: 1234, why: 'over the 1.0 GB one archive may hold' }], neverCount: 1, neverBytes: n });

test("a pass's summary carries it, and the listing shows each folder with size and reason, and how full the store is", async () => {
  const done: unknown[] = [];
  const r = new CleanupRunner({ settings: () => ({ everyMinutes: 60, softFreeGB: 1 }), diskPaths: () => ['/x'], statfs: async () => ({ free: 100 * GB, total: 200 * GB }), pass: async () => ({ removed: [], failed: [], bytes: 0 }), consumers: async () => [], packs: () => packs(never(5.7 * GB), 2 * GB), log: () => undefined, done: (s) => void done.push(s) });
  const s = (await r.tick())!;
  assert.deepEqual(s.packs, packs(never(5.7 * GB), 2 * GB));
  assert.equal(done.length, 1);
  assert.match(describeCleanup(s), /temp folders: 2\.0 GB of 5\.0 GB \(40%\); 1 folder\(s\) can never be archived, 5\.7 GB\./);
  assert.match(describeCleanupItems(s), /can never be archived.*\n- \/f\/tmp\/ffa-272e2472 {2}5\.7 GB, 1234 files and folders {2}\(over the 1\.0 GB one archive may hold\)/);
});

test('an older daemon sends none, and a malformed one is dropped', () => {
  for (const bad of [undefined, null, 'x', {}, { store: {} }, { ...packs(), never: 'x' }, { ...packs(), neverBytes: Number.NaN }]) assert.deepEqual([packsOf(bad), packsLine(bad)], [undefined, '']);
  assert.deepEqual(packsOf({ ...packs(), never: [null, { path: 1 }] })!.never, []);
});

// ---- the notice

function alerts() {
  let file: unknown;
  const said: string[] = [];
  const open = () => new ClosedPacksAlert({ load: () => file, save: (v) => void (file = JSON.parse(JSON.stringify(v))), notice: (m, text) => void said.push(`${m}: ${text}`) });
  return { open, said };
}

test('the operators are told once when the store passes 80%, across restarts, and again only after it fell well below', () => {
  const { open, said } = alerts();
  open().note('biscuit', packs({}, 4 * GB));
  assert.deepEqual(said, [], 'at 80%');
  open().note('biscuit', packs({}, 4.01 * GB));
  assert.equal(said.length, 1);
  assert.match(said[0]!, /^biscuit: The archives .* take 4\.0 GB of 5\.0 GB \(80%\) in \/f\/closed-temp.*Nothing was deleted/);
  for (const n of [4.5, 3.9, 4.2]) open().note('biscuit', packs({}, n * GB));
  open().note('biscuit', undefined);
  open().note('biscuit', { ...packs(), store: { path: 'x', limitBytes: 5 * GB } });
  assert.equal(said.length, 1);
  open().note('m5', packs({}, 5 * GB));
  assert.equal(said.length, 2, 'each computer has its own');
  open().note('biscuit', packs({}, 1 * GB));
  open().note('biscuit', packs({}, 4.5 * GB));
  assert.equal(said.length, 3);
});

test('they are told once when never-archivable folders pass 5 GB; a first pass that saw only some of them does not reset it', () => {
  const { open, said } = alerts();
  open().note('biscuit', packs(never(NEVER_NOTICE_BYTES)));
  assert.deepEqual(said, []);
  open().note('biscuit', packs(never(11.6 * GB)));
  assert.match(said.join(), /1 closed workers' temp folder\(s\) can never be archived and take 11\.6 GB: \/f\/tmp\/ffa-272e2472 \(over the 1\.0 GB/);
  open().note('biscuit', packs({ unjudged: 4 }));
  open().note('biscuit', packs(never(11.6 * GB)));
  assert.equal(said.length, 1);
  open().note('biscuit', packs());
  open().note('biscuit', packs(never(6 * GB)));
  assert.equal(said.length, 2);
});
