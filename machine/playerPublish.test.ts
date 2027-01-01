// w11838: publish_attachment(player) avoids the 3m0s MCP client timeout via bounded waits, in-flight dedup,
// local result reuse, and portal-side checkPlayer reuse.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { cacheTarget } from './playerCache.ts';
import { PlayerPublishJobs } from './playerPublish.ts';

const SHA = '3e808a7a1c5b999657120ffdca8c2e011d68f7f1';
const here = cacheTarget()!;
const KEY = `${SHA}-${here}`;

function tmp(t: { after: (f: () => void) => void }): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w11838-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function makeEntry(root: string, sha = SHA, target = here, extra: Record<string, unknown> = {}): string {
  const e = path.join(root, `${sha}-${target}`);
  fs.mkdirSync(path.join(e, 'player'), { recursive: true });
  fs.writeFileSync(path.join(e, 'player', 'game.bin'), 'player-bytes');
  fs.writeFileSync(path.join(e, 'build-manifest.json'), JSON.stringify({ status: 'ok', sha, target, finished: '2026-12-29T08:25:00Z', ...extra }));
  return e;
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('w11838: slow pack + upload returns progress within waitMs, attaches pollers without re-packing, and returns att_ id when done', async (t) => {
  const dir = tmp(t);
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  makeEntry(cache);

  let clock = 1_000_000;
  let packCalls = 0;
  let publishCalls = 0;
  const packGate = deferred<void>();
  const uploadGate = deferred<void>();
  const uploading = deferred<void>();
  let progressCb: ((sent: number, total: number) => void) | undefined;
  let packedFile = '';
  const logs: string[] = [];

  const jobs = new PlayerPublishJobs({
    waitMs: 25,
    now: () => clock,
    log: (l) => logs.push(l),
    pack: async (_root, _commit, outDir) => {
      packCalls++;
      await packGate.promise;
      fs.mkdirSync(outDir, { recursive: true });
      packedFile = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(packedFile, 'fake-tar-gz');
      clock += 70_000;
      return { file: packedFile, key: KEY };
    },
    publish: async (_url, _tok, _cwd, _roots, _args, _plan, opts) => {
      publishCalls++;
      progressCb = opts?.onProgress;
      progressCb?.(0, 750 * 1024 * 1024);
      uploading.resolve();
      await uploadGate.promise;
      clock += 204_000;
      return 'Published as att_uydu0ps0h2hr (player-3e808a7a...-win.tar.gz, 750.0 MB).';
    },
    statSize: () => 750 * 1024 * 1024,
  });

  const req = {
    root: cache,
    commit: SHA.slice(0, 10),
    cwd: dir,
    tempDir: temp,
    roots: [dir, temp],
    portalUrl: 'http://127.0.0.1:1',
    token: 'tok',
    plan: async (a: Record<string, unknown>) => {
      if (a.checkPlayer !== undefined) return JSON.stringify({ existing: null });
      return '{}';
    },
  };

  // Call 1: still packing after waitMs -> returns progress, does not throw.
  clock += 45_000;
  const r1 = await jobs.publish(req);
  assert.match(r1, /Still packing player/);
  assert.match(r1, /Call publish_attachment again with player: "3e808a7a1c"/);
  assert.equal(packCalls, 1);

  // Finish packing and simulate partial upload progress (250 MB of 750 MB = 33%).
  packGate.resolve();
  await uploading.promise;
  progressCb?.(250 * 1024 * 1024, 750 * 1024 * 1024);

  // Call 2: attaches to the in-flight job, reports upload percentage, never re-packs.
  const r2 = await jobs.publish(req);
  assert.match(r2, /Still uploading player/);
  assert.match(r2, /33%/);
  assert.equal(packCalls, 1);
  assert.equal(publishCalls, 1);

  // Complete upload; the next calls return the attachment id and the tarball was cleaned up. A busy runner may need more than
  // one waitMs for the job's last steps, so ask again while it says so, as its caller is told to.
  uploadGate.resolve();
  let r3 = await jobs.publish(req);
  while (/^Still /.test(r3)) r3 = await jobs.publish(req);
  assert.match(r3, /att_uydu0ps0h2hr/);
  assert.match(r3, /Packed from this computer's player cache entry/);
  assert.equal(fs.existsSync(packedFile), false, 'packed tarball deleted in finally');
  assert.equal(packCalls, 1);
  assert.equal(publishCalls, 1);
  assert.ok(logs.some((l) => l.includes(`player cache: published ${KEY}`)));

  // Call 4: cached result reused immediately with zero pack/upload work.
  const r4 = await jobs.publish(req);
  assert.equal(r4, r3);
  assert.equal(packCalls, 1);
  assert.equal(publishCalls, 1);
});

test('w11838: concurrent callers share one pack+upload job and both receive the attachment id', async (t) => {
  const dir = tmp(t);
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  makeEntry(cache);

  let packCalls = 0;
  const gate = deferred<void>();
  const jobs = new PlayerPublishJobs({
    waitMs: 5_000,
    pack: async (_root, _commit, outDir) => {
      packCalls++;
      await gate.promise;
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(file, 'tar');
      return { file, key: KEY };
    },
    publish: async () => 'Published as att_concurrent12.',
  });

  const req = {
    root: cache,
    commit: SHA,
    cwd: dir,
    tempDir: temp,
    roots: [dir, temp],
    portalUrl: 'http://127.0.0.1:1',
    token: 'tok',
    plan: async (a: Record<string, unknown>) => {
      await new Promise((r) => setTimeout(r, 10));
      if (a.checkPlayer !== undefined) return JSON.stringify({ existing: null });
      return '{}';
    },
  };

  const p1 = jobs.publish(req);
  const p2 = jobs.publish(req);
  setTimeout(() => gate.resolve(), 25);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.match(r1, /att_concurrent12/);
  assert.equal(r2, r1);
  assert.equal(packCalls, 1, 'concurrent callers must not pack twice');
});

test('w11838: failed pack/upload rejects, cleans up tarball, and allows a clean retry', async (t) => {
  const dir = tmp(t);
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  makeEntry(cache);

  let attempt = 0;
  let lastFile = '';
  const jobs = new PlayerPublishJobs({
    waitMs: 5_000,
    pack: async (_root, _commit, outDir) => {
      attempt++;
      fs.mkdirSync(outDir, { recursive: true });
      lastFile = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(lastFile, 'tar');
      return { file: lastFile, key: KEY };
    },
    publish: async () => {
      if (attempt === 1) throw new Error('network dropped');
      return 'Published as att_retry1234567.';
    },
  });

  const req = {
    root: cache,
    commit: SHA,
    cwd: dir,
    tempDir: temp,
    roots: [dir, temp],
    portalUrl: 'http://127.0.0.1:1',
    token: 'tok',
    plan: async (a: Record<string, unknown>) => (a.checkPlayer !== undefined ? JSON.stringify({ existing: null }) : '{}'),
  };

  await assert.rejects(jobs.publish(req), /network dropped/);
  assert.equal(fs.existsSync(lastFile), false, 'tarball cleaned up on failure');
  const ok = await jobs.publish(req);
  assert.match(ok, /att_retry1234567/);
  assert.equal(attempt, 2);
});

test('w11838: reuses an already-published player from the portal via checkPlayer, and falls back on older portals', async (t) => {
  const dir = tmp(t);
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  makeEntry(cache);

  let packCalls = 0;
  const jobs = new PlayerPublishJobs({
    waitMs: 5_000,
    pack: async (_root, _commit, outDir) => {
      packCalls++;
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(file, 'tar');
      return { file, key: KEY };
    },
    publish: async () => 'Published as att_oldportal123.',
  });

  const baseReq = {
    root: cache,
    commit: SHA,
    cwd: dir,
    tempDir: temp,
    roots: [dir, temp],
    portalUrl: 'http://127.0.0.1:1',
    token: 'tok',
  };

  // New portal already holds the player -> reused immediately, zero pack calls.
  const reused = await jobs.publish({
    ...baseReq,
    plan: async (a) => {
      assert.equal(a.checkPlayer, KEY);
      return JSON.stringify({
        existing: {
          id: 'att_existing1234',
          name: `player-${KEY}.tar.gz`,
          size: 750_000_000,
          sha256: 'a'.repeat(64),
          kind: 'Final Factory game player',
          mediaType: 'application/gzip',
          publishedPlayer: true,
        },
      });
    },
  });
  assert.match(reused, /att_existing1234/);
  assert.match(reused, /Already on the portal/);
  assert.equal(packCalls, 0);

  // Older portal rejects checkPlayer with 400 -> fresh manager falls through to pack+upload.
  const jobs2 = new PlayerPublishJobs({
    waitMs: 5_000,
    pack: async (_root, _commit, outDir) => {
      packCalls++;
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(file, 'tar');
      return { file, key: KEY };
    },
    publish: async () => 'Published as att_oldportal123.',
  });
  const fallback = await jobs2.publish({
    ...baseReq,
    plan: async (a) => {
      if (a.checkPlayer !== undefined) throw new Error("sha256: the daemon sends the file's SHA-256");
      return '{}';
    },
  });
  assert.match(fallback, /att_oldportal123/);
  assert.equal(packCalls, 1);
});

test('w11838: rebuilt cache entry (changed manifest) invalidates cached result', async (t) => {
  const dir = tmp(t);
  const cache = path.join(dir, 'cache');
  const temp = path.join(dir, 'temp');
  const e = makeEntry(cache);

  let n = 0;
  const jobs = new PlayerPublishJobs({
    waitMs: 5_000,
    pack: async (_root, _commit, outDir) => {
      n++;
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `player-${KEY}.tar.gz`);
      fs.writeFileSync(file, 'tar');
      return { file, key: KEY };
    },
    publish: async () => `Published as att_rebuild0000${n}.`,
  });

  const req = {
    root: cache,
    commit: SHA,
    cwd: dir,
    tempDir: temp,
    roots: [dir, temp],
    portalUrl: 'http://127.0.0.1:1',
    token: 'tok',
    plan: async (a: Record<string, unknown>) => (a.checkPlayer !== undefined ? JSON.stringify({ existing: null }) : '{}'),
  };

  const first = await jobs.publish(req);
  assert.match(first, /att_rebuild00001/);
  // Rewrite build-manifest.json with a different size/timestamp to simulate a rebuild.
  fs.writeFileSync(path.join(e, 'build-manifest.json'), JSON.stringify({ status: 'ok', sha: SHA, target: here, finished: '2026-12-29T10:00:00Z', buildSeconds: 999 }));
  const second = await jobs.publish(req);
  assert.match(second, /att_rebuild00002/);
  assert.equal(n, 2);
});
