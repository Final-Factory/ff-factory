import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { withBaseRepoLock } from './sandboxes.ts';
import {
  configText,
  finishConversion,
  gitPathForm,
  isSlotRepo,
  isWorktree,
  worktreeRecordOf,
} from '../machine/slotRepo.ts';
import { until, repos, SETTINGS, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: a worktree sandbox converted to a slot repo in place, free or on a busy machine, one that gives up on a busy main clone lock, and conversions cut part way (w5614).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesSlotRepos.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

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

test('w11820: a worker that comes while the pool looks whether a worktree is free keeps it as it is', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let live = 1;
  let looks = 0;
  const { p } = pool(r, {
    liveAgents: () => live,
    keptFor: async () => {
      await new Promise((done) => setTimeout(done, 5));
      if (live === 0) (looks++, (live = 1)); // placed during the read
      return undefined;
    },
  });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
  for (let i = 0; i < 3; i++) {
    live = 0;
    (p as unknown as { lastConvertLookAt: number }).lastConvertLookAt = 0;
    await p.tick();
    await ready(p, 'sb1');
  }
  assert.ok(looks > 0, 'it was looked at');
  assert.ok(isWorktree(path.join(r.sbRoot, 'sb1')), 'left as it is');
});

test('w11820: an editor is watched for a hang unless its sandbox is kept, also when that is read off the event loop', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let kept: string | undefined;
  const { p } = pool(r, { keptFor: async () => kept });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  let looks = 0;
  const at = p as unknown as { editorFor(r: unknown): { watch?: unknown } };
  const editorFor = at.editorFor.bind(p);
  at.editorFor = (rec) => ({ ...editorFor(rec), watch: { tick: async () => void looks++, expectExit: () => {}, describe: () => '' } });
  await p.tick();
  assert.equal(looks, 1);
  kept = 'its worker is unknown here';
  await p.tick();
  assert.equal(looks, 1);
});

test('w11820: an editor whose agent began a turn while the pool looked at the others is not stopped', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const asks: Record<string, number> = {};
  const { p } = pool(r, {
    idle: 60,
    // sb1 is idle at the first ask and busy at the one before its stop; sb2 stays idle
    activity: async (id) => ({ busy: id === 'sb1' && (asks[id] = (asks[id] ?? 0) + 1) > 1, lastActivityMs: 0 }),
  });
  const at = p as unknown as { recs: Map<string, { id: string }>; unityState: Map<string, unknown>; unity: (id: string, op: string) => Promise<unknown>; idleStop: () => Promise<boolean> };
  for (const id of ['sb1', 'sb2']) (at.recs.set(id, { id }), at.unityState.set(id, { state: 'running', startedAt: 1 }));
  const stopped: string[] = [];
  at.unity = async (id, op) => stopped.push(`${op} ${id}`);
  assert.equal(await at.idleStop(), true);
  assert.deepEqual(stopped, ['stop sb2']);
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
