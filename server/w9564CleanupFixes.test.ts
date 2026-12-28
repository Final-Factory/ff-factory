import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FailedLeftoverCache, JUDGED_BY, RepoVerdictCache, planCleanup, repoStamp } from './cleanup.ts';
import { cleanupPass } from './staleOutput.ts';
import { execFileOffThread, useSpawnThread } from './spawnThread.ts';
import { takeSweep } from '../machine/ffuSlotTakeSweep.ts';

function tmpDir(prefix: string, t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('w9564: execFileOffThread forwards stdin input on both main thread and spawn thread', async (t) => {
  const run = (input: string) =>
    new Promise<string>((resolve, reject) =>
      execFileOffThread(
        process.execPath,
        ['-e', "let s=''; process.stdin.on('data', d => s += d); process.stdin.on('end', () => process.stdout.write(s.toUpperCase()));"],
        { timeout: 15_000, windowsHide: true, input },
        (e, out) => (e ? reject(e) : resolve(out)),
      ),
    );
  t.after(() => useSpawnThread(false));
  useSpawnThread(false);
  assert.equal(await run('hello main\n'), 'HELLO MAIN\n');
  useSpawnThread(true);
  assert.equal(await run('hello thread\n'), 'HELLO THREAD\n');
});

test('w10985: an update that changes the rules judges a kept repository again, and the same rules do not', async (t) => {
  const dir = tmpDir('ffw-repocache-rules-', t);
  const repo = path.join(dir, 'clone');
  fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), 'a'.repeat(40) + '\n');
  const file = path.join(dir, 'repo-verdict-cache.json');
  const now = 1_700_000_000_000;
  const ask = async (judgedBy: string | undefined, says: string | undefined) => {
    let judged = false;
    const cache = new RepoVerdictCache(file, undefined, judgedBy);
    const why = await cache.check('unpushed', repo, async () => ((judged = true), says), now);
    await cache.save(now);
    return { judged, why };
  };

  assert.deepEqual(await ask('old', '1 commit on no remote'), { judged: true, why: '1 commit on no remote' });
  assert.deepEqual(await ask('old', undefined), { judged: false, why: '1 commit on no remote' }, 'the same rules: remembered over a restart');
  assert.deepEqual(await ask('new', undefined), { judged: true, why: undefined }, 'new rules: judged by them, not answered by the old');

  assert.match(JUDGED_BY, /^[0-9a-f]{12}$/, 'the daemon names its rules by the text of the file that holds them');
  await ask('v2', '1 commit on no remote'); // what a daemon of before this wrote
  assert.deepEqual(await ask(undefined, undefined), { judged: true, why: undefined });
});

test('w9564: RepoVerdictCache remembers kept verdicts across passes while HEAD and mtime are unchanged', async (t) => {
  const dir = tmpDir('ffw-repocache-', t);
  const repo = path.join(dir, 'clone');
  fs.mkdirSync(path.join(repo, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), 'a'.repeat(40) + '\n');
  const file = path.join(dir, 'repo-verdict-cache.json');

  assert.ok(await repoStamp(repo), 'repoStamp reads a git repo without spawning git');

  let calls = 0;
  const now = 1_700_000_000_000;
  const cache1 = new RepoVerdictCache(file, 6 * 3_600_000);
  const v1 = await cache1.check('local', repo, async () => {
    calls++;
    return '2 commits on no remote';
  }, now);
  assert.equal(v1, '2 commits on no remote');
  assert.equal(calls, 1);
  await cache1.save(now);

  // Reload from disk (simulating a daemon restart): unchanged HEAD + mtime hits cache with 0 calls.
  const cache2 = new RepoVerdictCache(file, 6 * 3_600_000);
  const v2 = await cache2.check('local', repo, async () => {
    calls++;
    return 'should not run';
  }, now + 60_000);
  assert.equal(v2, '2 commits on no remote');
  assert.equal(calls, 1);

  // TTL expiry triggers a re-check.
  const v3 = await cache2.check('local', repo, async () => {
    calls++;
    return '2 commits on no remote';
  }, now + 7 * 3_600_000);
  assert.equal(v3, '2 commits on no remote');
  assert.equal(calls, 2);

  // Changing HEAD ref invalidates immediately.
  fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), 'b'.repeat(40) + '\n');
  const v4 = await cache2.check('local', repo, async () => {
    calls++;
    return undefined; // clean now: never cached
  }, now + 7 * 3_600_000 + 1000);
  assert.equal(v4, undefined);
  assert.equal(calls, 3);

  // Clean verdict is never cached.
  const v5 = await cache2.check('local', repo, async () => {
    calls++;
    return undefined;
  }, now + 7 * 3_600_000 + 2000);
  assert.equal(v5, undefined);
  assert.equal(calls, 4);
});

test('w9564: FailedLeftoverCache skips ENOTEMPTY .ffclean-* folders while unchanged and retries after change or TTL', async (t) => {
  const dir = tmpDir('ffw-leftovercache-', t);
  const tmp = path.join(dir, 'tmp');
  const stuck = path.join(tmp, 'ffa-abc.ffclean-1700000000000');
  fs.mkdirSync(stuck, { recursive: true });
  const file = path.join(dir, 'failed-leftovers.json');
  const now = 1_700_000_000_000;

  const cache1 = new FailedLeftoverCache(file, 24 * 3_600_000);
  await cache1.noteFailure(stuck, 'EBUSY', now);
  assert.equal(await cache1.shouldSkip(stuck, now + 1000), false, 'non-ENOTEMPTY is not skipped');

  for (const code of ['EPERM', 'EACCES']) {
    const c = new FailedLeftoverCache();
    await c.noteFailure(stuck, code, now);
    assert.equal(await c.shouldSkip(stuck, now + 1000), true, `w11194: ${code}, a folder it may not delete in`);
    assert.equal(await c.shouldSkip(stuck, now + 1000, true), false, 'tried again while the disk is short');
  }

  await cache1.noteFailure(stuck, 'ENOTEMPTY', now);
  await cache1.save(now);

  // Reload from disk: planCleanup skips it while unchanged and within TTL.
  const cache2 = new FailedLeftoverCache(file, 24 * 3_600_000);
  const rule = { id: 'temp-old', dir: tmp, olderThanHours: 1, what: 'temp' };
  const guard = { keep: [], inUse: [], home: path.join(dir, 'nobody') };
  const planned1 = await planCleanup({ rules: [rule], guard, now: now + 3_600_000, failedLeftovers: cache2 });
  assert.equal(planned1.length, 0, 'ENOTEMPTY leftover skipped within 24h while unchanged');

  // w11194: the log says that it stays, once; other code (an update, which may be the fix) tries it again at once.
  const said: string[] = [];
  for (let i = 0; i < 2; i++) await planCleanup({ rules: [rule], guard, now: now + 3_600_000, failedLeftovers: cache2, log: (l) => said.push(l) });
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0]!, /the half removed folder .*ffa-abc.* stays for now/);
  const updated = new FailedLeftoverCache(file, 24 * 3_600_000, 'other rules');
  assert.equal(await updated.shouldSkip(stuck, now + 3_600_000), false);

  // After TTL expires, planCleanup picks it up again.
  const planned2 = await planCleanup({ rules: [rule], guard, now: now + 25 * 3_600_000, failedLeftovers: cache2 });
  assert.equal(planned2.length, 1);
  assert.equal(planned2[0]!.path, stuck);

  // Re-record and bump mtime: mtime change invalidates skip immediately.
  await cache2.noteFailure(stuck, 'ENOTEMPTY', now + 25 * 3_600_000);
  const tNew = new Date(now + 26 * 3_600_000);
  fs.utimesSync(stuck, tNew, tNew);
  assert.equal(await cache2.shouldSkip(stuck, now + 26 * 3_600_000), false);
});

test('w9564: cleanupPass runs ownRemove and deadSlotCaches before regular and stale', async (t) => {
  const root = tmpDir('ffw-order-', t);
  const steps: string[] = [];
  let ownRemovedBeforeRegular = false;
  let deadPrunedBeforeRegular = false;
  let ownRan = false;
  let deadRan = false;

  await cleanupPass({
    opts: { stale: true, dryRun: false, step: (n) => void steps.push(n) },
    guard: { keep: [], inUse: [], home: path.join(root, 'nobody') },
    mode: 'on',
    own: {
      plan: async () => ({ items: [{ path: path.join(root, 'players', 'slot2-0'), rule: 'player-slot', why: 'idle' }], listed: [] }),
      run: async () => {
        ownRan = true;
        return { removed: [{ path: path.join(root, 'players', 'slot2-0'), bytes: 1000, rule: 'player-slot', why: 'idle' }], failed: [], bytes: 1000 };
      },
    },
    deadSlotCaches: async () => {
      deadRan = true;
      return 'pruned 1 dead cache';
    },
    regular: async () => {
      ownRemovedBeforeRegular = ownRan;
      deadPrunedBeforeRegular = deadRan;
      return [];
    },
    stale: async () => ({ items: [], listed: [] }),
    root,
  });

  assert.equal(ownRemovedBeforeRegular, true, 'ownRemove ran before regular');
  assert.equal(deadPrunedBeforeRegular, true, 'deadSlotCaches ran before regular');
  assert.ok(steps.indexOf('ownRemove') < steps.indexOf('regular'), `expected ownRemove before regular: ${steps.join(',')}`);
  assert.ok(steps.indexOf('deadSlotCaches') < steps.indexOf('regular'), `expected deadSlotCaches before regular: ${steps.join(',')}`);
});

test('w9564: takeSweep narrows window to 15 min when remaining target exceeds capGB', async (t) => {
  const root = tmpDir('ffw-takesweep-cap-', t);
  const target = path.join(root, 'ffu-sandboxes', 'slot1', 'target');
  const debug = path.join(target, 'debug');
  const fp = path.join(debug, '.fingerprint');
  const deps = path.join(debug, 'deps');
  fs.mkdirSync(fp, { recursive: true });
  fs.mkdirSync(deps, { recursive: true });

  const now = Date.now();
  const makeUnit = (name: string, hash: string, ageMin: number, sizeBytes: number) => {
    const udir = path.join(fp, `${name}-${hash}`);
    fs.mkdirSync(udir, { recursive: true });
    const fpHex = hash.slice(0, 16);
    fs.writeFileSync(path.join(udir, 'lib'), Buffer.from(fpHex, 'hex'));
    fs.writeFileSync(path.join(udir, 'lib.json'), JSON.stringify({ local: [{ CheckDepInfo: { dep_info: `deps/${name}-${hash}.d` } }], deps: [] }));
    const rlib = path.join(deps, `lib${name}-${hash}.rlib`);
    fs.writeFileSync(rlib, Buffer.alloc(sizeBytes));
    const ts = new Date(now - ageMin * 60_000);
    for (const p of [path.join(udir, 'lib'), path.join(udir, 'lib.json'), udir, rlib]) fs.utimesSync(p, ts, ts);
    return rlib;
  };

  // One unit built 20 min ago (kept by 1 h window, stale under 15 min window), one built 2 min ago (live).
  const oldUnit = makeUnit('ffu_sim', '1111111111111111', 20, 4096);
  const freshUnit = makeUnit('ffu_sim', '2222222222222222', 2, 4096);

  // Without narrowing (capGB: 0), 20 min old unit is kept by the 1 h window.
  const noCap = await takeSweep({
    root,
    slot: 'slot1',
    mode: 'warn',
    now,
    capGB: 0,
    procs: async () => [{ pid: process.pid, ppid: 0, cmd: 'node' }],
    places: async () => [],
  });
  assert.equal(noCap.entries, 0, `expected 0 stale entries without cap narrowing: ${noCap.line}`);

  // With a tiny capGB (1 KiB), remaining target > capGB narrows to 15 min and sweeps the 20 min old unit!
  const withCap = await takeSweep({
    root,
    slot: 'slot1',
    mode: 'on',
    now,
    capGB: 1024 / 1024 ** 3,
    partialView: () => undefined,
    procs: async () => [{ pid: process.pid, ppid: 0, cmd: 'node' }],
    places: async () => [],
  });
  assert.match(withCap.line, /narrowed to 15 min over cap/);
  assert.equal(withCap.deleted, true);
  assert.equal(fs.existsSync(oldUnit), false, '20 min old unit was swept under narrowed 15 min window');
  assert.equal(fs.existsSync(freshUnit), true, '2 min old unit stayed');
});
