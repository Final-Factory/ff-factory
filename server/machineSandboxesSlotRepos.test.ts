import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Store } from './store.ts';
import { SessionManager, midTurnRefusal, othersMidTurn, type SessionHandle, type SessionSink } from './sessions.ts';
import { Agents } from './agents.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { Identity } from './identity.ts';
import { MachineManager, limitOptions, machineForPath, mergeSandboxes, parseSandboxRef, poolSettingsOf } from './machines.ts';
import { daemonConfig } from './machineDeploy.ts';
import { describeCleanupItems } from './cleanup.ts';
import { Daemon, type Probes } from '../machine/daemon.ts';
import { UnitySlots } from '../machine/unitySlots.ts';
import type { BenchTicket } from '../machine/benchQueue.ts';
import { EDITOR_TICKET_RETRY_MS, SandboxPool, type PoolOptions, deletable, idleSandboxEditors, lfsDedup, lfsDedupWords, lfsTimes, restoreLfsTimes, librarySource, treeBytes, type PoolDeps, type SandboxEditor } from '../machine/sandboxes.ts';
import { DISK_CRITICAL_GB_DEFAULT, DISK_WARN_GB_DEFAULT } from '../shared/types.ts';
import { copyTree, removeTree, run } from './proc.ts';
import { withBaseRepoLock } from './sandboxes.ts';
import { readGitStatus } from './gitStatus.ts';
import { borrowsFrom, configText, finishConversion, gitPathForm, isSlotRepo, isWorktree, keptStashPrefix, worktreeRecordOf } from '../machine/slotRepo.ts';
import { testRepos } from './testMachine.ts';
import type { Config } from './config.ts';
import type { GitStatus, ImageInput, PermissionMode, SandboxPoolSettings, SessionInfo, WorkItem } from '../shared/types.ts';
import { pairRoom, warmText } from '../shared/capacity.ts';
import {
  GB,
  until,
  repos,
  deps,
  SETTINGS,
  pool,
  ready,
  clockSkew,
  fakeTicket,
  FakeAgent,
  PROBES,
  twoSandboxes,
  fillCaches,
} from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): slot repos (machine/slotRepo.ts), a sandbox that borrows the clone's
 * objects instead of being its worktree, and the conversion either way. Split out of machineSandboxesTrim.test.ts (w7156):
 * its tests run one after another, and at 162 s on Windows CI it was the Windows job's longest file. Helpers in
 * machineSandboxesTestKit.ts.
 */

// ---------------------------------------------------------------- w5614: slot repos (machine/slotRepo.ts)

test('w5614: while the store lock holds, a new sandbox is a slot repo even with slot_repos unset; an explicit setting still wins', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let locked = true;
  const { p } = pool(r, { storeLocked: () => locked });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  assert.ok(isSlotRepo(path.join(r.sbRoot, 'sb1')), 'locked: a worktree would need the store writable');
  locked = false;
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  assert.ok(!isSlotRepo(path.join(r.sbRoot, 'sb2')), 'unlocked and unset: a worktree, as before');
});

test('w5614: slot repos: a new sandbox is its own repo that borrows the clone\'s objects; its commits write nothing into the clone; a switch to a branch another sandbox holds is refused; a delete keeps its branches in the clone', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r, { settings: { slotRepos: 'new' } });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  assert.ok(isSlotRepo(dir), 'its .git is a folder with objects/info/alternates');
  assert.ok(borrowsFrom(dir, path.join(r.main, '.git')), 'it borrows the main clone\'s objects');
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'game\n', 'checked out');
  assert.equal(r.git(dir, 'status', '--porcelain'), '');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.equal(r.git(dir, 'rev-parse', 'HEAD'), r.git(r.main, 'rev-parse', 'origin/master'), 'at its base');
  assert.ok(r.git(dir, 'rev-parse', '--verify', 'origin/master'), "origin's refs came along");
  assert.doesNotMatch(r.git(r.main, 'worktree', 'list'), /sb1/, 'no worktree of the clone');
  assert.equal(r.git(r.main, 'config', '--get', 'gc.pruneExpire'), 'never', 'the clone keeps what slots borrow');
  assert.equal(r.git(dir, 'count-objects'), '0 objects, 0 kilobytes', 'nothing copied');

  // A commit: the clone gets no branch, no ref and no object.
  const before = r.git(r.main, 'count-objects', '-v');
  fs.writeFileSync(path.join(dir, 'work.txt'), 'w');
  r.git(dir, 'add', 'work.txt');
  r.git(dir, 'commit', '-q', '-m', 'slot work');
  const mine = r.git(dir, 'rev-parse', 'HEAD');
  assert.equal(r.git(r.main, 'count-objects', '-v'), before, 'no object written into the clone');
  assert.equal(r.git(r.main, 'branch', '--list', 'sandbox/sb1'), '', 'no branch in the clone');

  // Git no longer refuses a branch another sandbox holds: the pool does.
  await p.create({ id: 'sb2', branch: 'feature/x', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  await assert.rejects(p.switch('sb2', 'sandbox/sb1'), /branch sandbox\/sb1 is checked out in sandbox sb1/);
  await assert.rejects(p.create({ id: 'sb3', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false }), /checked out in sandbox sb1|max_sandboxes/);

  // Its stash (w5692's review): two entries, the older with an untracked file, the newer a tracked edit.
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'untracked');
  r.git(dir, 'stash', 'push', '-u', '-q', '-m', 'older');
  fs.writeFileSync(path.join(dir, 'work.txt'), 'edited');
  r.git(dir, 'stash', 'push', '-q', '-m', 'newer');
  const stashes = r.git(dir, 'stash', 'list', '--format=%H').split('\n').map((l) => l.trim());
  assert.equal(stashes.length, 2);

  // A delete keeps its unpushed commit: in the clone, under refs/sandbox-kept/sb1/ and as the branch (new there).
  await p.remove('sb1');
  // and its stash, newest first, with what each entry held (a worktree's refs/stash lived in the clone and outlived it).
  assert.equal(r.git(r.main, 'rev-parse', `${keptStashPrefix('sb1')}0`), stashes[0]);
  assert.equal(r.git(r.main, 'rev-parse', `${keptStashPrefix('sb1')}1`), stashes[1]);
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}0:work.txt`), 'edited');
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}1^3:loose.txt`), 'untracked', 'the untracked file came with it');
  assert.equal(fs.existsSync(dir), false, 'the folder is gone');
  assert.equal(r.git(r.main, 'rev-parse', 'refs/sandbox-kept/sb1/sandbox/sb1'), mine);
  assert.equal(r.git(r.main, 'rev-parse', 'refs/heads/sandbox/sb1'), mine);
  // A worker placed again in another sandbox finds its branch there, from the clone, as with worktrees.
  const sw = await p.switch('sb2', 'sandbox/sb1');
  assert.match(sw.notes.join('; '), /took sandbox\/sb1 from the main clone/);
  assert.equal(r.git(path.join(r.sbRoot, 'sb2'), 'rev-parse', 'HEAD'), mine);
  await p.remove('sb2');
});

test('w5614: slot repos "all": a free, idle worktree sandbox becomes a slot repo in place, its files, index and branch kept; one with an agent in it waits', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  const { p, events } = pool(r, { liveAgents: () => live });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(dir, 'staged.txt'), 's');
  r.git(dir, 'add', 'staged.txt');
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'u');
  const status = r.git(dir, 'status', '--porcelain');
  const head = r.git(dir, 'rev-parse', 'HEAD');
  assert.ok(isWorktree(dir));

  p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
  await p.tick();
  assert.ok(isWorktree(dir), 'an agent is live there: left as it is');
  live = 0;
  // The tick that sees it free trims its Library caches first (trimReleased, 'cleanup'); the conversion waits for that.
  await p.tick();
  await ready(p, 'sb1');
  (p as unknown as { lastConvertLookAt: number }).lastConvertLookAt = 0;
  if (!isSlotRepo(dir)) await p.tick();
  assert.ok(isSlotRepo(dir), `converted: ${JSON.stringify(events)} ${JSON.stringify(p.list())}`);
  assert.equal(p.list()[0].status, 'ready');
  assert.equal(r.git(dir, 'status', '--porcelain'), status, 'the same changes, staged and not');
  assert.equal(r.git(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.doesNotMatch(r.git(r.main, 'worktree', 'list'), /sb1/, 'the clone forgot the worktree');
  assert.equal(fs.readFileSync(path.join(dir, '.git', 'worktree-pointer'), 'utf8').startsWith('gitdir:'), true, 'the old pointer kept');
  // The branch is free in the clone again: the main clone may check it out (git refused while it was a worktree).
  r.git(r.main, 'switch', '-q', 'sandbox/sb1');
  r.git(r.main, 'switch', '-q', 'master');
});

test('w5614: slot repos "all" on a busy machine: a worktree that is never free converts when a worker is placed in it, and the look says why it waited', async (t) => {
  // BEAST, 2026-11-26: slot3 was free only between a release and the next placement, so convertIdle never saw it free,
  // and the log never said why. The worker placed there was the one waiting for the conversion.
  const r = repos();
  t.after(r.cleanup);
  const logs: string[] = [];
  const { p } = pool(r, { liveAgents: () => 1, log: (l) => logs.push(l) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  fs.writeFileSync(path.join(dir, 'loose.txt'), 'u');
  p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
  await p.tick();
  (p as unknown as { lastConvertLookAt: number }).lastConvertLookAt = 0;
  await p.tick();
  assert.ok(isWorktree(dir), 'an agent is live there: the look leaves it');
  const said = logs.filter((l) => /sb1: not becoming a slot repo yet: an agent is live there/.test(l));
  assert.equal(said.length, 1, `the reason, once: ${JSON.stringify(logs)}`);
  await until('sb1 not busy', () => !(p as unknown as { busy: Set<string> }).busy.has('sb1'));
  const res = await p.switch('sb1', 'sandbox/placed', 'origin/master');
  assert.ok(isSlotRepo(dir), `converted at the placement: ${JSON.stringify(logs)}`);
  assert.equal(res.to, 'sandbox/placed');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed');
  assert.equal(p.list()[0].status, 'ready');
  assert.ok(fs.existsSync(path.join(dir, 'loose.txt')), 'files untouched');
});

for (const how of ['hangs', 'throws'] as const) {
  test(`w5614: a conversion at a placement that ${how} never stops the placement: the switch goes on with a whole worktree`, async (t) => {
    const r = repos();
    t.after(r.cleanup);
    const { p, events } = pool(r, { liveAgents: () => 1 });
    await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
    await ready(p, 'sb1');
    const dir = path.join(r.sbRoot, 'sb1');
    // create's provision ends ready before its busy mark is cleared: a switch in that gap rightly skips the conversion.
    await until('sb1 not busy', () => !(p as unknown as { busy: Set<string> }).busy.has('sb1'));
    p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
    const inner = p as unknown as { convertAtPlacementMs: number; d: { git: (a: string[], o?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }> } };
    // A throw needs no timeout; a hang needs one long enough to reach the planted fetch (Windows CI's git took over 300 ms
    // before it, run 45833036898: "timed out after 0 s" with the step never reached).
    inner.convertAtPlacementMs = how === 'hangs' ? 15_000 : 3 * 60_000;
    const real = inner.d.git;
    let reached = false;
    // The refs fetch into .git.new, after .git.new is written and before the swap: the worst place to be cut.
    inner.d.git = async (a, o) => {
      if (!a.includes('fetch') || !a.some((x) => x.endsWith('.git.new'))) return real(a, o);
      reached = true;
      if (how === 'throws') throw new Error('planted failure');
      // A hang: it ends only when the pool aborts it, as a killed git process would.
      return new Promise((res) => o?.signal?.addEventListener('abort', () => res({ code: 1, stdout: '', stderr: 'killed' })));
    };
    await p.tick();
    const before = { worktree: isWorktree(dir), blocker: (p as unknown as { convertBlocker: (r: unknown) => string | undefined; recs: Map<string, unknown> }).convertBlocker((p as unknown as { recs: Map<string, unknown> }).recs.get('sb1')) };
    const res = await p.switch('sb1', 'sandbox/placed', 'origin/master');
    assert.ok(reached, `the planted step ran: ${JSON.stringify({ before, now: { worktree: isWorktree(dir), slot: isSlotRepo(dir) }, events })}`);
    assert.equal(res.to, 'sandbox/placed', 'the placement went on');
    assert.ok(isWorktree(dir), 'still a whole worktree');
    assert.equal(fs.existsSync(path.join(dir, '.git.new')), false, 'no half-made git folder left');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed');
    assert.equal(p.list()[0].status, 'ready');
    assert.ok(events.some((e) => /sb1: could not become a slot repo/.test(e.text)), JSON.stringify(events));
    assert.ok(events.some((e) => /placements skip the conversion for 6 h/.test(e.text)), JSON.stringify(events));
    // w6086 finding 1: the next placement does not try again (it would hold that worker up too) ...
    inner.d.git = real;
    await p.switch('sb1', 'sandbox/placed2', 'origin/master');
    assert.ok(isWorktree(dir), 'backed off: the next placement leaves it');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed2');
    // ... and once the back-off is past, a placement converts it.
    (p as unknown as { convertFailedAt: Map<string, number> }).convertFailedAt.clear();
    await p.switch('sb1', 'sandbox/placed3', 'origin/master');
    assert.ok(isSlotRepo(dir), 'converted at a placement after the back-off');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed3');
  });
}

test('w5614: a conversion at a placement whose main clone lock stays busy gives up before doing anything, with no back-off (w6086 finding 2)', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p, events } = pool(r, { liveAgents: () => 1 });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await until('sb1 not busy', () => !(p as unknown as { busy: Set<string> }).busy.has('sb1'));
  const dir = path.join(r.sbRoot, 'sb1');
  p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
  (p as unknown as { convertAtPlacementMs: number }).convertAtPlacementMs = 300;
  // Another sandbox's locked work holds the main clone's lock for 2 s.
  let free: () => void = () => undefined;
  const holding = withBaseRepoLock(() => new Promise<void>((res) => (free = res)));
  const freeLater = setTimeout(() => free(), 2_000);
  t.after(() => clearTimeout(freeLater));
  const res = await p.switch('sb1', 'sandbox/placed', 'origin/master');
  await holding;
  assert.equal(res.to, 'sandbox/placed', 'the placement went on');
  assert.ok(isWorktree(dir), 'still a whole worktree');
  assert.equal(fs.existsSync(path.join(dir, '.git.new')), false, 'nothing was started');
  assert.ok(events.some((e) => /sb1: could not become a slot repo: the main clone stayed busy/.test(e.text)), JSON.stringify(events));
  assert.ok(!events.some((e) => /placements skip/.test(e.text)), 'a busy lock is no failure: no back-off');
  (p as unknown as { convertAtPlacementMs: number }).convertAtPlacementMs = 120_000;
  await p.switch('sb1', 'sandbox/placed2', 'origin/master');
  assert.ok(isSlotRepo(dir), 'the next placement converts it');
});

test('w5614: a conversion cut after its swap says it became a slot repo, not that it stays a worktree (w6086 finding 3)', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const logs: string[] = [];
  const { p, events } = pool(r, { liveAgents: () => 1, log: (l) => logs.push(l) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await until('sb1 not busy', () => !(p as unknown as { busy: Set<string> }).busy.has('sb1'));
  const dir = path.join(r.sbRoot, 'sb1');
  p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
  const inner = p as unknown as { convertAtPlacementMs: number; d: { git: (a: string[], o?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }> } };
  inner.convertAtPlacementMs = 15_000;
  const real = inner.d.git;
  let reached = false;
  // The status count after the swap hangs until the pool cuts it.
  inner.d.git = async (a, o) => {
    if (!(a.includes('status') && a.includes('--untracked-files=no') && a.includes(dir) && isSlotRepo(dir))) return real(a, o);
    reached = true;
    return new Promise((res) => o?.signal?.addEventListener('abort', () => res({ code: 1, stdout: '', stderr: 'killed' })));
  };
  const res = await p.switch('sb1', 'sandbox/placed', 'origin/master');
  inner.d.git = real;
  assert.ok(reached, `the planted step ran: ${JSON.stringify({ logs, events })}`);
  assert.equal(res.to, 'sandbox/placed');
  assert.ok(isSlotRepo(dir), 'a whole slot repo');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed');
  assert.ok(logs.some((l) => /sb1: became a slot repo \(a step after the swap was cut/.test(l)), JSON.stringify(logs));
  assert.ok(!events.some((e) => /could not become a slot repo/.test(e.text)), JSON.stringify(events));
});

test('w5614: a conversion cut between its two renames is finished; a slot .git.new beside a whole .git is dropped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-slotfin-'));
  try {
    const a = path.join(root, 'a');
    fs.mkdirSync(path.join(a, '.git.new'), { recursive: true });
    fs.writeFileSync(path.join(a, '.git.new', 'HEAD'), 'ref: refs/heads/x\n');
    fs.writeFileSync(path.join(a, '.git.worktree'), 'gitdir: ../repo/worktrees/a\n');
    assert.equal(finishConversion(a), true);
    assert.ok(fs.statSync(path.join(a, '.git')).isDirectory());
    assert.equal(fs.existsSync(path.join(a, '.git.worktree')), false);
    const b = path.join(root, 'b');
    fs.mkdirSync(path.join(b, '.git.new'), { recursive: true });
    fs.writeFileSync(path.join(b, '.git'), 'gitdir: ../repo/worktrees/b\n');
    assert.equal(finishConversion(b), false);
    assert.equal(fs.existsSync(path.join(b, '.git.new')), false);
    assert.ok(fs.statSync(path.join(b, '.git')).isFile(), 'the worktree stays a worktree');
    assert.equal(finishConversion(path.join(root, 'none')), false);
    assert.equal(worktreeRecordOf('gitdir: ../../repo/worktrees/slot4\n', path.join(root, 'sb', 'slot4'), path.join(root, 'repo')), path.join(root, 'repo', 'worktrees', 'slot4'));
    assert.equal(worktreeRecordOf('gitdir: /elsewhere/x\n', path.join(root, 'sb', 'slot4'), path.join(root, 'repo')), undefined, 'never outside the clone');
    assert.equal(gitPathForm('C:\\a\\b').endsWith('a/b'), true);
    // configText round-trips through git: quotes, backslashes, a dotted subsection, a tab.
    const entries: [string, string][] = [['core.autocrlf', 'false'], ['filter.lfs.smudge', 'git-lfs smudge -- "%f"'], ['branch.sandbox/a.b.merge', 'refs/heads/sandbox/a.b'], ['user.name', 'A \\ B\tC']];
    const cfg = path.join(root, 'cfg');
    fs.writeFileSync(cfg, configText(entries));
    const back = execFileSync('git', ['config', '--file', cfg, '--list', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean).map((e) => e.split('\n'));
    assert.deepEqual(back, entries);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// w5692's review: lothsahn's lockout rule asks for a recovery route tested with nobody at the machine. The route
// (docs/machines.md, Slot repos, "Going back"): slot_repos off, delete the slot repo, create it again.
test('w5614: the way back: with slot_repos off a new sandbox is a worktree and nothing converts; a slot repo deleted keeps its branch and stash, and created again is a worktree on that commit', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r, { settings: { slotRepos: 'new' } });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  assert.ok(isSlotRepo(dir));
  fs.writeFileSync(path.join(dir, 'work.txt'), 'w');
  r.git(dir, 'add', 'work.txt');
  r.git(dir, 'commit', '-q', '-m', 'slot work');
  const mine = r.git(dir, 'rev-parse', 'HEAD');

  // A switch away keeps the stash; a stash dropped since is cleared from the clone on the next keep.
  fs.writeFileSync(path.join(dir, 'work.txt'), 'stashed');
  r.git(dir, 'stash', 'push', '-q', '-m', 'one');
  await p.switch('sb1', 'side/y');
  assert.equal(r.git(r.main, 'show', `${keptStashPrefix('sb1')}0:work.txt`), 'stashed');
  r.git(dir, 'stash', 'drop', '-q');
  await p.switch('sb1', 'sandbox/sb1');
  assert.equal(r.git(r.main, 'for-each-ref', keptStashPrefix('sb1')), '', 'the dropped entry is gone from the clone too');

  p.configure(SETTINGS(r.sbRoot, {}));
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb2');
  assert.ok(isWorktree(path.join(r.sbRoot, 'sb2')), 'off: a new sandbox is a worktree');
  (p as unknown as { lastConvertLookAt: number }).lastConvertLookAt = 0;
  await p.tick();
  assert.ok(isWorktree(path.join(r.sbRoot, 'sb2')), 'off: nothing converted');

  await p.remove('sb1');
  assert.equal(r.git(r.main, 'rev-parse', 'refs/heads/sandbox/sb1'), mine, 'the delete kept the commit in the clone');
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  assert.ok(isWorktree(dir), 'created again: a worktree');
  assert.equal(r.git(dir, 'rev-parse', 'HEAD'), mine, 'on the kept commit');
  await p.remove('sb1');
  await p.remove('sb2');
});
