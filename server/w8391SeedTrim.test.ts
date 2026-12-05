/**
 * w8391: on m3 (2026-12-05) `ff-leftovers remove` failed with EPERM on the 422 stale seed/Library/BuildCache entries `folders`
 * listed as DELETE (8.3 GB): the shared lock (w5615) keeps `seed` read-only to fenced workers on every OS. The daemon now trims
 * them itself (machine/daemon.ts trimSeedLibrary, the released-sandbox rule of server/cacheTrim.ts), and a daemon that does
 * says so in the facts (seedTrim): ff-leftovers then lists them as one KEEP row, never as DELETE rows a worker cannot delete.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeWithGit, planFolders, SEED_TRIM_WHY, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { trimLibraryCaches } from './cacheTrim.ts';

const DAY = 86_400_000;

function seedWorld(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w8391-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, 'seed', 'Library');
  const put = (p: string, daysAgo: number, bytes?: number) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fd = fs.openSync(p, 'w');
    fs.ftruncateSync(fd, bytes ?? 64);
    fs.closeSync(fd);
    const s = (Date.now() - daysAgo * DAY) / 1000;
    fs.utimesSync(p, s, s);
  };
  const newest = path.join(seed, 'BuildCache', 'aa', 'h1', 'v1');
  put(path.join(newest, 'x.info'), 1);
  // Past the 2 GB cap (a sparse file) and older than the newest build: stale.
  const old = path.join(seed, 'BuildCache', 'bb', 'h2', 'v1');
  put(path.join(old, 'blob'), 20, 3 * 1024 ** 3);
  const facts: CleanupFacts = {
    at: new Date(Date.now() + 1000).toISOString(),
    connected: true,
    root,
    tempRoot: path.join(root, 'tmp'),
    sandboxes: [],
    live: [],
    resumable: [],
    owners: {},
    open: [],
    closed: [],
    contextAt: new Date().toISOString(),
    librarySeed: seed,
  };
  const ctx = (): SlotContext => ({ host: 'test', alive: () => false, procs: [] });
  return { root, seed, newest, old, facts, ctx };
}

test('w8391: where the daemon trims the seed, its stale entries are one KEEP row and never DELETE', async (t) => {
  const { seed, old, facts, ctx } = seedWorld(t);
  const f = { ...facts, seedTrim: true };
  const judged = await judgeWithGit(old, f, Date.now(), ctx());
  assert.equal(judged.verdict, 'keep', judged.why);
  assert.ok(judged.why.startsWith(SEED_TRIM_WHY), judged.why);
  const rows = (await planFolders(f, { slots: ctx(), sizes: 'none' })).filter((r) => r.kind === 'seed-library');
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0]!.path, seed);
  assert.equal(rows[0]!.verdict, 'keep');
  assert.match(rows[0]!.why, /^1 stale cache entries \(3072 MB\) not listed one by one: the daemon's clean-up pass trims/);
  // An older daemon (no seedTrim) keeps the w5280 rows.
  const before = (await planFolders(facts, { slots: ctx(), sizes: 'none' })).filter((r) => r.kind === 'seed-library');
  assert.deepEqual(before.map((r) => [r.path, r.verdict]), [[old, 'delete']]);
});

test('w8391: the daemon\'s trim of the seed takes the stale entry whole and keeps the newest build\'s, so the seed stays warm', async (t) => {
  const { seed, newest, old } = seedWorld(t);
  const r = await trimLibraryCaches(path.dirname(seed));
  assert.equal(r.skipped, undefined);
  assert.equal(r.stopped, undefined);
  assert.ok(!fs.existsSync(old), 'the stale entry went');
  assert.ok(fs.existsSync(path.join(newest, 'x.info')), 'the newest build\'s entry stayed');
});

test('w8391: the pool\'s seed gate lets one trim in at a time', async (t) => {
  const { repos, pool } = await import('./machineSandboxesTestKit.ts');
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  assert.equal(p.copyingFromSeed(), false);
  assert.equal(p.beginSeedTrim(), true);
  assert.equal(p.beginSeedTrim(), false, 'a second trim waits');
  p.endSeedTrim();
  assert.equal(p.beginSeedTrim(), true);
  p.endSeedTrim();
});
