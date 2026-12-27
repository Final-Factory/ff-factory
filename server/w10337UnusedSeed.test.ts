/** w10337: `<root>/seed/Library` goes when the pool names no seed there (m3 kept 14.0 GB for nobody while FFU builds waited for disk). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasLibrary, librarySource } from '../machine/sandboxes.ts';
import { removeTree } from '../server/renameAway.ts';
import { UNUSED_SEED_FILE, UNUSED_SEED_LOW_MS, UNUSED_SEED_MS, judgeUnusedSeed, seedIdentity, setAsideUnusedSeed, unusedSeedMode, unusedSeedRests, type UnusedSeedDeps } from '../machine/unusedSeed.ts';

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, 'seed', 'Library');
  const put = (p: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, 'x'));
  put(path.join(seed, 'ArtifactDB'));
  put(path.join(seed, 'BuildCache', 'aa', 'x.info'));
  const repo = path.join(root, 'repo');
  put(path.join(repo, 'Library', 'ArtifactDB'));
  put(path.join(repo, 'Library', 'SourceAssetDB'));
  const appDir = path.join(root, 'daemon');
  fs.mkdirSync(appDir);
  const old = (Date.now() - 10 * UNUSED_SEED_MS) / 1000;
  fs.utimesSync(path.join(seed, 'ArtifactDB'), old, old);
  const mark = path.join(appDir, UNUSED_SEED_FILE);
  const unusedFor = (ms: number) => fs.writeFileSync(mark, JSON.stringify({ seed, id: seedIdentity(seed), since: Date.now() - ms }));
  const s = { pool: {} as ReturnType<UnusedSeedDeps['pool']>, procs: undefined as string | undefined, busy: false, claimed: 0, ended: 0, wrote: [] as string[] };
  const d: UnusedSeedDeps = {
    root,
    appDir,
    pool: () => s.pool,
    source: () => librarySource(repo, [], hasLibrary, s.pool?.librarySeed),
    user: async () => s.procs,
    begin: () => (s.busy ? false : (s.claimed++, true)),
    end: () => void s.ended++,
    write: (paths, f) => (s.wrote.push(...paths), f()),
  };
  return { root, seed, repo, mark, unusedFor, s, d, put };
}
/** The rule's two steps as the daemon takes them: why it stayed, or undefined once it is gone. */
const removeUnusedSeed = async (d: UnusedSeedDeps) => {
  const r = await setAsideUnusedSeed(d);
  return 'keep' in r ? r.keep : void (await removeTree(r.doomed));
};
const kept = async (d: UnusedSeedDeps) => {
  const v = await judgeUnusedSeed(d);
  return 'keep' in v ? v.keep : undefined;
};

test('w10337: a seed the pool does not name goes after a day unused, and only then', async (t) => {
  const w = world(t);
  assert.match((await kept(w.d))!, /unused only since/);
  const since = fs.readFileSync(w.mark, 'utf8');
  await kept(w.d);
  assert.equal(fs.readFileSync(w.mark, 'utf8'), since, 'the mark keeps its first time');
  w.unusedFor(UNUSED_SEED_LOW_MS - 60_000);
  assert.match((await kept({ ...w.d, low: true }))!, /after 1 h/);
  w.unusedFor(UNUSED_SEED_LOW_MS + 60_000);
  assert.match((await kept(w.d))!, /after 24 h/);
  assert.equal(await kept({ ...w.d, low: true }), undefined, 'an hour is enough while the disk is low');
  w.unusedFor(UNUSED_SEED_MS + 1000);
  assert.equal(await kept(w.d), undefined);
  assert.equal(await removeUnusedSeed(w.d), undefined);
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'seed')), [], 'the seed is gone, its parent stays');
  assert.ok(fs.existsSync(path.join(w.repo, 'Library', 'ArtifactDB')));
  assert.equal(fs.existsSync(w.mark), false);
  assert.deepEqual([w.s.claimed, w.s.ended, w.s.wrote], [1, 1, [path.dirname(w.seed)]]);
});

test('w10337: a seed with a use stays, and its day starts over', async (t) => {
  const uses: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['the pool names it', (w) => (w.s.pool = { librarySeed: w.seed }), /pool seeds/],
    ['the pool names it with a trailing slash', (w) => (w.s.pool = { librarySeed: w.seed + path.sep }), /pool seeds/],
    ['the pool names its folder', (w) => (w.s.pool = { librarySeed: path.dirname(w.seed) }), /pool seeds/],
    ['it is protected', (w) => (w.s.pool = { protectedPaths: [path.dirname(w.seed)] }), /protected/],
    ['no other warm Library', (w) => fs.rmSync(path.join(w.repo, 'Library'), { recursive: true }), /no other warm Library/],
  ];
  for (const [name, use, why] of uses)
    await t.test(name, async (t2) => {
      const w = world(t2);
      w.unusedFor(5 * UNUSED_SEED_MS);
      use(w);
      assert.match((await kept(w.d))!, why);
      assert.equal(fs.existsSync(w.mark), false);
      assert.match((await removeUnusedSeed(w.d))!, why);
      assert.ok(fs.existsSync(path.join(w.seed, 'ArtifactDB')));
    });
});

test('w10337: a seed put there anew starts its own day, even with old times', async (t) => {
  const w = world(t);
  w.unusedFor(5 * UNUSED_SEED_MS);
  assert.equal(await kept(w.d), undefined);
  const copy = path.join(w.root, 'copy');
  fs.cpSync(w.seed, copy, { recursive: true, preserveTimestamps: true });
  fs.renameSync(w.seed, path.join(w.root, 'old'));
  fs.renameSync(copy, w.seed);
  assert.match((await kept(w.d))!, /unused only since/);
});

test('w10337: a named seed that is not there, and a source never imported, keep it', async (t) => {
  const w = world(t);
  w.unusedFor(5 * UNUSED_SEED_MS);
  w.s.pool = { librarySeed: path.join(w.root, 'old-root', 'Library') };
  assert.match((await kept(w.d))!, /not there/);
  assert.equal(fs.existsSync(w.mark), false);
  w.s.pool = {};
  w.unusedFor(5 * UNUSED_SEED_MS);
  assert.equal(await kept(w.d), undefined);
  fs.rmSync(path.join(w.repo, 'Library', 'SourceAssetDB'));
  assert.match((await kept(w.d))!, /never imported/);
});

test('w10337: the setting that comes during the last look at the processes keeps it', async (t) => {
  const w = world(t);
  w.unusedFor(5 * UNUSED_SEED_MS);
  const asked: string[] = [];
  const freshUser = async (dir: string) => (asked.push(dir), (w.s.pool = { librarySeed: w.seed }), undefined);
  assert.match((await removeUnusedSeed({ ...w.d, freshUser }))!, /pool seeds/);
  assert.deepEqual(asked, [path.dirname(w.seed)], 'and a copy into its parent is seen');
  assert.ok(fs.existsSync(w.seed));
  assert.equal(w.s.ended, 1);
});

test('w10337: a pool naming another seed that is there does not keep this one', async (t) => {
  const w = world(t);
  const other = path.join(w.root, 'elsewhere', 'Library');
  w.put(path.join(other, 'ArtifactDB'));
  w.put(path.join(other, 'SourceAssetDB'));
  w.s.pool = { librarySeed: other };
  w.unusedFor(2 * UNUSED_SEED_MS);
  assert.equal(await kept(w.d), undefined);
});

test('w10337: what is not known keeps it: no pool settings yet, a process, a fresh write, a copy under way', async (t) => {
  const w = world(t);
  w.unusedFor(2 * UNUSED_SEED_MS);
  w.s.pool = undefined;
  assert.match((await kept(w.d))!, /not sent the pool settings/);
  assert.ok(fs.existsSync(w.mark), 'a daemon just started keeps the mark');
  w.s.pool = {};
  w.s.procs = 'Unity -projectPath x';
  assert.match((await kept(w.d))!, /running process/);
  w.s.procs = undefined;
  assert.match((await kept({ ...w.d, user: async () => Promise.reject(new Error('ps')) }))!, /could not be read/);
  w.s.busy = true;
  assert.match((await removeUnusedSeed(w.d))!, /being copied/);
  assert.equal(w.s.ended, 0, "another's claim is not ended");
  w.s.busy = false;
  w.put(path.join(w.seed, 'BuildCache', 'bb', 'y'));
  assert.equal(await kept(w.d), undefined, "the daemon's own trim is no use of it");
  w.put(path.join(w.seed, 'SourceAssetDB'));
  assert.match((await kept(w.d))!, /unused only since/);
});

test('w10337: the setting that comes while the pass measured is seen under the claim', async (t) => {
  const w = world(t);
  w.unusedFor(2 * UNUSED_SEED_MS);
  assert.equal(await kept(w.d), undefined);
  w.s.pool = { librarySeed: w.seed };
  assert.match((await removeUnusedSeed(w.d))!, /pool seeds/);
  assert.equal(w.s.ended, 1);
  assert.ok(fs.existsSync(w.seed));
});

test('w10337: a seed reached through a link is never removed', async (t) => {
  const w = world(t);
  const away = path.join(w.root, 'away');
  fs.renameSync(path.join(w.root, 'seed'), away);
  fs.symlinkSync(away, path.join(w.root, 'seed'), 'junction');
  w.unusedFor(2 * UNUSED_SEED_MS);
  assert.match((await kept(w.d))!, /through a link/);
  fs.mkdirSync(path.join(away, 'Library.ffclean-5'));
  assert.deepEqual(unusedSeedRests(w.root), []);
});

test('w10337: a removal cut short is finished, and nothing else in seed is taken', (t) => {
  const w = world(t);
  for (const n of ['Library.ffclean-5', 'Library.bak', 'other.ffclean-5']) fs.mkdirSync(path.join(w.root, 'seed', n));
  assert.deepEqual(unusedSeedRests(w.root), [path.join(w.root, 'seed', 'Library.ffclean-5')]);
  assert.deepEqual(unusedSeedRests(path.join(w.root, 'none')), []);
});

test('w10337: the mode: on by default, warn for a value it does not know', () => {
  assert.deepEqual([undefined, 'on', ' OFF ', 'warn', 'yes', true].map(unusedSeedMode), ['on', 'on', 'off', 'warn', 'warn', 'warn']);
});
