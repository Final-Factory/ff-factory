/** w11687: the folder list agrees with the daemon's pass on unsaved files, and what a removed worker or a wrong path left is archived. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RemovedWorkers } from '../machine/removedWorkers.ts';
import { PACK_IDLE_LOW_MS, PACK_IDLE_MS, packClosedTemp, packStore, type PackDeps } from '../machine/closedTempPack.ts';
import { Borrowers } from './borrowers.ts';
import { norm } from './cleanup.ts';
import { judgeWithGit, planFolders, type CleanupFacts } from './cleanupFolders.ts';
import { PACK_MARK } from './renameAway.ts';
import { A, B, C, MIN, age, commit, peer, place, removal, repo, there, type P } from './test/closedTemp.fixtures.ts';

// ---- the folder list

const factsOf = (p: P): CleanupFacts => {
  const at = new Date(Date.now() + 1000).toISOString();
  return { at, connected: true, root: path.dirname(p.temp), tempRoot: p.temp, sandboxes: [], live: [], resumable: [], known: [A, B], owners: {}, ownersAt: at, open: [], closed: [], contextAt: at } as unknown as CleanupFacts;
};
/** What the list says of the folder, and whether the daemon's own plan takes anything of it. */
const both = async (p: P, dir: string) => {
  const row = (await planFolders(factsOf(p), { sizes: 'none' })).find((r) => norm(r.path) === norm(dir))!;
  const plan = await p.plan();
  return { row, daemon: plan.items.length ? 'delete' : 'keep' };
};

for (const [what, make, why] of [
  ['loose file beside a clean clone', (_w: string, dir: string) => fs.writeFileSync(path.join(dir, 'notes.md'), 'x'), /notes\.md/],
  ['file git ignores', (w: string) => { fs.mkdirSync(path.join(w, 'secret')); fs.writeFileSync(path.join(w, 'secret', 'r.csv'), 'x'); }, /secret/],
] as const) {
  test(`a ${what} keeps a closed worker's folder in the list too, and the clone asked about alone`, async (t) => {
    const p = place(t); const dir = p.folder(A); const w = repo(p, dir);
    age(dir); p.pass(60);
    const clean = await both(p, dir);
    assert.deepEqual([clean.row.verdict, clean.daemon], ['delete', 'delete'], clean.row.why);
    assert.equal((await judgeWithGit(w, factsOf(p), Date.now())).verdict, 'delete');
    make(w, dir); age(dir);
    const now = await both(p, dir);
    assert.deepEqual([now.row.verdict, now.daemon], ['keep', 'keep']);
    assert.match(now.row.why, why);
    assert.match(now.row.why, /The ledger alone said: no open/);
    const alone = await judgeWithGit(w, factsOf(p), Date.now());
    assert.equal(alone.verdict, 'keep');
    assert.match(alone.why, why);
  });
}

test('a folder whose files could not be looked at is never listed as DELETE', async (t) => {
  const p = place(t); const dir = p.folder(A);
  assert.equal((await judgeWithGit(dir, factsOf(p), Date.now())).verdict, 'delete');
  const r = await judgeWithGit(dir, factsOf(p), Date.now(), undefined, { unsaved: async () => ({ unread: 'part of it could not be read' }) });
  assert.equal(r.verdict, 'keep');
  assert.match(r.why, /could not be read/);
});

// ---- the record

test('the record of removed workers outlives a restart, keeps the first time, and drops who has nothing here', async (t) => {
  const p = place(t);
  const file = path.join(path.dirname(p.temp), 'r.json');
  const said: string[] = [];
  const open = () => new RemovedWorkers(file, (l) => said.push(l));
  const change = (f: (r: RemovedWorkers) => void) => { const r = open(); f(r); return r.saved(); };
  await change((r) => { r.add([A.toUpperCase()], 5); r.add([B], 5); });
  await change((r) => r.add([A], 9));
  assert.deepEqual([open().when(A), open().when(B), open().when(C)], [5, 5, undefined]);
  await change((r) => r.prune(new Set([A])));
  assert.deepEqual([open().when(A), open().when(B)], [5, undefined]);
  await change((r) => r.forget([A]));
  assert.equal(open().when(A), undefined);
  assert.deepEqual(said, []);
  fs.writeFileSync(file, '{');
  assert.equal(open().when(A), undefined);
  assert.match(said.join(), /could not be read/);
});

// ---- the daemon's pack

type Pack = { packClosedTemp(low: boolean, dry?: boolean): Promise<{ path: string }[]>; removedRecord?: RemovedWorkers; packSeen: Map<string, unknown>; cfg: { fence?: unknown } };
const inner = (p: P) => p.i as unknown as Pack;
const archives = (p: P) => { const s = packStore(path.dirname(p.temp)); return there(s) ? fs.readdirSync(s) : []; };
/** The pack as of `later` from now: a file's change time cannot be set back, so the clock goes on instead. */
const pack = async (t: TestContext, p: P, later = 2 * PACK_IDLE_MS, low = false) => {
  inner(p).packSeen.clear();
  const { now } = Date;
  const clock = t.mock.method(Date, 'now', () => now() + later);
  try { return await inner(p).packClosedTemp(low); } finally { clock.mock.restore(); }
};
/** As the portal's `remove` leaves it: gone from what the portal knows at the next welcome, and on the record since `ago`. */
const removed = (p: P, id: string, ago = 60 * MIN) => {
  p.i.portalSessions.delete(id);
  fs.writeFileSync(path.join(path.dirname(p.temp), 'daemon', 'removed-workers.json'), JSON.stringify({ removed: { [id]: Date.now() - ago } }));
  inner(p).removedRecord = undefined; // read again, as after a restart
};

test("a removed worker's folder kept for a loose file is archived whole 48 h after its last write, 24 h on a low disk", async (t) => {
  for (const [low, idle] of [[false, PACK_IDLE_MS], [true, PACK_IDLE_LOW_MS]] as const) {
    const p = place(t); const dir = p.folder(A);
    fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
    removed(p, A);
    assert.deepEqual(await pack(t, p, idle - 10 * MIN, low), []);
    assert.ok(there(dir));
    assert.deepEqual((await pack(t, p, idle + 10 * MIN, low)).map((x) => x.path), [dir]);
    assert.ok(!there(dir));
    assert.equal(archives(p).length, 1);
    await pack(t, p, idle + 10 * MIN, low);
    assert.equal(inner(p).removedRecord!.when(A), undefined, 'nothing of it is here any more');
    await inner(p).removedRecord!.saved();
  }
});

test('the portal\'s own remove puts the worker on the record, and its next start takes it off', async (t) => {
  const p = place(t); const dir = p.folder(A);
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
  removal(p).removalUserMs = 1;
  p.i.onMessage({ type: 'remove', sessionId: A });
  p.i.onMessage({ type: 'remove', sessionId: C });
  const file = path.join(path.dirname(p.temp), 'daemon', 'removed-workers.json');
  const on = () => Object.keys((JSON.parse(fs.readFileSync(file, 'utf8')) as { removed: object }).removed);
  await inner(p).removedRecord!.saved();
  assert.deepEqual(on(), [A], 'one this portal does not know is not');
  p.i.onMessage({ type: 'send', sessionId: A, text: 'x', from: 'test', info: { id: A }, spec: { cwd: dir, env: {} }, attachments: [{ id: 'att_zzzzzzzzzzzz', name: 'a', size: 1, sha256: '0'.repeat(64) }] });
  await inner(p).removedRecord!.saved();
  assert.deepEqual(on(), []);
  assert.ok(there(path.join(dir, 'notes.md')));
});

test("an unknown worker's folder that no removal is on record for stays (w11545)", async (t) => {
  const p = place(t); const dir = p.folder(C);
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
  assert.deepEqual(await pack(t, p), []);
  assert.ok(there(dir));
});

for (const [why, held] of [
  ['another portal has requests of it', (p: P) => (p.i as unknown as { partKnown: Set<string> }).partKnown.add(A)],
  ['it runs here though no portal lists it', (p: P) => (p.i as unknown as { strangers: Set<string> }).strangers.add(A)],
  ['the portal is not connected', (p: P) => { p.i.welcomed = false; }],
  ['a request names it', (p: P) => { p.i.owners = { [A]: { requests: [] } }; }],
  ['its removal is at work on the folder', (p: P) => (p.i as unknown as { removing: Set<string> }).removing.add(A)],
  ['the other daemon on this root runs it', (p: P) => peer(p).write({ live: [A] })],
  ['it was removed a moment ago', (p: P) => { removed(p, B); fs.rmSync(path.join(path.dirname(p.temp), 'daemon', 'removed-workers.json')); removed(p, A, -2 * PACK_IDLE_MS); }],
] as const) {
  test(`a removed worker's folder is not archived while ${why}`, async (t) => {
    const p = place(t); const dir = p.folder(A);
    fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
    removed(p, A);
    held(p);
    assert.deepEqual(await pack(t, p), []);
    assert.deepEqual([there(path.join(dir, 'notes.md')), archives(p)], [true, []]);
  });
}

test("a cut-off delete of a removed worker's folder is put back under its name, then archived whole", async (t) => {
  const p = place(t); const dir = p.folder(A); const w = repo(p, dir); commit(w);
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x'); fs.writeFileSync(path.join(dir, PACK_MARK), '');
  fs.renameSync(dir, `${dir}.ffclean-1700000000000`);
  removed(p, A);
  await pack(t, p);
  assert.deepEqual([fs.readdirSync(p.temp), archives(p).length], [[], 1]);
});

// ---- the limits, and Git Bash's spelling (Windows only in the daemon; the rule itself runs on every OS)

const stray = (t: TestContext) => {
  const p = place(t);
  const root = path.dirname(p.temp);
  const base = fs.mkdtempSync(`${root}-v-`);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const top = path.join(base, 'v');
  const at = path.join(top, 'ffw', 'tmp');
  const dir = path.join(at, `ffa-${A}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x'.repeat(5000));
  const log: string[] = [];
  const run = (over: Partial<PackDeps> = {}) => packClosedTemp({ root, tempRoots: [p.temp], closed: [], strays: { dirs: [dir], root: at, top }, low: false, still: () => true, user: async () => undefined, guard: () => undefined, borrowers: new Borrowers({ roots: () => [root] }), log: (l) => log.push(l), act: true, now: () => Date.now() + PACK_IDLE_MS + MIN, free: async () => 1e12, ...over });
  return { p, base, top, at, dir, log, run };
};

test("a stray folder outside the install root is archived in the root's store", async (t) => {
  const s = stray(t);
  assert.deepEqual((await s.run()).map((x) => x.dir), [s.dir], s.log.join('\n'));
  assert.deepEqual([there(s.dir), archives(s.p).length], [false, 1]);
});

test('a stray folder over the limit, one still in use, or one behind a link stays, with no archive', async (t) => {
  const s = stray(t);
  const stays = async (over: Partial<PackDeps>, why?: RegExp) => {
    s.log.length = 0;
    assert.deepEqual(await s.run(over), []);
    assert.deepEqual([there(path.join(s.dir, 'notes.md')), archives(s.p)], [true, []]);
    if (why) assert.match(s.log.join('\n'), why);
  };
  await stays({ max: { bytes: 1000, entries: 100 } }, /what is left in it is over/);
  await stays({ storeMax: 1000 }, /reached their limit/);
  await stays({ now: () => Date.now() }, /48 hours ago/);
  await stays({ user: async () => 'pid 7' }, /a running process names it/);
  await stays({ still: () => false });
  const link = path.join(s.base, 'w');
  fs.symlinkSync(s.top, link, 'junction');
  await stays({ strays: { dirs: [path.join(link, 'ffw', 'tmp', path.basename(s.dir))], root: path.join(link, 'ffw', 'tmp'), top: link } });
});
