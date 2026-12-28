// w11194: locked folders a CI test left in a runner's _work/_temp held back every closed worker's clone for good.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Borrowers } from './borrowers.ts';
import { neverDelete, type CleanupGuard } from './cleanup.ts';
import { ciRunnerOf, ciTemp } from '../machine/ciTempFolders.ts';
import { clearShut, openShut, settleShut, shutHelper, type ShutFoldersDeps } from '../machine/shutFolders.ts';
import { plantShut, unplant, world } from '../scripts/cleanupTurnsTestKit.ts';

const MIN = 60_000;
const jobLog = (at: number) => `[${new Date(at).toISOString().replace('T', ' ').slice(0, 19)}Z INFO Runner] WRITE LINE: ${new Date(at).toISOString().slice(0, 19)}Z: Running job: check\n`;
const NAME = 'ffu-lothlaptop-3';
const tempOf = (install: string) => path.join(install, 'ffu-runners', NAME, '_work', '_temp');
const busy = (install: string) => [{ pid: 7, ppid: 1, cmd: `${path.join(install, 'ffu-runners', NAME, 'bin', 'Runner.Worker')} spawnclient 1 2` }];

/** Locked as FFU's save test did it: everybody is denied to read it, its own list of rights too. */
function lockAsTheTest(dir: string): boolean {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') execFileSync('icacls', [dir, '/deny', '*S-1-1-0:(R)'], { windowsHide: true, stdio: 'ignore' });
  else fs.chmodSync(dir, 0);
  try {
    fs.readdirSync(dir);
    return false;
  } catch {
    return true;
  }
}

/** A world whose locked folders go first, or a failed test would leave what nothing here can delete. */
function lockable(t: TestContext) {
  const dirs: string[] = [];
  const full: string[] = [];
  t.after(async () => {
    for (const x of full) if (fs.existsSync(x)) unplant(x, 'inner');
    const there = dirs.filter((x) => fs.existsSync(x));
    const d = { root: w.install, tempRoots: there.map((x) => path.dirname(x)), guard: () => undefined, helper: shutHelper(path.join(w.root, 'daemon'), () => {}), log: () => {}, now: w.d.now! };
    await clearShut(there, d);
  });
  const w = world(t, ['a']);
  return { w, full, lock: (dir: string) => (dirs.push(dir), lockAsTheTest(dir)) };
}

const nobody = (inUse: string[] = [], keep: string[] = []): CleanupGuard => ({ keep, inUse, home: path.resolve('/nobody') });
type Ci = Parameters<typeof ciTemp>[0];
const ci = (w: ReturnType<typeof world>, o: Partial<Ci> = {}) => ciTemp({ root: w.install, cleansRoot: true, mode: 'on', stale: 'on', guard: () => nobody(), procs: async () => [], now: w.d.now!, readLog: () => undefined, ...o });

function looks(w: ReturnType<typeof world>, o: Partial<ShutFoldersDeps> = {}) {
  const log: string[] = [];
  const now = w.d.now!;
  const deps: ShutFoldersDeps = {
    root: w.install, tempRoots: [path.join(w.install, 'tmp')], guard: () => undefined, helper: shutHelper(path.join(w.root, 'daemon'), (l) => log.push(l)), log: (l) => log.push(l), now, asked: new Map(),
    ci: ci(w),
    ...o,
  };
  const borrowers = new Borrowers({ roots: () => [w.install] });
  return { log, deps, borrowers, clearShut: (dirs: readonly string[]) => settleShut(dirs, deps, borrowers) };
}

test('w11194: an empty folder a CI test left locked is removed and the clones have their turn; one with something in it holds them back', async (t) => {
  const { w, full, lock } = lockable(t);
  const left = path.join(tempOf(w.install), 'ffu-leak-check.AbC123', 'ffu-save-unreadable-1');
  const empty = [path.join(left, 'world-424242', 'saves', 'locked'), path.join(left, 'world-locked')];
  if (empty.map(lock).includes(false)) return t.skip('this user lists every folder');
  if (process.platform === 'win32') {
    // As before: neither removed nor opened. Elsewhere the right to read is added.
    const before = looks(w, { ci: undefined });
    assert.deepEqual(await before.clearShut(empty), []);
    assert.ok((await before.borrowers.repos()).cut, before.log.join('\n'));
  }
  const l = looks(w);
  const p = await w.pass({ borrowers: l.borrowers, clearShut: l.clearShut });
  assert.deepEqual(empty.map((x) => fs.existsSync(x)), [false, false], l.log.join('\n'));
  assert.equal(p.held, undefined, l.log.join('\n'));
  assert.match(l.log.join('\n'), /removed 2 empty folders that could not be listed/);
  assert.ok(fs.existsSync(path.join(left, 'world-424242', 'saves')), 'only the locked ones');

  const held = path.join(tempOf(w.install), 'held');
  full.push(held);
  assert.ok(plantShut(held, 'inner'));
  const n = looks(w);
  assert.deepEqual(await clearShut([held], n.deps), []);
  assert.match(n.log.join('\n'), /held, which cannot be listed, stays: it is not empty/);
  const { cut, shut } = await n.borrowers.repos();
  assert.deepEqual([!!cut, shut], [true, [held]], 'nothing proves that no clone is in it');
  unplant(held, 'inner');
});

test('w11194: a locked folder in a CI runner stays while its job may use it, on a dry run, with the rule off, and where a guard or a link says so', async (t) => {
  const { w, lock } = lockable(t);
  const temp = tempOf(w.install);
  const dir = path.join(temp, 'x', 'locked');
  if (!lock(dir)) return t.skip('this user lists every folder');
  const own = path.join(temp, '_runner_file_commands', 'locked');
  const other = path.join(w.install, 'work', 'locked');
  lock(own);
  lock(other);
  const linked = path.join(temp, 'linked');
  fs.symlinkSync(path.dirname(other), linked, 'junction');
  const made = Date.now();
  const as = (o: Partial<Ci>): Partial<ShutFoldersDeps> => ({ ci: ci(w, o) });
  const stays: [Partial<ShutFoldersDeps>, RegExp][] = [
    [as({ mode: 'warn' }), /runnerTempMode is warn/],
    [as({ mode: 'off' }), /runnerTempMode is off/],
    [as({ stale: 'dry-run' }), /staleOutput is dry-run/],
    [as({ stale: 'off' }), /staleOutput is off/],
    [as({ procs: () => Promise.reject(new Error('x')) }), /process list could not be read/],
    [as({ procs: async () => busy(w.install) }), /job start time could not be read/],
    [as({ procs: async () => busy(w.install), readLog: () => jobLog(made - 5 * MIN) }), /changed too lately/],
    [as({ cleansRoot: false }), /only the daemon that cleans this install/],
  ];
  for (const [o, why] of stays) {
    const l = looks(w, o);
    assert.deepEqual(await clearShut([dir], l.deps), []);
    assert.match(l.log.join('\n'), why);
  }
  const l = looks(w);
  assert.deepEqual(await clearShut([dir], { ...l.deps, ...as({ guard: () => nobody([], [temp]) }) }), []);
  assert.deepEqual(await openShut([dir], { ...l.deps, guard: () => 'in use' }), [], "no right is added by a runner's own guard");
  assert.deepEqual(await clearShut([dir], { ...l.deps, now: () => made - 2 * 60 * MIN }), []);
  assert.match(l.log.join('\n'), /dated in the future/);
  assert.deepEqual(await clearShut([dir], { ...l.deps, now: Date.now }), [], 'changed within the hour');
  assert.deepEqual(await clearShut([own, other, path.join(linked, 'locked')], l.deps), []);
  for (const x of [dir, own, other]) assert.ok(fs.existsSync(x), x);
  assert.deepEqual(await clearShut([dir], { ...l.deps, ...as({ procs: async () => busy(w.install), readLog: () => jobLog(made + 30 * MIN) }) }), [dir], 'older than the job running now');
  // This account may do no more to them than ask that they go when empty.
  assert.deepEqual(await clearShut([own, other], { ...l.deps, tempRoots: [path.dirname(own), path.dirname(other)] }), [own, other]);
});

test("w11194: a runner's _temp that is Git Bash's /tmp is no agent's folder, and every other guard on it holds", () => {
  const root = path.resolve('/ffw-w11194');
  const temp = tempOf(root);
  const dir = path.join(temp, 'x', 'locked');
  const guard = nobody;
  const why = (d: string, g: CleanupGuard, bash?: string) => ciTemp({ root, cleansRoot: true, mode: 'on', stale: 'on', guard: () => g, procs: async () => [], bashTmp: bash })!.guard(d);
  assert.match(neverDelete(dir, guard([temp])) ?? '', /in use by a running agent/);
  assert.equal(why(dir, guard([temp]), temp), undefined);
  assert.match(why(dir, guard([temp])) ?? '', /in use/, 'not told that it is bash');
  assert.match(why(dir, guard([temp, path.join(temp, 'x')]), temp) ?? '', /in use/);
  assert.match(why(dir, guard([temp], [temp]), temp) ?? '', /kept/);
  assert.match(why(temp, guard([temp]), temp) ?? '', /in use/, 'the folder itself stays');
  const session = path.join(root, 'tmp', 'ffa-1');
  assert.match(why(path.join(session, 'locked'), guard([session]), session) ?? '', /in use/);
  assert.equal(ciRunnerOf(dir, root), path.join(root, 'ffu-runners', NAME));
  for (const x of [temp, path.join(temp, '_github_home', 'x'), path.join(root, 'ffu-runners', NAME, '_work', 'ffu', '_temp', 'x'), path.join(root, 'other', NAME, '_work', '_temp', 'x'), path.join(path.dirname(root), 'x')]) assert.equal(ciRunnerOf(x, root), undefined, x);
});

test("w11194: the daemon gives the look its own switches, and a project's daemon removes nothing of the runners", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  const ci = /ci: ciTemp\(\{(.*)\}\) \};/.exec(src)?.[1] ?? '';
  assert.ok(src.includes('guard: (dir) => neverDelete(dir, this.cleanupGuard()), helper: shutHelper('), 'the right to read is added by the plain guard');
  for (const x of ['cleansRoot: this.cleansRoot()', 'mode: runnerFirstSettings(this.cfg).runnerTempMode', 'stale: staleOutputSettings(this.cleanupSettings.staleOutput).mode', 'bashTmp: this.bashTmp', 'procs: () => this.procs()']) assert.ok(ci.includes(x), x);
});
