import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeWithGit, planFolders, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import type { ProcLite } from './installLeftovers.ts';
import { removeFolders } from '../machine/leftovers.ts';

/**
 * w8691 (lothsahn, 2026-12-06: "Prune only stale build parts; delete the whole workspace only when critical."): ff-leftovers
 * lists an idle FFU runner's job folder DELETE only while free space is below the pool's critical line (diskCriticalGB,
 * CleanupFacts.criticalFreeGB). Above it the row is KEEP and names the stale-unit prune (rule ffu-runner-target). Before,
 * it was DELETE after 15 min idle whatever the disk, and a clean-up worker on Linux or macOS could wipe the warm workspace.
 */
const NOW = Date.UTC(2026, 11, 6, 20, 0, 0);
const HOUR = 3600_000;
const GB = 2 ** 30;

function world(t: { after(fn: () => void): void }, criticalFreeGB?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w8691-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const facts: CleanupFacts = { at: new Date(NOW + 1000).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date().toISOString(), ...(criticalFreeGB === undefined ? {} : { criticalFreeGB }) };
  for (const rel of ['ffu-runners/r1/_work/ffu/ffu/target/debug/big.rlib', 'ffu-runners/r1/_work/_temp/x.sh', 'ffu-runners/r1/bin/Runner.Listener']) {
    const file = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    const at = (NOW - 7 * HOUR) / 1000;
    for (let p = file; p.length > root.length; p = path.dirname(p)) fs.utimesSync(p, at, at);
  }
  return { root, facts, job: path.join(root, 'ffu-runners', 'r1', '_work', 'ffu') };
}

const idleLog = `[${new Date(NOW - HOUR).toISOString().slice(0, 19).replace('T', ' ')}Z INFO JobDispatcher] WRITE LINE: x: Listening for Jobs\n`;
function ctx(root: string, free: number | undefined | 'real', platform: NodeJS.Platform = 'linux'): SlotContext {
  const procs: ProcLite[] = [{ pid: 100, ppid: 1, cmd: `${path.join(root, 'ffu-runners', 'r1', 'bin', 'Runner.Listener')} run` }];
  return { host: 'test', alive: () => false, procs: procs.map((p) => p.cmd), procList: procs, runnerLog: () => idleLog, platform, ...(free === 'real' ? {} : { freeBytes: async () => free }) };
}

test('w8691: above the critical line an idle runner\'s job folder is KEEP and the row names the stale-unit prune', async (t) => {
  const { root, facts, job } = world(t, 10);
  const c = ctx(root, 40 * GB);
  const r = await judgeWithGit(job, facts, NOW, c);
  assert.equal(r.kind, 'ffu-runner-work');
  assert.equal(r.verdict, 'keep', r.why);
  assert.match(r.why, /not shown critically low \(40\.0 GB free, not below the critical line \(10 GB\)\)/);
  assert.match(r.why, /rule ffu-runner-target prunes the stale units of its cargo targets \(those no workspace build of the last 1 h uses/);
  assert.match(r.why, /mcp__machine__machine_cleanup/);
  assert.equal((await judgeWithGit(path.join(job, 'ffu', 'target'), facts, NOW, c)).verdict, 'keep', 'a path inside it stays as the folder does');
  assert.equal((await judgeWithGit(path.join(root, 'ffu-runners', 'r1', '_work', '_temp'), facts, NOW, c)).verdict, 'keep');
  const plan = (await planFolders(facts, { now: NOW, slots: c, sizes: 'none', localWork: async () => undefined }));
  assert.deepEqual(plan.filter((x) => x.kind === 'ffu-runner-work' && x.verdict === 'delete'), [], 'folders lists none of them to delete');
  assert.equal((await judgeWithGit(job, facts, NOW, ctx(root, 10 * GB))).verdict, 'keep', 'exactly at the line is not below it');
});

test('w8691: below the critical line the idle job folder is DELETE, as before', async (t) => {
  const { root, facts, job } = world(t, 10);
  const c = ctx(root, 9.5 * GB);
  const r = await judgeWithGit(job, facts, NOW, c);
  assert.equal(r.verdict, 'delete', r.why);
  assert.match(r.why, /the disk is critically low \(9\.5 GB free, below the critical line of 10 GB\)/);
  assert.equal((await judgeWithGit(path.join(job, 'ffu', 'target'), facts, NOW, c)).verdict, 'delete');
  const plan = (await planFolders(facts, { now: NOW, slots: c, sizes: 'none', localWork: async () => undefined }));
  assert.ok(plan.some((x) => x.path === job && x.verdict === 'delete'), 'folders lists it');
  const win = await judgeWithGit(job, facts, NOW, ctx(root, 9.5 * GB, 'win32'));
  assert.equal(win.verdict, 'delete');
  assert.match(win.why, /A fenced worker cannot delete it on Windows/);
});

test('w8691: an unknown critical line or unreadable free space keeps the job folder', async (t) => {
  const none = world(t);
  const a = await judgeWithGit(none.job, none.facts, NOW, ctx(none.root, 1));
  assert.equal(a.verdict, 'keep', a.why);
  assert.match(a.why, /critical line \(disk_critical_gb\) is not known here/);
  const w = world(t, 10);
  const b = await judgeWithGit(w.job, w.facts, NOW, ctx(w.root, undefined));
  assert.equal(b.verdict, 'keep', b.why);
  assert.match(b.why, /free space could not be read/);
  const thrown = await judgeWithGit(w.job, w.facts, NOW, { ...ctx(w.root, 1), freeBytes: async () => { throw new Error('statfs'); } });
  assert.equal(thrown.verdict, 'keep');
});

test('w8691: with no reader given, free space is read from the folder\'s own volume', async (t) => {
  const huge = world(t, 1e9);
  assert.equal((await judgeWithGit(huge.job, huge.facts, NOW, ctx(huge.root, 'real'))).verdict, 'delete', 'no disk has 1e9 GB free');
  const zero = world(t, 0);
  assert.equal((await judgeWithGit(zero.job, zero.facts, NOW, ctx(zero.root, 'real'))).verdict, 'keep', 'free space is never below 0');
});

test('w8691: ff-leftovers remove refuses the job folder above the critical line and takes it below', async (t) => {
  const { root, facts, job } = world(t, 10);
  const out: string[] = [];
  const run = (free: number) => removeFolders([job], facts, NOW, (s) => void out.push(s), async () => ctx(root, free), new Map(), { log: path.join(root, 'removed.jsonl'), cwd: root });
  assert.equal(await run(40 * GB), 1);
  assert.ok(fs.existsSync(path.join(job, 'ffu', 'target', 'debug', 'big.rlib')), 'the warm workspace stays');
  assert.match(out.join(''), /KEEP .*\n.*not shown critically low/);
  assert.equal(await run(9 * GB), 0, out.join(''));
  assert.ok(!fs.existsSync(job), 'below the line it goes');
});
