import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type PoolOptions,
  lfsDedup,
  lfsDedupWords,
  lfsTimes,
  restoreLfsTimes,
  type PoolDeps,
} from '../machine/sandboxes.ts';
import { GB, until, repos, SETTINGS, pool, ready, fillCaches } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: the cleanup trim and release sweep, Library clones, lfs dedup, warm sandboxes, and the disk guard (a cold Library near the line, its line after a daemon restart or a welcome) (slot repos: machineSandboxesSlotRepos.test.ts, w7156).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * w7770 split HandBack, FarCheckIn out of this one, to keep each file well under the Windows shard's 180 s cap.
 */

test("w898: the last agent leaving a sandbox sends it to 'cleanup', trims the caches, then frees it; a start in between is refused", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const { p, statuses } = pool(r, { liveAgents: () => live });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  const files = fillCaches(dir);
  const exists = (rel: string) => fs.existsSync(path.join(dir, 'Library', rel));
  await p.tick();
  assert.equal(p.list()[0].status, 'ready', 'an agent lives there: nothing happens');
  assert.ok(files.gone.every(exists));
  live = 0; // the request closed, the worker stopped, or it waits for CI: its session is gone
  await p.tick();
  assert.equal(p.list()[0].status, 'cleanup', 'released: cleanup at once, before anyone can be handed the sandbox');
  assert.match(p.list()[0].statusDetail ?? '', /trimming/);
  await assert.rejects(p.unity('sb1', 'start'), /cleanup.*not ready/, 'an editor start in between is refused');
  await assert.rejects(p.switch('sb1', 'other'), /is cleanup/, 'so is a branch switch (the hand-over)');
  await until('the trim to end', () => p.list()[0].status === 'ready');
  assert.deepEqual(statuses.filter((s) => s.startsWith('sb1:')), ['sb1:creating', 'sb1:ready', 'sb1:cleanup', 'sb1:ready'], 'ready, cleanup, ready: in that order and once');
  assert.ok(files.gone.every((f) => !exists(f)) && files.kept.every(exists), 'the superseded Burst player build gone, live entries and the rest of Library kept');
  await p.tick();
  assert.equal(p.list()[0].status, 'ready', 'it does not trim again until the next release');
  assert.equal((await p.trim('sb1')).files, 0);
});

test("w913: the release sweep of build and capture output runs in the same 'cleanup' state, once, and a failing one does not fail the trim", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const seen: string[] = [];
  const logs: string[] = [];
  let boom = false;
  const { p } = pool(r, {
    liveAgents: () => live,
    log: (l) => logs.push(l),
    releaseSweep: async (sb) => {
      seen.push(`${path.basename(sb)}:${p.list()[0].status}`);
      if (boom) throw new Error('disk gone');
      return { files: 2, bytes: 3 * 1024 ** 3 };
    },
  });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await p.tick();
  assert.deepEqual(seen, [], 'an agent lives there: no sweep');
  live = 0;
  await p.tick();
  await until('the trim to end', () => p.list()[0].status === 'ready');
  assert.deepEqual(seen, ['sb1:cleanup'], 'swept while the sandbox was in cleanup, not free');
  assert.ok(logs.some((l) => /build and capture output: 2 entries, 3\.0 GB/.test(l)), logs.join(' | '));
  boom = true;
  live = 1;
  await p.tick();
  live = 0;
  await p.tick();
  await until('the second trim to end', () => p.list()[0].status === 'ready' && seen.length === 2);
  assert.ok(logs.some((l) => /release sweep failed: disk gone/.test(l)));
});

test('w898: no trim while an agent is live, an editor is up, or a build has the project open; a release with the editor up trims when it stops', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const { p, running } = pool(r, { liveAgents: () => live });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  const files = fillCaches(dir);
  const gone = () => files.gone.every((f) => !fs.existsSync(path.join(dir, 'Library', f)));
  assert.match((await p.trim('sb1')).skipped ?? '', /agent is live/);
  live = 0;
  await p.unity('sb1', 'start');
  await p.tick();
  assert.match((await p.trim('sb1')).skipped ?? '', /editor is up/);
  assert.equal(p.list()[0].status, 'ready', 'the editor holds the caches: no cleanup state either');
  assert.ok(!gone());
  // The last agent left while the editor was up: the trim waits for the editor, then runs.
  live = 1;
  await p.tick();
  live = 0;
  await p.tick();
  assert.ok(!gone());
  running.delete(dir);
  await p.tick();
  await until('the trim after the editor stopped', () => gone());
  await until('free again', () => p.list()[0].status === 'ready');
  // A batchmode build (a lock file, no pool editor).
  const again = fillCaches(dir);
  fs.mkdirSync(path.join(dir, 'Temp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Temp', 'UnityLockfile'), '');
  assert.match((await p.trim('sb1')).skipped ?? '', /editor or build has the project open/);
  assert.ok(again.gone.every((f) => fs.existsSync(path.join(dir, 'Library', f))));
});

test('w898: a trim that hangs, fails or ignores its abort times out and the sandbox goes back to free, with the reason told', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let mode: 'hang' | 'fail' | 'slow-abort' = 'hang';
  let aborted = false;
  const trimmer: PoolOptions['trimmer'] = (_project, _policy, o) =>
    mode === 'hang'
      ? new Promise(() => undefined)
      : mode === 'fail'
        ? Promise.reject(new Error('EBUSY: file locked'))
        : new Promise((resolve) => o?.signal?.addEventListener('abort', () => ((aborted = true), resolve({ stopped: 'timed out', files: 1, removedBytes: 5, keptBytes: 0 }))));
  const { p, events, statuses } = pool(r, { liveAgents: () => 0, trim: { timeoutMs: 80 }, trimmer });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const t0 = Date.now();
  const hung = p.trim('sb1', 'test');
  assert.equal(p.list()[0].status, 'cleanup');
  const res = await hung;
  assert.match(res.stopped ?? '', /timed out after/);
  assert.ok(Date.now() - t0 >= 70 && Date.now() - t0 < 5000, 'given up after the timeout, not stuck');
  assert.equal(p.list()[0].status, 'ready', 'a hung trim must not leave the sandbox in cleanup');
  assert.match(events.at(-1)?.text ?? '', /sandbox sb1: Library cache trim \(test\).*stopped early \(timed out after .*handed back as it is/);
  mode = 'fail';
  assert.match((await p.trim('sb1')).stopped ?? '', /failed: EBUSY/);
  assert.equal(p.list()[0].status, 'ready');
  mode = 'slow-abort';
  await p.trim('sb1');
  assert.ok(aborted, 'the timeout aborts the trim so it stops at its next file');
  assert.equal(p.list()[0].status, 'ready');
  assert.deepEqual(statuses.filter((s) => s.startsWith('sb1:')), ['sb1:creating', 'sb1:ready', 'sb1:cleanup', 'sb1:ready', 'sb1:cleanup', 'sb1:ready', 'sb1:cleanup', 'sb1:ready']);
});

test('w898: a daemon restart in the middle of a trim leaves nothing stuck: the pool reads cleanup back as ready', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r, { liveAgents: () => 0, trim: { timeoutMs: 300 }, trimmer: () => new Promise(() => undefined) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const cut = p.trim('sb1');
  assert.equal(p.list()[0].status, 'cleanup');
  const { p: restarted } = pool(r, { liveAgents: () => 0 });
  assert.equal(restarted.list().find((s) => s.id === 'sb1')?.status, 'ready');
  await cut; // let the first pool's trim time out, so no timer outlives the test
});

test('w1576: a sandbox unused for days gets its Library cloned from the seed again; a recently used one keeps its own', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const seed = path.join(r.root, 'seed', 'Library');
  fs.mkdirSync(path.join(seed, 'Artifacts'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'Artifacts', 'seed.bin'), 'seed');
  let lastActivityMs = Date.now();
  const logs: string[] = [];
  const { p, statuses } = pool(r, {
    settings: { librarySeed: seed, librarySeedCopy: 'clone' },
    activity: () => ({ busy: false, lastActivityMs }),
    liveAgents: () => 0,
    log: (l) => logs.push(l),
  });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const lib = path.join(r.sbRoot, 'sb1', 'Library');
  fs.mkdirSync(path.join(lib, 'Artifacts'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'Artifacts', 'own.bin'), 'grown over days');
  fs.mkdirSync(path.join(r.sbRoot, 'sb1', 'ProjectSettings'));
  fs.writeFileSync(path.join(r.sbRoot, 'sb1', 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.0f1');
  const old = new Date(Date.now() - 5 * 86_400_000);
  for (const d of [path.join(lib, 'Artifacts'), lib]) fs.utimesSync(d, old, old);
  await p.tick();
  assert.ok(fs.existsSync(path.join(lib, 'Artifacts', 'own.bin')), 'an agent was there a moment ago: kept');
  lastActivityMs = Date.now() - 5 * 86_400_000;
  (p as unknown as { lastReseedLookAt: number }).lastReseedLookAt = 0;
  await p.tick();
  await until('the reseed', () => logs.some((l) => /cloned from the seed again/.test(l)) && p.list()[0].status === 'ready');
  assert.ok(fs.existsSync(path.join(lib, 'Artifacts', 'seed.bin')) && !fs.existsSync(path.join(lib, 'Artifacts', 'own.bin')), "the seed's Library, not its own");
  assert.ok(statuses.includes('sb1:cleanup'), 'cleanup meanwhile: nobody is handed it half done');
  assert.ok(logs.some((l) => /^sandbox sb1: unused for 5 days: its Library \(0\.0 GB\) cloned from the seed again$/.test(l)), logs.join(' | '));
});

test('w1668: slot1 on a build computer (warm), where urgent releases build, keeps its own Library however long it lies unused', async (t) => {
  // lothsahn: "Let's make sure that urgent builds always get scheduled in slot1 on whatever machine they run in so that it uses caches as warm as possible."
  const r = repos();
  t.after(r.cleanup);
  const seed = path.join(r.root, 'seed', 'Library');
  fs.mkdirSync(path.join(seed, 'Artifacts'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'Artifacts', 'seed.bin'), 'seed');
  const logs: string[] = [];
  const { p } = pool(r, {
    settings: { librarySeed: seed, librarySeedCopy: 'clone' },
    activity: () => ({ busy: false, lastActivityMs: Date.now() - 5 * 86_400_000 }),
    liveAgents: () => 0,
    log: (l) => logs.push(l),
    warm: ['slot1'],
  });
  await p.create({ id: 'slot1', branch: 'sandbox/slot1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'slot1');
  const lib = path.join(r.sbRoot, 'slot1', 'Library');
  fs.mkdirSync(path.join(lib, 'ShaderCache'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'ShaderCache', 'metal.bin'), 'compiled for the Mac player');
  fs.mkdirSync(path.join(r.sbRoot, 'slot1', 'ProjectSettings'));
  fs.writeFileSync(path.join(r.sbRoot, 'slot1', 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.0f1');
  // A second sandbox as stale: the one reseed of the pass goes to it, not to slot1 (one at a time, in creation order).
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  const lib2 = path.join(r.sbRoot, 'sb2', 'Library');
  fs.mkdirSync(path.join(lib2, 'Artifacts'), { recursive: true });
  fs.writeFileSync(path.join(lib2, 'Artifacts', 'own.bin'), 'grown over days');
  fs.mkdirSync(path.join(r.sbRoot, 'sb2', 'ProjectSettings'));
  fs.writeFileSync(path.join(r.sbRoot, 'sb2', 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.0f1');
  const old = new Date(Date.now() - 5 * 86_400_000);
  for (const d of [path.join(lib, 'ShaderCache'), lib, path.join(lib2, 'Artifacts'), lib2]) fs.utimesSync(d, old, old);
  await p.tick();
  await until('a reseed', () => logs.some((l) => /cloned from the seed again/.test(l)) && p.list().every((x) => x.status === 'ready'));
  assert.ok(logs.some((l) => /^sandbox sb2: unused for 5 days/.test(l)), logs.join(' | '));
  assert.ok(fs.existsSync(path.join(lib, 'ShaderCache', 'metal.bin')), 'slot1 keeps its own Library');
});

test('w1576: lfsDedup reads the bytes git lfs dedup shared, and never throws', async () => {
  const said = (code: number, stdout: string, stderr = '') => async () => ({ code, stdout, stderr });
  const ok = await lfsDedup(said(0, 'Success:\n  De-duplicated  size: 9103132700 bytes\n                count: 5026\n'), 'X');
  assert.deepEqual(ok, { bytes: 9103132700 });
  assert.equal(lfsDedupWords(ok), 'LFS files shared with the store: 8.5 GB');
  const dirty = async (a: string[]) => (a.includes('ls-files') ? { code: 0, stdout: '', stderr: '' } : { code: 2, stdout: '', stderr: 'Working tree is dirty. Please commit or reset your change.' });
  assert.deepEqual(await lfsDedup(dirty, 'X'), { skipped: 'Working tree is dirty. Please commit or reset your change.' });
  assert.deepEqual(await lfsDedup(said(2, '', 'fatal: not a git repository'), 'X'), { skipped: 'could not list the LFS files: fatal: not a git repository' });
  assert.deepEqual(await lfsDedup(async () => Promise.reject(new Error('spawn git ENOENT')), 'X'), { skipped: 'could not list the LFS files: spawn git ENOENT' });
  const args: string[][] = [];
  await lfsDedup(async (a) => (args.push(a), { code: 0, stdout: '', stderr: '' }), path.join('sb', 'x'));
  assert.deepEqual(args, [['-C', path.join('sb', 'x'), 'lfs', 'ls-files', '--name-only'], ['-C', path.join('sb', 'x'), 'lfs', 'dedup']]);
});

test('w6432: lfsDedup puts back the times git lfs dedup changed, so the next git status re-hashes nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfs-times-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'Art'));
  for (const f of ['Art/a.png', 'b.wav', 'grew.bin']) fs.writeFileSync(path.join(dir, f), 'same bytes');
  const old = new Date('2026-11-01T10:00:00Z');
  for (const f of ['Art/a.png', 'b.wav', 'grew.bin']) fs.utimesSync(path.join(dir, f), old, old);
  const git = async (a: string[]) => {
    if (a.includes('ls-files')) return { code: 0, stdout: 'Art/a.png\nb.wav\r\ngrew.bin\ngone.psd\n', stderr: '' };
    // the dedup's clone: the same bytes, new times (git-lfs restores only the mode); one file that changed size is left alone
    for (const f of ['Art/a.png', 'b.wav']) fs.writeFileSync(path.join(dir, f), 'same bytes');
    fs.writeFileSync(path.join(dir, 'grew.bin'), 'other, longer bytes');
    return { code: 0, stdout: '  De-duplicated  size: 20 bytes\n', stderr: '' };
  };
  assert.deepEqual(await lfsDedup(git, dir), { bytes: 20 });
  for (const f of ['Art/a.png', 'b.wav']) assert.equal(fs.statSync(path.join(dir, f)).mtimeMs, old.getTime(), f);
  assert.notEqual(fs.statSync(path.join(dir, 'grew.bin')).mtimeMs, old.getTime(), 'a file whose size changed keeps its new time');
});

test('w6453: an aborted dedup puts back no times, and the restore stops once its signal aborts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lfs-abort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new Date('2026-11-01T10:00:00Z');
  for (const f of ['a.png', 'b.wav']) {
    fs.writeFileSync(path.join(dir, f), 'same bytes');
    fs.utimesSync(path.join(dir, f), old, old);
  }
  const ac = new AbortController();
  const git = async (a: string[]) => {
    if (a.includes('ls-files')) return { code: 0, stdout: 'a.png\nb.wav\n', stderr: '' };
    // the trim's timeout wins while the dedup runs: the sandbox may be back in use, and a checkout may write new bytes of the same size
    for (const f of ['a.png', 'b.wav']) fs.writeFileSync(path.join(dir, f), 'new  bytes');
    ac.abort();
    return { code: -1, stdout: '', stderr: 'aborted' };
  };
  await lfsDedup(git, dir, ac.signal);
  for (const f of ['a.png', 'b.wav']) assert.notEqual(fs.statSync(path.join(dir, f)).mtimeMs, old.getTime(), `${f}: no old time stamped on new bytes`);
  const times = await lfsTimes(dir, 'a.png\nb.wav\n');
  const later = new Date('2026-11-20T10:00:00Z');
  for (const f of ['a.png', 'b.wav']) fs.utimesSync(path.join(dir, f), later, later);
  const gone = new AbortController();
  gone.abort();
  await restoreLfsTimes(dir, times, gone.signal);
  for (const f of times.keys()) assert.equal(fs.statSync(path.join(dir, f)).mtimeMs, later.getTime(), `${f}: an aborted restore touches nothing`);
});

test('w1576: the release trim runs git lfs dedup in the sandbox and logs what it did', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const logs: string[] = [];
  let live = 1;
  const { p } = pool(r, { liveAgents: () => live, log: (l) => logs.push(l) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  assert.ok(logs.some((l) => /^sandbox sb1: LFS (files shared with the store|dedup skipped)/.test(l)), `provisioning ran it: ${logs.join(' | ')}`);
  await p.tick();
  live = 0;
  await p.tick();
  await until('the trim to end', () => p.list()[0].status === 'ready' && logs.some((l) => /Library cache trim/.test(l)));
  assert.ok(logs.some((l) => /Library cache trim \(released\).*; LFS (files shared with the store|dedup skipped)/.test(l)), logs.join(' | '));
});

test('w1668: a warm sandbox (slot1 on a build computer) is not trimmed when released; its build output is still swept', async (t) => {
  // Measured on biscuit, a Linux release build (main): 81 s warm, 244 s once the caches the trim drops were gone.
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const trimmed: string[] = [];
  const swept: string[] = [];
  const { p } = pool(r, {
    liveAgents: () => live,
    warm: ['slot1'],
    trimmer: async (project) => (trimmed.push(path.basename(project)), { files: 1, removedBytes: 1, keptBytes: 0 }),
    releaseSweep: async (sb) => (swept.push(path.basename(sb)), { files: 0, bytes: 0 }),
  });
  for (const id of ['slot1', 'sb2']) {
    await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
    await ready(p, id);
  }
  await p.tick();
  live = 0;
  await p.tick();
  await until('both releases to end', () => p.list().every((x) => x.status === 'ready') && swept.length === 2);
  assert.deepEqual(trimmed, ['sb2'], 'slot1 keeps its Library caches');
  assert.deepEqual(swept.sort(), ['sb2', 'slot1'], 'both sweep their build output');
});

test('w3502: an editor start on a cold Library near the disk line warns (a re-import writes about 18 GB), and starts', async (t) => {
  const r = repos();
  t.after(() => fs.rmSync(r.root, { recursive: true, force: true, maxRetries: 5 }));
  let free = 60 * GB; // above disk_warn_gb 50, below 50 + 18
  const logs: string[] = [];
  const { p, events, running } = pool(r, { free: () => free, log: (l) => logs.push(l) });
  await p.create({ id: 'a', branch: 'sandbox/a', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  const said = await p.unity('a', 'start');
  assert.match(said, /Warning \(w3502\): its Unity Library is cold .* about 18 GB; with 60 GB free .* disk_warn_gb 50/);
  assert.match(said, /Started/, 'a warning, not a refusal');
  assert.equal(running.size, 1);
  assert.ok(events.some((e) => /sandbox a: Warning \(w3502\)/.test(e.text)), 'the portal is told');
  assert.ok(logs.some((l) => /Warning \(w3502\)/.test(l)));
  await p.unity('a', 'stop');
  // Plenty of room: no word.
  free = 200 * GB;
  assert.doesNotMatch(await p.unity('a', 'start'), /w3502/);
  await p.unity('a', 'stop');
  // A warm Library (its ArtifactDB) imports only what changed: no word near the line either.
  free = 60 * GB;
  const sb = p.list().find((x) => x.id === 'a')!;
  fs.mkdirSync(path.join(sb.path, 'Library'), { recursive: true });
  fs.writeFileSync(path.join(sb.path, 'Library', 'ArtifactDB'), 'db');
  assert.doesNotMatch(await p.unity('a', 'start'), /w3502/);
});

test("w3518: after a daemon restart the disk guard waits for the portal's pool settings: no disk-low notice from daemon.json's stale disk_warn_gb", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  // lothdesktop, 2026-11-07 17:42 -07:00: 24 GB free, daemon.json's stale disk_warn_gb 50, the portal's pool 15.
  let free = 24 * GB;
  const { p, events } = pool(r, { free: () => free, settings: { diskWarnGB: 50, diskCriticalGB: 10 }, awaitConfigure: true });
  const low = () => events.filter((e) => /disk space (low|critical|is fine again)/.test(e.text)).map((e) => e.text);
  await p.tick();
  await p.tick();
  assert.deepEqual(low(), [], 'no notice before the welcome');
  assert.equal(p.diskState().level, 'ok');
  p.configure(SETTINGS(r.sbRoot, { diskWarnGB: 15, diskCriticalGB: 10 }));
  await p.tick();
  assert.deepEqual(low(), [], "none at the portal's line either: 24 GB is above 15");
  assert.equal(p.diskState().level, 'ok');
  // The guard runs from the welcome on: a real low disk is still reported.
  free = 12 * GB;
  await p.tick();
  assert.match(low().at(-1) ?? '', /disk space low: 12 GB free .*below disk_warn_gb 15/);
  // A welcome with no pool settings (an older portal, a worker root with no pool yet) settles on daemon.json's line.
  const r2 = repos();
  t.after(r2.cleanup);
  const q = pool(r2, { free: () => 24 * GB, settings: { diskWarnGB: 50, diskCriticalGB: 10 }, awaitConfigure: true });
  await q.p.tick();
  assert.equal(q.events.some((e) => /disk space low/.test(e.text)), false);
  q.p.settle();
  await q.p.tick();
  assert.match(q.events.map((e) => e.text).join(' | '), /disk space low: 24 GB free .*below disk_warn_gb 50/);
  // Without awaitConfigure (a pool built straight from settings, as before) the guard runs at once.
  const r3 = repos();
  t.after(r3.cleanup);
  const n = pool(r3, { free: () => 24 * GB, settings: { diskWarnGB: 50, diskCriticalGB: 10 } });
  await n.p.tick();
  assert.match(n.events.map((e) => e.text).join(' | '), /disk space low: 24 GB free/);
});

test("w3518: a welcome that lands while the pool looks at its sandboxes: the disk guard uses the portal's line, not the look's copy of daemon.json's", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  // beast, 2026-11-08 01:43:25Z: the new daemon connected; its welcome came while a look was awaiting its sandboxes' processes
  // and git, so that look's guard checked 75 GB against daemon.json's 80 ("disk space low") and the next said "fine again".
  let free = 500 * GB; // room for the sandbox, then beast's 75 GB
  const { p, events } = pool(r, { free: () => free, settings: { diskWarnGB: 80, diskCriticalGB: 10 }, awaitConfigure: true });
  await p.create({ id: 'a', branch: 'sandbox/a', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  free = 75 * GB;
  const d = (p as unknown as { d: PoolDeps }).d;
  const procs = d.procs;
  let welcomed = false;
  d.procs = async () => {
    if (!welcomed) {
      welcomed = true;
      p.configure(SETTINGS(r.sbRoot, { diskWarnGB: 15, diskCriticalGB: 10 }));
    }
    return procs();
  };
  await p.tick();
  assert.equal(welcomed, true, 'the welcome landed inside the look');
  assert.deepEqual(events.filter((e) => /disk space (low|critical|is fine again)/.test(e.text)).map((e) => e.text), []);
  assert.equal(p.diskState().level, 'ok');
});

test('w11563: a sandbox that may hold an unknown worker\'s work keeps its Library caches when released, and its editor is not restarted by the watch', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const trimmed: string[] = [];
  const swept: string[] = [];
  const watched: string[] = [];
  const { p } = pool(r, {
    liveAgents: () => live,
    keptFor: (id) => (id === 'slot1' ? 'not known here' : undefined),
    trimmer: async (project) => (trimmed.push(path.basename(project)), { files: 1, removedBytes: 1, keptBytes: 0 }),
    releaseSweep: async (sb) => (swept.push(path.basename(sb)), { files: 0, bytes: 0 }),
  });
  for (const id of ['slot1', 'sb2']) {
    await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
    await ready(p, id);
  }
  await p.tick();
  const inner = p as unknown as { editors: Map<string, { watch?: object }>; editorFor(r: object): { watch?: object }; recs: Map<string, object> };
  for (const id of ['slot1', 'sb2']) inner.editorFor(inner.recs.get(id)!).watch = { tick: async () => void watched.push(id), expectExit: () => undefined, describe: () => '' };
  live = 0;
  await p.tick();
  await until('both releases to end', () => p.list().every((x) => x.status === 'ready') && swept.length === 2);
  assert.deepEqual(trimmed, ['sb2']);
  assert.deepEqual([...new Set(watched)], ['sb2']);
});
