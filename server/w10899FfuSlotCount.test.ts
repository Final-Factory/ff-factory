import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deps, git, world } from './ffuSlotsTestKit.ts';
import { dropRetiredSlots, ffuSlotCountFile, ffuSlotMain, liveFfuSlotMax, readSlotState, realFfuSlotDeps, releaseSlot, slotCheckout, slotDir, slotsReport, sweepSlots, takeSlot, writeFfuSlotCount, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { FfuSlotAutoSweep, retiringSlotsOf } from '../machine/ffuSlotAutoSweep.ts';
import { LOTH, twoComputers, until } from './orchestratorsTestKit.ts';
import { ffuSlotCountArg, ffuSlotCountLine, limitFfuReport } from '../shared/ffuSlotCount.ts';
import { ffuSlotsFullOf, ffuSlotsToTake } from '../shared/capacity.ts';
import type { FfuSlotsReport, FfuSlotView } from '../shared/types.ts';

/** w10899: the ffu build slot count of a computer, a live setting: the slots themselves, the count's file, the report and the tool. */

const LIVE = ['a', 'b', 'c', 'd'];
/** Session `s` at count `max`; every session of LIVE runs. */
const as = (root: string, s: string, max: number) => deps(root, s, { live: LIVE, max });
/** The daemon's own sweep at count `max`: no session, and the whole process list (`procs`). */
function sweep(root: string, max: number, extra: Partial<FfuSlotDeps> = {}) {
  const d = Object.assign(as(root, '', max), { procs: () => [] }, extra);
  sweepSlots(d);
  return d;
}
const ids = (root: string) => readSlotState(root).slots.map((s) => s.id);
const take = (w: { root: string; remote: string }, s: string, max: number) => takeSlot(as(w.root, s, max), { remote: w.remote });
/** Four sessions hold slot1..slot4. */
function four(t: Parameters<typeof world>[0]) {
  const w = world(t);
  assert.deepEqual(LIVE.map((s) => take(w, s, 4)), ['slot1', 'slot2', 'slot3', 'slot4']);
  return w;
}

test('w10899: lowered with free slots: those above the count go, their folders deleted; the held ones stay, and no take gets more', async (t) => {
  const w = four(t);
  const { root } = w;
  releaseSlot(as(root, 'c', 4), {});
  releaseSlot(as(root, 'd', 4), {});
  assert.throws(() => take(w, 'c', 2), /all 2 ffu slots are held/, 'a free slot above the count is not handed out before the sweep either');
  const d = sweep(root, 2);
  assert.deepEqual(ids(root), ['slot1', 'slot2'], d.said.join(''));
  assert.ok(!fs.existsSync(slotDir(root, 'slot3')) && !fs.existsSync(slotDir(root, 'slot4')));
  const { gone, failed } = await dropRetiredSlots(root);
  assert.deepEqual([gone.length, failed], [2, []]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'ffu-sandboxes', 'retired')), []);
  assert.throws(() => take(w, 'c', 2), /all 2 ffu slots are held/);
  assert.ok(fs.existsSync(slotCheckout(root, 'slot1')) && fs.existsSync(slotCheckout(root, 'slot2')));
});

test('w10899: lowered with a held slot above the count: its holder keeps it and finishes, it uses up one of the count, and it goes once released', (t) => {
  const w = four(t);
  const { root } = w;
  for (const s of ['a', 'b', 'c']) releaseSlot(as(root, s, 4), {});
  sweep(root, 2);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot4']);
  assert.equal(take(w, 'd', 2), 'slot4', 'its own slot is still its own');
  assert.ok(['slot1', 'slot2'].includes(take(w, 'a', 2)));
  assert.throws(() => take(w, 'b', 2), /held/, 'slot4 and one more are held: the count of 2 is used up, though a slot is free');
  releaseSlot(as(root, 'd', 2), {});
  sweep(root, 2);
  assert.deepEqual(ids(root), ['slot1', 'slot2']);
  assert.ok(['slot1', 'slot2'].includes(take(w, 'b', 2)), 'and its place is another worker\'s now');
});

test('w10899: raised again, the slots come back by themselves at the next take', (t) => {
  const w = four(t);
  const { root } = w;
  for (const s of ['c', 'd']) releaseSlot(as(root, s, 4), {});
  sweep(root, 2);
  assert.deepEqual(ids(root), ['slot1', 'slot2']);
  assert.deepEqual(['c', 'd'].map((s) => take(w, s, 4)), ['slot3', 'slot4']);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot4'), 'Cargo.toml')));
});

test('w10899: a slot is removed only with its unsaved work kept: changes, a local branch and a stash end on rescue branches in the shared clone', (t) => {
  const w = four(t);
  const { root } = w;
  const wt = slotCheckout(root, 'slot4');
  git(['config', 'user.email', 't@example.com'], wt);
  git(['config', 'user.name', 't'], wt);
  const commit = (branch: string) => {
    git(['checkout', '-q', '-b', branch, 'origin/main'], wt);
    fs.writeFileSync(path.join(wt, `${branch}.rs`), branch);
    git(['add', '.'], wt);
    git(['commit', '-qm', branch], wt);
    return git(['rev-parse', 'HEAD'], wt);
  };
  const local = commit('only-here');
  git(['checkout', '-q', '-b', 'other', 'origin/main'], wt);
  fs.writeFileSync(path.join(wt, 'Cargo.toml'), 'stashed');
  git(['stash'], wt);
  const stash = git(['rev-parse', 'refs/stash'], wt);
  releaseSlot(as(root, 'd', 4), {});
  fs.writeFileSync(path.join(wt, 'late.rs'), 'written after the release');
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const d = sweep(root, 3);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3'], d.said.join(''));
  const heads = git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], repo).split('\n');
  assert.ok(git(['branch', '--contains', local], repo).includes('rescue/') || heads.some((h) => h.endsWith(local)), heads.join('\n'));
  assert.ok(heads.some((h) => h.endsWith(stash)), heads.join('\n'));
  assert.ok(heads.some((h) => git(['ls-tree', '--name-only', h.split(' ')[1]!], repo).split('\n').includes('late.rs')), heads.join('\n'));
});

test('w10899: a slot whose work cannot be saved, or whose use is not known, stays whole and is said', (t) => {
  const w = four(t);
  const { root } = w;
  releaseSlot(as(root, 'd', 4), {});
  const unread = sweep(root, 3, { procs: () => undefined });
  assert.equal(ids(root).length, 4, 'the process list cannot be read');
  assert.match(unread.said.join(''), /not retired yet slot4: /);
  fs.renameSync(path.join(slotCheckout(root, 'slot4'), '.git'), path.join(slotDir(root, 'slot4'), 'git-aside'));
  const d = sweep(root, 3);
  assert.equal(ids(root).length, 4);
  assert.match(d.said.join(''), /not retired yet slot4: /);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot4'), 'Cargo.toml')));
  assert.throws(() => take(w, 'd', 3), /held/, 'and no take gets it meanwhile');
});

test('w10899: the delete takes only folders a sweep retired, and follows no link', async (t) => {
  const { root } = world(t);
  const base = path.join(root, 'ffu-sandboxes', 'retired');
  const kept = path.join(root, 'kept');
  for (const p of [path.join(base, 'slot3-123'), path.join(base, 'mine'), kept]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(kept, 'f'), 'x');
  fs.symlinkSync(kept, path.join(base, 'slot4-123'), 'junction');
  assert.deepEqual(await dropRetiredSlots(root), { gone: ['slot3-123'], failed: [] });
  assert.ok(fs.existsSync(path.join(base, 'mine')) && fs.existsSync(path.join(kept, 'f')));
  fs.mkdirSync(path.join(base, 'slot3-124'));
  const r = await dropRetiredSlots(root, async () => Promise.reject(new Error('EBUSY')));
  assert.deepEqual(r, { gone: [], failed: ['slot3-124: EBUSY'] });
  fs.rmSync(base, { recursive: true });
  fs.mkdirSync(path.join(kept, 'slot1-1'));
  fs.symlinkSync(kept, base, 'junction');
  assert.deepEqual(await dropRetiredSlots(root), { gone: [], failed: [] });
  assert.ok(fs.existsSync(path.join(kept, 'slot1-1')));
});

test('w10899: the count is kept in a file: a restart, and an agent started before it, use it; none or a broken one is the default', (t) => {
  const { root } = world(t);
  assert.equal(liveFfuSlotMax(root), 4);
  assert.equal(liveFfuSlotMax(root, { FF_FFU_SLOTS_MAX: '3' }), 3);
  writeFfuSlotCount(root, 2);
  assert.equal(liveFfuSlotMax(root, { FF_FFU_SLOTS_MAX: '4' }), 2, 'the file wins over what the agent was started with');
  const running = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: 'a', FF_FFU_SLOTS_MAX: '4' });
  assert.equal(running.max, 2);
  writeFfuSlotCount(root, 3);
  assert.equal(running.readMax!(), 3, 'a waiting take reads it again');
  for (const bad of ['', '{"count":0}', '{"count":9}', '{"count":"2"}']) {
    fs.writeFileSync(ffuSlotCountFile(root), bad);
    assert.equal(liveFfuSlotMax(root), 4, bad);
  }
});

test('w10899: ffu-slot list shows the count and marks what is above it', (t) => {
  const w = four(t);
  const { root } = w;
  releaseSlot(as(root, 'd', 4), {});
  const d = as(root, 'a', 2);
  assert.equal(ffuSlotMain(['list'], d), 0);
  const out = d.out.join('');
  assert.match(out, /^count\t2\t/m);
  assert.match(out, /^slot3\t.*above this computer's count of 2: removed once its holder is done/m);
  assert.match(out, /^slot4\t.*released, and above this computer's count of 2/m);
  const r = slotsReport(d);
  assert.deepEqual([r.max, r.slots.map((s) => !!s.over), r.slots.some((s) => s.free)], [2, [false, false, true, true], false]);
});

const view = (n: number, holder?: string, extra: Partial<FfuSlotView> = {}): FfuSlotView => ({ id: `slot${n}`, free: !holder, stale: false, why: holder ? `held by ${holder}` : 'released', ...(holder ? { holder, holderIs: 'live' as const } : {}), ...extra });
const report = (max: number, slots: FfuSlotView[]): FfuSlotsReport => ({ at: new Date().toISOString(), max, slots });

test('w10899: the daemon sweeps for a released slot above the count, says once why one stays, and only says in warn mode', async () => {
  const r = limitFfuReport(report(4, [view(1, 'a'), view(2), view(3, 'c'), view(4)]), 2);
  assert.deepEqual(retiringSlotsOf(r).map((s) => s.id), ['slot4']);
  const logs: string[] = [];
  let out = 'ffu-slot: not retired yet slot4: a build runs there\n';
  const rig = (mode: 'on' | 'warn') => new FfuSlotAutoSweep({ mode: () => mode, sweep: async () => ({ ok: true, out }), log: (s) => void logs.push(s) });
  const on = rig('on');
  assert.deepEqual([await on.onReport(r), await on.onReport(r)], [[], []]);
  assert.equal(logs.filter((l) => /not retired yet slot4/.test(l)).length, 1, logs.join('\n'));
  out = 'ffu-slot: retired slot4: above this computer\'s count of 2\n';
  assert.deepEqual(await on.onReport(r), ['slot4']);
  logs.length = 0;
  const warn = rig('warn');
  await warn.onReport(r);
  await warn.onReport(r);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /would remove slot4/);
});

test('w10899: placement counts by the limited report, also one from a daemon that does not know the setting', () => {
  const raw = report(4, [view(1, 'a'), view(2), view(3), view(4)]);
  const two = limitFfuReport(raw, 2);
  assert.equal(ffuSlotsToTake(raw), 3);
  assert.equal(ffuSlotsToTake(two), 1);
  assert.deepEqual(limitFfuReport(two, 2), two, 'the same again changes nothing');
  assert.equal(ffuSlotsToTake(limitFfuReport(report(4, [view(1), view(2), view(3, 'c'), view(4, 'd')]), 2)), 0, 'two held above the count use it up');
  assert.ok(ffuSlotsFullOf(limitFfuReport(report(4, [view(1), view(2), view(3, 'c'), view(4, 'd')]), 2)));
  assert.deepEqual(limitFfuReport(raw, 4), raw, 'the default changes nothing');
});

test('w10899: the read-back names the count set and the count in use, and says when they differ', () => {
  const e = { count: 2, why: 'its disk is small', by: "Lothsahn's orchestrator", at: '2026-12-24T08:00:00.000Z' };
  const old = limitFfuReport(report(4, [view(1), view(2), view(3, 'c'), view(4)]), 2);
  const line = ffuSlotCountLine({ online: true, ffuSlotCount: e }, old);
  assert.match(line, /2 set by Lothsahn's orchestrator .*its disk is small; in use there: 4 .*DIFFERS: .*older than this setting/);
  assert.match(line, /slot3 above the count still held: removed when done; slot4 above the count released/);
  assert.doesNotMatch(ffuSlotCountLine({ online: true, ffuSlotCount: e }, limitFfuReport(report(2, [view(1), view(2)]), 2)), /DIFFERS|above/);
  assert.match(ffuSlotCountLine({ online: false }, undefined), /4 \(default\); in use there: not known \(its daemon is offline\)/);
  for (const bad of [0, 5, 1.5, 'on', 'two', '']) assert.throws(() => ffuSlotCountArg(bad), new RegExp('.'), String(bad));
});

test('w10899: machine_settings ffuBuildSlots: any computer, needs why, refuses nonsense, reaches the running daemon and one that was offline, default undoes', async (t) => {
  const env = await twoComputers(t);
  const orch = env.chat(LOTH).info;
  const call = (args: Record<string, unknown>) => env.call(orch, 'machine_settings', args);
  const root = env.pc.repos.root;
  const daemon = env.pc.daemon as unknown as { cfg: { root?: string }; ws?: { terminate(): void } };
  daemon.cfg.root = root; // the stand-in's slots live in its own folder
  assert.match((await call({ machine: 'pc' })).text, /FFU build slots .*4 \(default\)/);
  for (const bad of [{ value: 2 }, { value: 0, why: 'x' }, { value: 5, why: 'x' }, { value: 'on', why: 'x' }]) assert.equal((await call({ machine: 'pc', setting: 'ffuBuildSlots', ...bad })).isError, true, JSON.stringify(bad));
  assert.equal((await call({ machine: 'pc', setting: 'noGpuWork', value: 2, why: 'x' })).isError, true);
  const set = await call({ machine: 'pc', setting: 'ffuBuildSlots', value: 2, why: 'its disk is small' });
  assert.ok(!set.isError, set.text);
  assert.match(set.text, /2 set by Lothsahn's orchestrator/);
  assert.deepEqual([env.store.machines.get('pc')!.ffuSlotCount!.count, env.store.machines.get('beast')!.ffuSlotCount], [2, undefined]);
  assert.match((await env.call(orch, 'list_machines', {})).text, /FFU build slots .*2 set by/);
  await until('the running daemon to keep the count', () => liveFfuSlotMax(root) === 2);
  daemon.ws!.terminate();
  await until('pc offline', () => !env.machines.isOnline('pc'));
  const off = await call({ machine: 'pc', setting: 'ffuBuildSlots', value: 3, why: 'while it is offline' });
  assert.ok(!off.isError, off.text);
  assert.match(off.text, /its daemon is offline/);
  assert.equal(liveFfuSlotMax(root), 2, 'it cannot hear it yet');
  await until('the daemon to link again and take the count', () => liveFfuSlotMax(root) === 3, 30_000);
  const undo = await call({ machine: 'pc', setting: 'ffuBuildSlots', value: 'default', why: 'done' });
  assert.ok(!undo.isError, undo.text);
  assert.equal(env.store.machines.get('pc')!.ffuSlotCount, undefined);
  await until('the default there too', () => liveFfuSlotMax(root) === 4);
});

test('w10337: a git repository anywhere in a slot but its checkout and cargo home keeps the slot until it is gone', (t) => {
  const { root } = four(t);
  releaseSlot(as(root, 'd', 4), {});
  const dir = slotDir(root, 'slot4');
  const places = [path.join(dir, 'target', 'compat-base', 'wt'), path.join(dir, 'target.gone-5', 'wt'), path.join(dir, 'target-x'), path.join(slotCheckout(root, 'slot4'), 'target', 'wt'), path.join(dir, 'scratch', 'wt')];
  git(['init', '-q', '--bare', path.join(dir, 'cargo', 'git', 'db', 'x')]);
  for (const [i, repo] of places.entries()) {
    fs.mkdirSync(repo, { recursive: true });
    if (i === 1) git(['init', '-q', '--bare'], repo);
    else git(['init', '-q'], repo);
    const d = sweep(root, 3);
    assert.match(d.said.join(''), /not retired yet slot4: there is a git repository in it/, repo);
    assert.ok(fs.existsSync(repo) && ids(root).includes('slot4'), repo);
    fs.rmSync(repo, { recursive: true });
  }
  if (process.platform === 'linux') {
    const odd = Buffer.concat([Buffer.from(path.join(dir, 'target', 'x')), Buffer.from([0xff])]); // no UTF-8: a repo in it is not seen
    fs.mkdirSync(odd, { recursive: true });
    assert.match(sweep(root, 3).said.join(''), /not retired yet slot4: .* could not be searched/);
    fs.rmdirSync(odd);
  }
  const d = sweep(root, 3);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3'], d.said.join(''));
});
