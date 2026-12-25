// w8117: a CI runner's .ff-compile-cache.env names the daemon's own checked sccache (<appDir>/tools/sccache-0.20.1), never the
// worker root's tools/ copy, which a fenced worker on macOS and Linux can swap and restamp; while the own copy is not placed the
// runners get no file at all. The slots keep compileCacheEnv's tools/ pairs.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileCacheEnv, runnerPairs } from '../machine/compileCache.ts';
import { daemonOwnSccache } from '../machine/compileCacheBreaker.ts';
import { RUNNER_CACHE_FILE, RunnerCacheFiles } from '../machine/runnerCacheFile.ts';
import { daemonSccacheLayout, sccacheLayout } from './agentSccache.ts';
import { PINNED_SCCACHE } from './sccachePin.ts';
import type { PinnedTarget } from './uvGhPin.ts';

const tmp = (t: TestContext, prefix: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const pinned = PINNED_SCCACHE.assets[`${process.platform}-${process.arch}` as PinnedTarget];

/** The daemon's own copy as `worker.ts tools` leaves it: the program and its stamp {version, archive, exe}. */
function placeOwn(appDir: string, bytes: string) {
  const l = daemonSccacheLayout(appDir);
  fs.mkdirSync(l.dir, { recursive: true });
  fs.writeFileSync(l.exe, bytes, { mode: 0o755 });
  const exe = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(l.stamp, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: pinned!.sha256, exe })}\n`);
  return l.exe;
}

test('runnerPairs: FF_SCCACHE becomes the own copy; none placed, no pairs; off and nothing pass as they are', async () => {
  const pairs: [string, string][] = [['FF_SCCACHE', '/w/tools/sccache-0.20.1/sccache'], ['FF_COMPILE_CACHE_DIR', '/w/cache'], ['FF_COMPILE_CACHE_GB', '10'], ['FF_COMPILE_CACHE_URL', '']];
  assert.deepEqual(await runnerPairs(pairs, () => '/w/daemon/tools/sccache-0.20.1/sccache'), [['FF_SCCACHE', '/w/daemon/tools/sccache-0.20.1/sccache'], ...pairs.slice(1)]);
  assert.deepEqual(await runnerPairs(pairs, () => undefined), [], 'no own copy: no file for the runners');
  const off: [string, string][] = pairs.map(([k]) => [k, '']);
  let asked = 0;
  assert.deepEqual(await runnerPairs(off, () => (asked++, undefined)), off, 'off clears the file as before');
  assert.deepEqual(await runnerPairs([], () => (asked++, '/x')), []);
  assert.equal(asked, 0, 'the own copy is looked at only while the cache is on');
});

test('a swapped and restamped tools/ program never reaches a runner\'s env file: none while the daemon\'s own copy is missing, then the own copy only', { skip: pinned ? false : `no pinned sccache for ${process.platform}-${process.arch}` }, async (t) => {
  const root = tmp(t, 'w8117-');
  const appDir = path.join(root, 'daemon');
  const tools = sccacheLayout(root).exe;
  // a worker's swap: the program replaced and its whole-tree stamp rewritten, so the slots' check (pinnedSccacheReady) passes it
  const swapReady = () => ({ ok: true, why: '' });
  const runner = path.join(root, 'ffu-runners', 'r1');
  fs.mkdirSync(runner, { recursive: true });
  fs.writeFileSync(path.join(runner, '.runner'), '{}');
  const file = path.join(runner, '_work', RUNNER_CACHE_FILE);
  const lines: string[] = [];
  const own = daemonOwnSccache(appDir, (l) => void lines.push(l), undefined, (exe) => `runners off until ${exe}`);
  const slots = () => compileCacheEnv(root, { url: 'http://h:1' }, process.platform, { ready: swapReady });
  assert.equal(slots().find(([k]) => k === 'FF_SCCACHE')?.[1], tools, 'the slots keep the tools/ copy');
  const files = new RunnerCacheFiles({ platform: process.platform, root, runners: () => [{ root: runner }], env: () => runnerPairs(slots(), own), log: () => {} });

  // a file from before (w7864 named the tools/ copy) is taken away, and none is written while the own copy is not placed
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `FF_SCCACHE=${tools}\n`);
  await files.tick();
  assert.ok(!fs.existsSync(file), 'the tools/ program is no longer named');
  await files.tick();
  assert.ok(!fs.existsSync(file));
  assert.deepEqual(lines, [`runners off until ${daemonSccacheLayout(appDir).exe}`], 'said once');

  const exe = placeOwn(appDir, '#!/bin/sh\necho own\n');
  await files.tick();
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, new RegExp(`^FF_SCCACHE=${exe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.ok(!text.includes(tools), text);
  assert.match(text, /^FF_COMPILE_CACHE_URL=http:\/\/h:1$/m);

  // the own copy changed since its stamp: no longer ready, so the runners lose the file rather than get any other program
  fs.writeFileSync(exe, '#!/bin/sh\necho swapped\n');
  await files.tick();
  assert.ok(!fs.existsSync(file));
  assert.equal(lines.length, 2);
});

test('the daemon writes the runners\' files from runnerPairs with its own copy', () => {
  const src = fs.readFileSync(new URL('../machine/daemon.ts', import.meta.url), 'utf8');
  // w10397: the pairs as before, the port read off the event loop
  assert.match(src, /if \(!this\.runnerCacheSafe\(\)\) return \[\];\s+const pairs = withRunnerFence\(await runnerPairs\(compileEnv\(\), runnerSccache\), process\.platform, FF_LANDLOCK\);/);
  assert.match(src, /return withRunnerPort\(pairs, root, \{ port: \(k\) => runnerPorts\.get\(k\) \}, process\.platform\);/);
  assert.match(src, /const runnerSccache = daemonOwnSccache\(appDirOfConfig\(cfg\),/);
});
