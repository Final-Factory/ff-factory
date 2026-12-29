import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realBreakerDeps } from './compileCacheBreaker.ts';
import { LOCAL_ONLY_CONF, REMOTE_TRIPPED_FILE, SLOT_CONF_FILE } from './compileCache.ts';
import { portRegistry } from './compileCachePorts.ts';
import { RUNNER_CACHE_FILE, RunnerCacheFiles, runnerWorkFolder } from './runnerCacheFile.ts';
import { readRegistration } from './runnerPlace.ts';
import { SCCACHE_LIMITS, pinnedSccacheReady, sccacheLayout } from '../server/agentSccache.ts';
import { inventory, sha256File, tree } from '../server/agentUvGh.ts';
import { openRegular, pinnedOps, ownFolderUnder, readRegularFile, writeFresh } from '../server/fsLink.ts';
import { PINNED_SCCACHE } from '../server/sccachePin.ts';
import { reservePort } from '../server/testPorts.ts';
import { tmpDir } from '../server/testTmp.ts';

/**
 * w8106 (reviews 12, 13, 15, 16 and 23 of ff-factory #1907): the unfenced daemon follows no link or junction and waits on no
 * FIFO that a worker or a CI job plants where it reads and writes (a slot's sccache-tmp, a runner's _work and .runner, the port
 * registry, the sccache copy and its stamp), and its walk of the copy stays bounded however many entries are planted there.
 *
 * Every FIFO case would hang this process for good if a read waited for a writer (a sync read blocks the loop, so no timer could
 * end it): each one passing at all is the proof; the time asserts are only there to show it returned at once.
 */

const posix = { skip: process.platform === 'win32' ? 'FIFOs and symlinks made without a privilege are POSIX only (Windows has neither flag; its lstat and fstat checks stand)' : false };

function mkfifo(p: string): void {
  const r = spawnSync('mkfifo', [p]);
  assert.equal(r.status, 0, `mkfifo ${p}: ${String(r.stderr)}`);
}


const quick = <T>(f: () => T, ms = 1000): T => {
  const t0 = Date.now();
  const out = f();
  assert.ok(Date.now() - t0 < ms, `took ${Date.now() - t0} ms`);
  return out;
};

test('readRegularFile / openRegular: a FIFO, a link and a folder are refused at once; a regular file is read; the cap refuses a bigger file unread', { ...posix }, (t) => {
  const dir = tmpDir('w8106-read-', t);
  const fifo = path.join(dir, 'fifo');
  mkfifo(fifo);
  const r = quick(() => readRegularFile(fifo));
  assert.ok('refused' in r && /FIFO/.test(r.refused), JSON.stringify(r));
  const target = path.join(dir, 'target');
  fs.writeFileSync(target, 'secret');
  fs.symlinkSync(target, path.join(dir, 'link'));
  const l = readRegularFile(path.join(dir, 'link'));
  assert.ok('refused' in l && /link/.test(l.refused), JSON.stringify(l));
  fs.symlinkSync(fifo, path.join(dir, 'link-to-fifo'));
  assert.ok('refused' in quick(() => readRegularFile(path.join(dir, 'link-to-fifo'))));
  assert.ok('refused' in readRegularFile(dir));
  assert.deepEqual(readRegularFile(target), { text: 'secret' });
  assert.deepEqual(readRegularFile(path.join(dir, 'none')), { missing: true });
  const big = path.join(dir, 'big');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 2 * 1024 * 1024 * 1024); // sparse: 2 GiB never read
  const b = quick(() => readRegularFile(big));
  assert.ok('refused' in b && /more than/.test(b.refused));
  const o = openRegular(target, 100);
  assert.ok('fd' in o);
  fs.closeSync(o.fd);
});

test('sha256File holds the file to the size the walk saw: a sparse 2 GiB file renamed in is refused from its size, a FIFO without waiting', { ...posix }, (t) => {
  const dir = tmpDir('w8106-sha-', t);
  const f = path.join(dir, 'f');
  fs.writeFileSync(f, 'abc');
  assert.equal(sha256File(f, 3), crypto.createHash('sha256').update('abc').digest('hex'));
  fs.truncateSync(f, 2 * 1024 * 1024 * 1024);
  assert.throws(() => quick(() => sha256File(f, 3)), /bytes/);
  const fifo = path.join(dir, 'fifo');
  mkfifo(fifo);
  assert.throws(() => quick(() => sha256File(fifo, 0)), /FIFO/);
});

test('ownFolderUnder: a link at any part, a file, a path outside the root and a dangling link are refused; make builds the missing parts one by one', { ...posix }, (t) => {
  const base = tmpDir('w8106-own-', t);
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'slots', 'slot1'), { recursive: true });
  fs.mkdirSync(outside);
  ownFolderUnder(root, path.join(root, 'slots', 'slot1'));
  ownFolderUnder(root, path.join(root, 'slots', 'slot1', 'sccache-tmp'), { make: true });
  assert.ok(fs.statSync(path.join(root, 'slots', 'slot1', 'sccache-tmp')).isDirectory());
  fs.symlinkSync(outside, path.join(root, 'slots', 'slot2'));
  assert.throws(() => ownFolderUnder(root, path.join(root, 'slots', 'slot2', 'sccache-tmp'), { make: true }), /link/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing made through the link');
  fs.symlinkSync(outside, path.join(root, 'slots', 'slot1', 'tmp-link'));
  assert.throws(() => ownFolderUnder(root, path.join(root, 'slots', 'slot1', 'tmp-link')), /link/);
  fs.symlinkSync(path.join(base, 'gone'), path.join(root, 'dangling'));
  assert.throws(() => ownFolderUnder(root, path.join(root, 'dangling'), { make: true }), /link/);
  fs.writeFileSync(path.join(root, 'file'), '');
  assert.throws(() => ownFolderUnder(root, path.join(root, 'file')), /not a folder/);
  assert.throws(() => ownFolderUnder(root, outside), /not inside/);
  assert.throws(() => ownFolderUnder(root, path.join(root, '..', 'outside')), /not inside/);
  // a root reached through a link of its own (macOS /var is /private/var) is still its own
  fs.symlinkSync(root, path.join(base, 'root-alias'));
  ownFolderUnder(path.join(base, 'root-alias'), path.join(base, 'root-alias', 'slots'));
});

test('writeFresh: a link or a FIFO planted at the name is replaced, one at a guessable temp name left as it is, neither written through', { ...posix }, (t) => {
  const dir = tmpDir('w8106-write-', t);
  const secret = path.join(dir, 'secret');
  fs.writeFileSync(secret, 'keep');
  const f = path.join(dir, 'f');
  fs.symlinkSync(secret, f);
  fs.symlinkSync(secret, `${f}.${process.pid}.tmp`);
  writeFresh(f, 'new', true);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep');
  assert.ok(fs.lstatSync(f).isFile());
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.ok(fs.lstatSync(`${f}.${process.pid}.tmp`).isSymbolicLink(), 'the temp name is random (w8299): a link at the old pid-named one is never touched');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['f', `f.${process.pid}.tmp`, 'secret'], 'no temp is left beside it');
  const g = path.join(dir, 'g');
  fs.symlinkSync(secret, g);
  writeFresh(g, 'plain');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep');
  assert.ok(fs.lstatSync(g).isFile());
  const h = path.join(dir, 'h');
  mkfifo(h);
  quick(() => writeFresh(h, 'over a fifo', true));
  assert.equal(fs.readFileSync(h, 'utf8'), 'over a fifo');
});

/** The breaker's real deps on a temp root, with a program that is not there (the stop fails and nothing listens). */
function breaker(t: { after: (f: () => void) => void }) {
  const base = tmpDir('w8106-breaker-', t);
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'ffu-slots', 'slot1'), { recursive: true });
  fs.mkdirSync(outside);
  const logs: string[] = [];
  const d = realBreakerDeps({ root, fence: () => ({ kind: 'none' }), sccache: () => path.join(base, 'no-such-sccache'), dir: () => base, url: () => 'http://c:1', slots: () => [], log: (l) => void logs.push(l) });
  return { base, root, outside, logs, d };
}

test('breaker dropRemote (review 13): sccache-tmp or the slot folder as a link out of the root is left alone (said once); a link planted at the conf, its temp or the marker is replaced, its target untouched', { ...posix }, async (t) => {
  const b = breaker(t);
  const port = await reservePort();
  const slotDir = path.join(b.root, 'ffu-slots', 'slot1');
  // sccache-tmp a link to a folder outside the root
  fs.symlinkSync(b.outside, path.join(slotDir, 'sccache-tmp'));
  const linked = { id: 'slot1', at: { port }, checkout: path.join(slotDir, 'ffu'), tmp: path.join(slotDir, 'sccache-tmp') };
  assert.equal(await b.d.dropRemote(linked), false);
  assert.equal(await b.d.dropRemote(linked), false);
  assert.deepEqual(fs.readdirSync(b.outside), [], 'no conf and no marker written through the link');
  assert.equal(b.logs.filter((l) => /leaves slot1 alone/.test(l)).length, 1, 'said once');
  // the slot folder itself a link
  fs.symlinkSync(b.outside, path.join(b.root, 'ffu-slots', 'slot2'));
  assert.equal(await b.d.dropRemote({ id: 'slot2', at: { port }, checkout: '/x', tmp: path.join(b.root, 'ffu-slots', 'slot2', 'sccache-tmp') }), false);
  assert.deepEqual(fs.readdirSync(b.outside), [], 'nothing made through the slot link');
  // a slot outside the root altogether
  assert.equal(await b.d.dropRemote({ id: 'slot3', at: { port }, checkout: '/x', tmp: path.join(b.outside, 'sccache-tmp') }), false);
  assert.deepEqual(fs.readdirSync(b.outside), []);
  // a real sccache-tmp with links planted at the conf, its temp and the marker
  fs.unlinkSync(path.join(slotDir, 'sccache-tmp'));
  const tmp = path.join(slotDir, 'sccache-tmp');
  fs.mkdirSync(tmp);
  const victim = path.join(b.outside, 'victim');
  fs.writeFileSync(victim, 'keep');
  fs.symlinkSync(victim, path.join(tmp, SLOT_CONF_FILE));
  fs.symlinkSync(victim, path.join(tmp, `${SLOT_CONF_FILE}.${process.pid}.tmp`));
  fs.symlinkSync(victim, path.join(tmp, REMOTE_TRIPPED_FILE));
  assert.equal(await b.d.dropRemote({ ...linked, tmp }), true);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep', 'the link target is never written');
  assert.ok(fs.lstatSync(path.join(tmp, SLOT_CONF_FILE)).isFile());
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
  assert.ok(fs.lstatSync(path.join(tmp, REMOTE_TRIPPED_FILE)).isFile());
  assert.ok(fs.lstatSync(path.join(tmp, `${SLOT_CONF_FILE}.${process.pid}.tmp`)).isSymbolicLink(), 'a link at another temp name is left as it is');
  // a FIFO at the conf and the marker: replaced, never waited on
  fs.rmSync(tmp, { recursive: true });
  fs.mkdirSync(tmp);
  mkfifo(path.join(tmp, SLOT_CONF_FILE));
  mkfifo(path.join(tmp, REMOTE_TRIPPED_FILE));
  assert.equal(await b.d.dropRemote({ ...linked, tmp }), true);
  assert.equal(fs.readFileSync(path.join(tmp, SLOT_CONF_FILE), 'utf8'), LOCAL_ONLY_CONF);
});

/** A worker root with one ffu runner, and a folder outside it. */
function runners(t: { after: (f: () => void) => void }) {
  const base = tmpDir('w8106-runner-', t);
  const root = path.join(base, 'root');
  const runner = path.join(root, 'ffu-runners', 'r1');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(runner, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(runner, '.runner'), JSON.stringify({ workFolder: '_work' }));
  const logs: string[] = [];
  const st = { on: true };
  const files = new RunnerCacheFiles({
    platform: process.platform,
    root,
    runners: () => [{ root: runner }],
    env: () => (st.on ? [['FF_SCCACHE', '/s/sccache'], ['FF_COMPILE_CACHE_DIR', '/c']] : []),
    log: (l) => void logs.push(l),
  });
  return { base, root, runner, outside, logs, files, st, file: path.join(runner, '_work', RUNNER_CACHE_FILE) };
}

test('RunnerCacheFiles (review 13): a _work that is a link out of the root gets no file and none removed there (said once)', { ...posix }, async (t) => {
  const w = runners(t);
  fs.writeFileSync(path.join(w.outside, RUNNER_CACHE_FILE), 'FF_SCCACHE=/theirs\n');
  fs.symlinkSync(w.outside, path.join(w.runner, '_work'));
  await w.files.tick();
  await w.files.tick();
  assert.equal(fs.readFileSync(path.join(w.outside, RUNNER_CACHE_FILE), 'utf8'), 'FF_SCCACHE=/theirs\n', 'not written through the link');
  assert.equal(w.logs.filter((l) => /could not update/.test(l) && /link/.test(l)).length, 1, w.logs.join('\n'));
  w.st.on = false;
  await w.files.tick();
  assert.ok(fs.existsSync(path.join(w.outside, RUNNER_CACHE_FILE)), 'not removed through the link either');
});

test('RunnerCacheFiles (reviews 13, 15): a link planted at .ff-compile-cache.env or its temp is replaced, its target untouched; a FIFO there is replaced without waiting, and removed when the cache is off', { ...posix }, async (t) => {
  const w = runners(t);
  fs.mkdirSync(path.join(w.runner, '_work'));
  const victim = path.join(w.outside, 'victim');
  fs.writeFileSync(victim, 'keep');
  fs.symlinkSync(victim, w.file);
  fs.symlinkSync(victim, `${w.file}.${process.pid}.tmp`);
  await w.files.tick();
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.ok(fs.lstatSync(w.file).isFile());
  assert.match(fs.readFileSync(w.file, 'utf8'), /^FF_COMPILE_CACHE_DIR=\/c\nFF_SCCACHE=\/s\/sccache\n$/);
  fs.unlinkSync(w.file);
  mkfifo(w.file);
  const t0 = Date.now();
  await w.files.tick();
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(fs.lstatSync(w.file).isFile(), 'the FIFO read as no file and was replaced');
  fs.unlinkSync(w.file);
  mkfifo(w.file);
  w.st.on = false;
  await w.files.tick();
  assert.ok(!fs.existsSync(w.file), 'a FIFO left there while the cache is off is removed');
});

test('.runner as a FIFO or a link (reviews 15, 16): readRegistration and runnerWorkFolder answer no runner at once, and the runner file tick returns', { ...posix }, async (t) => {
  const w = runners(t);
  const dotRunner = path.join(w.runner, '.runner');
  fs.unlinkSync(dotRunner);
  mkfifo(dotRunner);
  assert.equal(quick(() => readRegistration(w.runner)), undefined);
  assert.equal(quick(() => runnerWorkFolder(w.runner)), undefined);
  await w.files.tick();
  assert.ok(!fs.existsSync(path.join(w.runner, '_work')), 'no runner, no file');
  fs.unlinkSync(dotRunner);
  const fake = path.join(w.outside, 'runner.json');
  fs.writeFileSync(fake, JSON.stringify({ gitHubUrl: 'https://github.com/Final-Factory/ffu', workFolder: '_work' }));
  fs.symlinkSync(fake, dotRunner);
  assert.equal(readRegistration(w.runner), undefined, 'a .runner that is a link is no registration');
  fs.unlinkSync(dotRunner);
  fs.writeFileSync(dotRunner, JSON.stringify({ gitHubUrl: 'https://github.com/Final-Factory/ffu' }));
  assert.equal(readRegistration(w.runner)?.gitHubUrl, 'https://github.com/Final-Factory/ffu');
});

test('port registry (review 15): a FIFO or a link at ports.json is put aside at once and a port given; a folder there changes nothing', { ...posix }, (t) => {
  const dir = tmpDir('w8106-ports-', t);
  const file = path.join(dir, 'ports.json');
  mkfifo(file);
  // The registry waits for the disk (fsync) before its rename: a second and more on a busy runner (w11564), which says nothing of the FIFO.
  const synced = t.mock.method(fs, 'fsyncSync', () => {});
  const port = quick(() => portRegistry(file, { lockWaitMs: 0 }).port('slot:x:slot1'));
  assert.equal(synced.mock.callCount(), 1);
  synced.mock.restore();
  assert.equal(typeof port, 'number');
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('ports.json.bad-')), 'the FIFO put aside');
  assert.ok(fs.lstatSync(file).isFile());
  const victim = path.join(dir, 'victim.json');
  fs.writeFileSync(victim, JSON.stringify({ ports: { 'slot:x:slot9': 4399 } }));
  const file2 = path.join(dir, 'p2.json');
  fs.symlinkSync(victim, file2);
  assert.notEqual(portRegistry(file2, { lockWaitMs: 0 }).port('slot:x:slot9'), 4399, 'a port is never read through a link');
  assert.equal(fs.readFileSync(victim, 'utf8'), JSON.stringify({ ports: { 'slot:x:slot9': 4399 } }), 'nor written through one');
  const file3 = path.join(dir, 'p3.json');
  fs.mkdirSync(file3);
  assert.equal(portRegistry(file3, { lockWaitMs: 0 }).port('k'), undefined);
  assert.ok(fs.statSync(file3).isDirectory(), 'a folder is not put aside');
});

/** A placed sccache copy that checks (a stand-in program, stamped with the pinned archive's digest), or undefined where none is pinned. */
function placedCopy(t: { after: (f: () => void) => void }) {
  const asset = PINNED_SCCACHE.assets[`${process.platform}-${process.arch}` as keyof typeof PINNED_SCCACHE.assets];
  if (!asset) return undefined;
  const root = tmpDir('w8106-sccache-', t);
  const l = sccacheLayout(root);
  fs.mkdirSync(l.dir, { recursive: true });
  const body = '#!/bin/sh\necho sccache 0.20.1\n';
  fs.writeFileSync(l.exe, body, { mode: 0o755 });
  fs.writeFileSync(path.join(l.dir, 'LICENSE'), 'license');
  const files = { [path.basename(l.exe)]: crypto.createHash('sha256').update(body).digest('hex'), LICENSE: crypto.createHash('sha256').update('license').digest('hex') };
  const sizes = { [path.basename(l.exe)]: Buffer.byteLength(body), LICENSE: 7 };
  fs.writeFileSync(l.stamp, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: asset.sha256, tree: true, files, sizes })}\n`);
  return { root, l, body };
}

test('pinnedSccacheReady (reviews 15, 23): a FIFO or a link at the stamp, and a FIFO or a link at the program, are refused at once', { ...posix }, (t) => {
  const c = placedCopy(t);
  if (!c) return t.skip('no pinned sccache for this platform');
  assert.deepEqual(pinnedSccacheReady(c.root), { ok: true, why: 'stamped' });
  const stampText = fs.readFileSync(c.l.stamp, 'utf8');
  fs.unlinkSync(c.l.stamp);
  mkfifo(c.l.stamp);
  const r = quick(() => pinnedSccacheReady(c.root));
  assert.equal(r.ok, false);
  assert.match(r.why, /FIFO/);
  fs.unlinkSync(c.l.stamp);
  const elsewhere = path.join(c.root, 'stamp-elsewhere.json');
  fs.writeFileSync(elsewhere, stampText);
  fs.symlinkSync(elsewhere, c.l.stamp);
  assert.match(pinnedSccacheReady(c.root).why, /link/);
  fs.unlinkSync(c.l.stamp);
  fs.writeFileSync(c.l.stamp, stampText);
  fs.unlinkSync(c.l.exe);
  mkfifo(c.l.exe);
  const p = quick(() => pinnedSccacheReady(c.root));
  assert.equal(p.ok, false);
  assert.match(p.why, /not a regular file/);
  fs.unlinkSync(c.l.exe);
  const real = path.join(c.root, 'real-sccache');
  fs.writeFileSync(real, c.body, { mode: 0o755 });
  fs.symlinkSync(real, c.l.exe);
  assert.match(pinnedSccacheReady(c.root).why, /not a regular file/);
});

test('pinnedSccacheReady (review 16): 10,000 empty folders, 100 links or folders 9 deep in the copy are refused within the walk\'s limits, quickly, every look', { ...posix }, (t) => {
  const c = placedCopy(t);
  if (!c) return t.skip('no pinned sccache for this platform');
  const crowd = path.join(c.l.dir, 'crowd');
  fs.mkdirSync(crowd);
  for (let i = 0; i < 10_000; i++) fs.mkdirSync(path.join(crowd, `d${i}`));
  // Prove the walk stays bounded on every look by counting directory reads and lstats (no readdirSync of all 10,000 entries);
  // a 200 ms wall-clock check flaked at 333 ms on a busy Linux CI runner right after creating the 10,000 folders (w11567).
  let dirReads = 0;
  const origOpendir = fs.opendirSync.bind(fs);
  const opendir = t.mock.method(fs, 'opendirSync', (...args: Parameters<typeof fs.opendirSync>) => {
    const d = origOpendir(...args);
    const origRead = d.readSync.bind(d);
    d.readSync = () => {
      dirReads++;
      return origRead();
    };
    return d;
  });
  const readdirs = t.mock.method(fs, 'readdirSync');
  const lstats = t.mock.method(fs, 'lstatSync');
  for (let look = 0; look < 3; look++) {
    dirReads = 0;
    const readdirBefore = readdirs.mock.callCount();
    const lstatBefore = lstats.mock.callCount();
    const t0 = Date.now();
    const r = pinnedSccacheReady(c.root);
    const ms = Date.now() - t0;
    assert.equal(r.ok, false);
    assert.match(r.why, /more than 64 entries/);
    assert.ok(ms < 2000, `look ${look} took ${ms} ms`);
    assert.equal(readdirs.mock.callCount() - readdirBefore, 0, `look ${look} used readdirSync`);
    assert.ok(lstats.mock.callCount() - lstatBefore <= SCCACHE_LIMITS.maxEntries, `look ${look} made ${lstats.mock.callCount() - lstatBefore} lstatSync calls`);
    assert.ok(dirReads <= 2 * (SCCACHE_LIMITS.maxEntries + 10), `look ${look} read ${dirReads} directory entries`);
  }
  opendir.mock.restore();
  readdirs.mock.restore();
  lstats.mock.restore();
  const inv = inventory(c.l.dir, SCCACHE_LIMITS);
  assert.equal(inv.over, true);
  assert.ok(Object.keys(inv.sizes).length <= SCCACHE_LIMITS.maxEntries);
  fs.rmSync(crowd, { recursive: true });
  assert.equal(pinnedSccacheReady(c.root).ok, true, 'the copy checks again once the crowd is gone');
  const links = path.join(c.l.dir, 'links');
  fs.mkdirSync(links);
  for (let i = 0; i < 100; i++) fs.symlinkSync('/', path.join(links, `l${i}`));
  assert.match(pinnedSccacheReady(c.root).why, /more than 64 entries/);
  fs.rmSync(links, { recursive: true });
  let deep = path.join(c.l.dir, 'a');
  for (let i = 0; i < 9; i++) deep = path.join(deep, 'a');
  fs.mkdirSync(deep, { recursive: true });
  assert.match(pinnedSccacheReady(c.root).why, /deep/);
  assert.equal(inventory(c.l.dir, { maxDepth: 8 }).over, true);
  assert.equal(inventory(c.l.dir, { maxDepth: 11 }).over, false);
});

test('pinnedSccacheReady (review 12): the program is hashed again only when a name, size, mtime, inode or ctime changed; a program swapped in with its size and mtime put back is still found; a copy changed within the last second is not remembered', { ...posix }, async (t) => {
  const c = placedCopy(t);
  if (!c) return t.skip('no pinned sccache for this platform');
  const fresh = t.mock.method(fs, 'openSync');
  assert.equal(pinnedSccacheReady(c.root).ok, true);
  assert.equal(pinnedSccacheReady(c.root).ok, true);
  const n = fresh.mock.callCount();
  assert.ok(n > 0 && pinnedSccacheReady(c.root).ok && fresh.mock.callCount() > n, 'racily clean: just written, so hashed at every look');
  fresh.mock.restore();
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(pinnedSccacheReady(c.root).ok, true);
  const opens = t.mock.method(fs, 'openSync');
  assert.equal(pinnedSccacheReady(c.root).ok, true);
  assert.equal(pinnedSccacheReady(c.root).ok, true);
  assert.equal(opens.mock.callCount(), 0, 'nothing opened while nothing changed');
  const st = fs.statSync(c.l.exe);
  const evil = c.body.replace('0.20.1', '6.66.6');
  assert.equal(Buffer.byteLength(evil), st.size);
  await new Promise((r) => setTimeout(r, 1100));
  fs.writeFileSync(c.l.exe, evil);
  fs.utimesSync(c.l.exe, st.atime, st.mtime);
  const r = pinnedSccacheReady(c.root);
  assert.equal(r.ok, false, 'same size and mtime, but another ctime: hashed again and refused');
  assert.match(r.why, /not the ones stamped/);
  assert.ok(opens.mock.callCount() > 0);
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

/**
 * A worker swapping `target` for a link (a junction on Windows) to `to` and back as fast as it can while pinnedOps writes in
 * `root/slot/tmp` (making it when missing) for `ms`: how many writes made it and how many were refused.
 */
async function race(t: { after: (f: () => void) => void; diagnostic?: (m: string) => void }, root: string, target: string, to: string, ms: number) {
  const swapper = String.raw`const fs=require('fs');const [t,o,type,stop]=process.argv.slice(1);const r=t+'.real',l=t+'.link';fs.symlinkSync(o,l,type);
for(let i=0;;i++){if(i%64===0&&fs.existsSync(stop))break;try{fs.renameSync(t,r)}catch{continue}try{fs.renameSync(l,t);fs.renameSync(t,l)}catch{}let k=0;for(;;)try{fs.renameSync(r,t);break}catch{try{const s=fs.lstatSync(t);if(s.isSymbolicLink())fs.unlinkSync(t);else fs.rmSync(t,{recursive:true,force:true})}catch{}if(++k>100000)process.exit(9)}}fs.unlinkSync(l)`;
  // the swapper removes what stands at `target` (recursively, a folder the daemon made there): only ever under this test's root
  assert.ok(path.isAbsolute(target) && target.startsWith(root + path.sep), `${target} is under ${root}`);
  const stop = path.join(path.dirname(root), `stop-${path.basename(target)}`);
  const { spawn } = await import('node:child_process');
  const kid = spawn(process.execPath, ['-e', swapper, target, to, linkType, stop], { stdio: 'ignore' });
  t.after(() => kid.kill('SIGKILL'));
  let err = '';
  kid.stderr?.on('data', (d) => (err += String(d)));
  const exited = new Promise((r) => kid.on('exit', (code, sig) => r(`${code ?? sig} ${err.slice(-300)}`.trim())));
  await new Promise((r) => setTimeout(r, 300));
  let wrote = 0;
  let refused = 0;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const tries = Array.from({ length: 6 }, () =>
      pinnedOps(root, path.join(root, 'slot', 'tmp'), { make: true }, [{ op: 'write', name: 'sccache.toml', text: 'x', rename: true }, { op: 'write', name: 'remote-tripped', text: 'y' }]).then(() => wrote++, () => refused++));
    await Promise.all(tries);
  }
  t.diagnostic?.(`wrote ${wrote}, refused ${refused}`);
  fs.writeFileSync(stop, '');
  assert.equal(await exited, '0', 'the swapper ended cleanly');
  return { wrote, refused };
}

test('pinnedOps (w8106 review): a worker swapping the slot folder for a link or a junction in a tight loop never gets a write or a made folder out of the root (all OSes)', async (t) => {
  const base = tmpDir('w8106-race-', t);
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'slot', 'tmp'), { recursive: true });
  fs.mkdirSync(outside);
  const r = await race(t, root, path.join(root, 'slot'), outside, 3000);
  assert.ok(r.wrote > 0, `some writes made it (${JSON.stringify(r)})`);
  assert.deepEqual(fs.readdirSync(outside), [], `no tmp folder made and nothing written outside in ${r.wrote + r.refused} tries`);
});

test('pinnedOps (w8106 review): a worker swapping the temp folder itself for a link or a junction in a tight loop never gets a write out of the root (all OSes)', async (t) => {
  const base = tmpDir('w8106-race-', t);
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'slot', 'tmp'), { recursive: true });
  fs.mkdirSync(outside);
  const r = await race(t, root, path.join(root, 'slot', 'tmp'), outside, 3000);
  assert.ok(r.wrote > 0, `some writes made it (${JSON.stringify(r)})`);
  assert.deepEqual(fs.readdirSync(outside), [], `nothing written outside in ${r.wrote + r.refused} tries`);
});

test('breaker and runner file on every OS (w8106, review 13): a sccache-tmp or a _work that is a link (a junction on Windows) out of the root is left alone, its target untouched', async (t) => {
  const b = breaker(t);
  const port = await reservePort();
  const slotDir = path.join(b.root, 'ffu-slots', 'slot1');
  fs.symlinkSync(b.outside, path.join(slotDir, 'sccache-tmp'), linkType);
  assert.equal(await b.d.dropRemote({ id: 'slot1', at: { port }, checkout: path.join(slotDir, 'ffu'), tmp: path.join(slotDir, 'sccache-tmp') }), false);
  assert.deepEqual(fs.readdirSync(b.outside), []);
  assert.equal(b.logs.filter((l) => /leaves slot1 alone/.test(l)).length, 1, b.logs.join('\n'));
  const w = runners(t);
  fs.writeFileSync(path.join(w.outside, RUNNER_CACHE_FILE), 'FF_SCCACHE=/theirs\n');
  fs.symlinkSync(w.outside, path.join(w.runner, '_work'), linkType);
  await w.files.tick();
  assert.equal(fs.readFileSync(path.join(w.outside, RUNNER_CACHE_FILE), 'utf8'), 'FF_SCCACHE=/theirs\n');
  w.st.on = false;
  await w.files.tick();
  assert.ok(fs.existsSync(path.join(w.outside, RUNNER_CACHE_FILE)), 'not removed through the junction');
  // and a real one is written and removed
  fs.unlinkSync(path.join(w.runner, '_work'));
  w.st.on = true;
  await w.files.tick();
  assert.match(fs.readFileSync(w.file, 'utf8'), /FF_SCCACHE=/);
  w.st.on = false;
  await w.files.tick();
  assert.ok(!fs.existsSync(w.file));
});

test('tree (w8106 review): a link planted in a placed copy (python, rust, uv, gh) is never left out of the comparison: it throws', { ...posix }, (t) => {
  const dir = tmpDir('w8106-tree-', t);
  fs.writeFileSync(path.join(dir, 'python.exe'), 'x');
  assert.deepEqual(Object.keys(tree(dir).files), ['python.exe']);
  fs.mkdirSync(path.join(dir, 'Lib'));
  fs.symlinkSync('/', path.join(dir, 'Lib', 'site-packages'));
  assert.throws(() => tree(dir), /not a regular file/);
});

test('pinnedSccacheReady and inventory (w8106 review 3, all OSes): the copy\'s folder or tools as a link (a junction on Windows) to a good copy elsewhere is refused, never walked', (t) => {
  const c = placedCopy(t);
  if (!c) return t.skip('no pinned sccache for this platform');
  assert.deepEqual(pinnedSccacheReady(c.root), { ok: true, why: 'stamped' });
  const away = path.join(c.root, 'away-copy');
  fs.renameSync(c.l.dir, away);
  fs.symlinkSync(away, c.l.dir, linkType);
  assert.throws(() => inventory(c.l.dir), /link or a junction/);
  const r = pinnedSccacheReady(c.root);
  assert.equal(r.ok, false, r.why);
  assert.match(r.why, /link|junction/);
  fs.unlinkSync(c.l.dir);
  fs.renameSync(away, c.l.dir);
  assert.deepEqual(pinnedSccacheReady(c.root), { ok: true, why: 'stamped' });
  const tools = path.dirname(c.l.dir);
  const awayTools = path.join(c.root, 'away-tools');
  fs.renameSync(tools, awayTools);
  fs.symlinkSync(awayTools, tools, linkType);
  const r2 = pinnedSccacheReady(c.root);
  assert.equal(r2.ok, false, r2.why);
  fs.unlinkSync(tools);
  fs.renameSync(awayTools, tools);
});

test('port registry lock (w8106 review 3): a stale lock that is a link to a file elsewhere is removed, never hard-linked back (its target keeps one link and its bytes); a registry folder that is a link gives no port and writes nothing there', { ...posix }, (t) => {
  const dir = tmpDir('w8106-lock-', t);
  const file = path.join(dir, 'reg', 'ports.json');
  fs.mkdirSync(path.dirname(file));
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'mine');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(victim, old, old);
  fs.symlinkSync(victim, `${file}.lock`);
  assert.equal(typeof portRegistry(file, { lockWaitMs: 2000 }).port('slot:x:slot1'), 'number');
  assert.equal(fs.lstatSync(victim).nlink, 1, 'no hard link to the target was made');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'mine');
  assert.ok(!fs.existsSync(`${file}.lock`));
  // a fresh link (its target's mtime now) is junk too, not a live lock: it is removed and the port given
  fs.utimesSync(victim, new Date(), new Date());
  fs.symlinkSync(victim, `${file}.lock`);
  assert.equal(typeof portRegistry(file, { lockWaitMs: 2000 }).port('slot:x:slot2'), 'number');
  assert.equal(fs.lstatSync(victim).nlink, 1);
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  const linked = path.join(dir, 'linked');
  fs.symlinkSync(outside, linked, 'dir');
  assert.equal(portRegistry(path.join(linked, 'ports.json'), { lockWaitMs: 0 }).port('k'), undefined);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('openRegular (w8106 review 3): a FIFO or a link out swapped in between the look and the open is refused by the open\'s own flags, at once, never read through', { ...posix }, (t) => {
  const dir = tmpDir('w8106-swap-', t);
  const name = path.join(dir, 'f');
  const secret = path.join(dir, 'secret');
  fs.writeFileSync(secret, 'SECRET');
  // a FIFO: without O_NONBLOCK the open would wait for a writer for good (this test would never end)
  fs.writeFileSync(name, 'plain');
  const fifo = quick(() =>
    openRegular(name, undefined, () => {
      fs.unlinkSync(name);
      mkfifo(name);
    }),
  );
  assert.ok('refused' in fifo, JSON.stringify(fifo));
  assert.match(fifo.refused, /FIFO/);
  // a link: without O_NOFOLLOW the open would read the secret
  fs.unlinkSync(name);
  fs.writeFileSync(name, 'plain');
  const link = openRegular(name, undefined, () => {
    fs.unlinkSync(name);
    fs.symlinkSync(secret, name);
  });
  assert.ok('refused' in link, JSON.stringify(link));
  assert.match(link.refused, /became a link/);
  // a regular file swapped in: another file than the one looked at
  fs.unlinkSync(name);
  fs.writeFileSync(name, 'plain');
  const other = openRegular(name, undefined, () => {
    // the old one kept under another name: Linux gives a freed inode to the next file at once (same ino, nothing to tell)
    fs.renameSync(name, `${name}.kept`);
    fs.writeFileSync(name, 'other');
  });
  assert.ok('refused' in other, JSON.stringify(other));
  assert.match(other.refused, /replaced/);
});

test('w8106 review 4: a file named __proto__ in the copy is seen; a folder planted at the port lock costs no port; a pinnedOps that fails says why', async (t) => {
  const dir = tmpDir('w8106-r4-', t);
  fs.writeFileSync(path.join(dir, 'a'), 'a');
  fs.writeFileSync(path.join(dir, '__proto__'), 'x');
  assert.deepEqual(Object.keys(inventory(dir).sizes).sort(), ['__proto__', 'a']);
  assert.deepEqual(Object.keys(tree(dir).files).sort(), ['__proto__', 'a']);
  const file = path.join(dir, 'reg', 'ports.json');
  fs.mkdirSync(`${file}.lock`, { recursive: true });
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(typeof portRegistry(file, { lockWaitMs: 2000 }).port('k'), 'number');
  const slot = path.join(dir, 'slot');
  fs.mkdirSync(path.join(slot, 'name'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'name', 'inside'), '');
  await assert.rejects(pinnedOps(dir, slot, {}, [{ op: 'remove', name: 'name' }]), (e: Error) => /: (EISDIR|EPERM|ENOTEMPTY|EACCES): /.test(e.message) || assert.fail(e.message));
});
