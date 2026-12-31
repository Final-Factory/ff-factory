import { GIT_ENV, git, world, deps, target, plan, rel, ffuItems, unitTarget, sweptHashes, at, own, slotIsClone } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { slotCheckout, takeSlot, releaseSlot, keptUpstream, slotBranchName } from '../machine/ffuSlots.ts';
import { configText } from '../machine/slotRepo.ts';

/**
 * w3764: ffu slots (slot checkouts as clones of the shared clone: make, convert, worktree leftovers). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w5616: a fresh take makes the checkout a clone of its own: it borrows the shared clone\'s objects, its commits stay in it, and the shared clone keeps what slots borrow', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  assert.ok(slotIsClone(wt), 'its .git is a folder');
  assert.equal(fs.readFileSync(path.join(wt, '.git', 'objects', 'info', 'alternates'), 'utf8').trim(), path.resolve(repo, 'objects').replace(/\\/g, '/'));
  assert.deepEqual(fs.readdirSync(path.join(wt, '.git', 'objects', 'pack')), [], 'no objects of its own: they are borrowed');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'feat@{upstream}'], wt), 'origin/feat');
  assert.equal(git(['config', '--get', 'remote.origin.url'], wt), git(['config', '--get', 'remote.origin.url'], repo), 'it pushes where the shared clone fetches from');
  assert.equal(git(['config', '--local', '--get', 'core.autocrlf'], wt), 'input');
  assert.equal(git(['config', '--local', '--get', 'core.hooksPath'], wt), git(['config', '--local', '--get', 'core.hooksPath'], repo));
  assert.equal(git(['config', '--local', '--get', 'gc.pruneExpire'], repo), 'never');
  assert.ok(!fs.existsSync(path.join(repo, 'worktrees')) || fs.readdirSync(path.join(repo, 'worktrees')).length === 0, 'no worktree of the shared clone');
  // A commit in the slot is the slot's alone: the shared clone (every slot's) never sees it.
  fs.writeFileSync(path.join(wt, 'mine.rs'), '// mine\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'mine'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repo, env: GIT_ENV }).status, 0, 'the slot\'s commit is not in the shared clone');
  // A worker that set gc.pruneExpire on the shared clone has it set back at the next take: slots borrow unreachable objects.
  git(['config', 'gc.pruneExpire', '2.weeks.ago'], repo);
  takeSlot(a, { branch: 'feat', remote });
  assert.equal(git(['config', '--local', '--get', 'gc.pruneExpire'], repo), 'never');
});

test('w5616: a slot that is a worktree of the shared clone (the layout before) becomes a clone at its next reset; a branch the shared clone held then comes along', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  const wt = slotCheckout(root, 'slot1');
  // The layout before w5616: the checkout a worktree of the shared clone, a stopped holder's branch kept there only.
  fs.rmSync(wt, { recursive: true, force: true });
  git(['worktree', 'add', '-q', '--detach', wt, 'origin/main'], repo);
  git(['checkout', '-qb', 'legacy'], wt);
  fs.writeFileSync(path.join(wt, 'legacy.rs'), '// legacy\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'legacy'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  assert.ok(!slotIsClone(wt));
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'legacy', remote }), 'slot1');
  assert.ok(slotIsClone(wt), `converted: ${b.said.join('')}`);
  assert.match(b.said.join(''), /made a clone of its own \(it was a worktree of the shared clone\)/);
  assert.equal(git(['rev-parse', 'HEAD'], wt), sha, 'on the branch the shared clone held, its commit kept');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'legacy');
  assert.ok(fs.existsSync(path.join(wt, 'legacy.rs')));
  assert.equal(git(['worktree', 'list', '--porcelain'], repo).split(/\n\n/).length, 1, 'the shared clone forgot the worktree');
  assert.equal(git(['status', '--porcelain'], wt), '', 'nothing in the checkout changed');
});

test('w5616: a branch another slot\'s clone is on gets a detached checkout of that slot\'s tip, its unpushed commit included', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wa = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wa, 'more.rs'), '// more\n');
  git(['add', '-A'], wa);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'more'], wa);
  const sha = git(['rev-parse', 'HEAD'], wa);
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  const wb = slotCheckout(root, 'slot2');
  assert.equal(git(['rev-parse', 'HEAD'], wb), sha, b.said.join(''));
  assert.equal(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: wb, env: GIT_ENV }).status, 1, 'detached');
  assert.match(b.said.join(''), /feat is checked out in slot1: this one is detached at its tip/);
  // Once slot1's commit is on origin, the tip is origin's.
  git(['push', '-q', 'origin', 'feat'], wa);
  const c = deps(root, 'cccc3333', { live: ['aaaa1111', 'bbbb2222', 'cccc3333'], max: 3 });
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot3');
  assert.equal(git(['rev-parse', 'HEAD'], slotCheckout(root, 'slot3')), sha);
});

test('w5616: a worktree record left in the shared clone for a checkout that is a clone now is dropped at the next take, so its branch is free there', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  // A conversion cut off before its last step: a record naming slot1's .git, which is a folder now.
  const rec = path.join(repo, 'worktrees', 'ffu');
  fs.mkdirSync(rec, { recursive: true });
  fs.writeFileSync(path.join(rec, 'gitdir'), `${path.join(slotCheckout(root, 'slot1'), '.git')}\n`);
  fs.writeFileSync(path.join(rec, 'HEAD'), 'ref: refs/heads/feat\n');
  takeSlot(deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] }), { remote });
  assert.ok(!fs.existsSync(rec), 'the stale record is gone');
});

test('w5616 (review of #2066, F1): a make cut off after its git init leaves a .git.new the next take removes and makes again, so the holder\'s own git works', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const wt = slotCheckout(root, 'slot1');
  // What a take killed between initSlotGitDir's `git init` and its config and alternates leaves: a bare folder with a HEAD.
  fs.rmSync(wt, { recursive: true, force: true });
  fs.mkdirSync(wt, { recursive: true });
  git(['init', '-q', '--bare', path.join(wt, '.git.new')], root);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.match(b.said.join(''), /removed a clone a cut-off take had half made/);
  assert.ok(slotIsClone(wt) && !fs.existsSync(path.join(wt, '.git.new')));
  // The holder's own plain git: a work tree, origin there, objects borrowed.
  assert.equal(git(['status', '--porcelain'], wt), '');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.equal(git(['config', '--get', 'remote.origin.url'], wt), git(['config', '--get', 'remote.origin.url'], repo));
  assert.ok(fs.existsSync(path.join(wt, '.git', 'objects', 'info', 'alternates')));
});

test('w5616 (review of #2066, F2): a make cut off during its checkout leaves no .git, so the next take makes the slot again and rescues nothing', (t) => {
  const { root, remote } = world(t);
  const wt = slotCheckout(root, 'slot1');
  const a = deps(root, 'aaaa1111');
  // The make's checkout fails partway (a kill in that window): its git folder is still .git.new.
  const real = a.git;
  a.git = (args, cwd, env) => (args[0] === 'reset' && env?.GIT_DIR?.endsWith('.git.new') ? { code: 1, out: '', err: 'cut off' } : real(args, cwd, env));
  assert.throws(() => takeSlot(a, { remote }), /git reset/);
  assert.ok(!fs.existsSync(path.join(wt, '.git')), 'no .git: nothing a later take could take for work');
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  assert.doesNotMatch(b.said.join(''), /rescue/i, b.said.join(''));
  assert.equal(git(['status', '--porcelain'], wt), '');
  assert.equal(git(['ls-remote', '--heads', remote, 'rescue/*'], root), '', 'no rescue branch on origin');
});

test('w5616 (review of #2066, F2): a conversion\'s leftover .git.worktree beside a clone\'s .git folder is removed, not rescued as work', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, '.git.worktree'), 'gitdir: ../../repo/worktrees/ffu\n');
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  assert.ok(!fs.existsSync(path.join(wt, '.git.worktree')));
  assert.doesNotMatch(b.said.join(''), /rescue/i, b.said.join(''));
});

test('w5616 (review of #2066, F4, F6): a converted worktree\'s unpushed commits are copied into the clone\'s own objects, and the shared clone sets its old branches aside', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  const wt = slotCheckout(root, 'slot1');
  // The layout before w5616, two stopped holders' branches with commits origin lacks kept in the shared clone only.
  fs.rmSync(wt, { recursive: true, force: true });
  git(['worktree', 'add', '-q', '--detach', wt, 'origin/main'], repo);
  const commit = (b: string) => {
    git(['checkout', '-qb', b], wt);
    fs.writeFileSync(path.join(wt, `${b}.rs`), `// ${b}\n`);
    git(['add', '-A'], wt);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', b], wt);
    return git(['rev-parse', 'HEAD'], wt);
  };
  const legacy = commit('legacy');
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  const wip = commit('wip');
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'legacy', remote }), 'slot1');
  assert.ok(slotIsClone(wt), b.said.join(''));
  assert.equal(git(['rev-parse', 'HEAD'], wt), legacy);
  // F4: with the shared clone's objects out of reach, the slot still has the commit it took in, and only that one.
  const alt = path.join(wt, '.git', 'objects', 'info', 'alternates');
  const has = (sha: string) => spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: wt, env: GIT_ENV }).status === 0;
  // Review of #2135, R2: gc repacks --local (it leaves out what an alternate has), so the copy is kept through it.
  git(['-c', 'gc.auto=0', 'gc', '--quiet', '--prune=now'], wt);
  fs.renameSync(alt, `${alt}.off`);
  assert.ok(has(legacy), 'the branch taken in is the slot\'s own, after a gc too');
  assert.ok(!has(wip), 'a branch it did not take stays in the shared clone');
  fs.renameSync(`${alt}.off`, alt);
  assert.ok(!fs.existsSync(path.join(wt, '.git', 'unpushed.bundle')), 'the bundle is gone');
  // F6: the shared clone sets the branch taken in aside, so a later slot without it follows origin's; the other stays.
  assert.notEqual(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/legacy'], { cwd: repo, env: GIT_ENV }).status, 0, 'legacy left refs/heads');
  assert.equal(git(['rev-parse', 'refs/ffu-slot-legacy/legacy'], repo), legacy);
  assert.equal(git(['rev-parse', 'refs/heads/wip'], repo), wip);
  assert.match(b.said.join(''), /refs\/ffu-slot-legacy\/legacy/);
});

test('w5616 (review of #2066, F7): a take for a new holder writes the slot\'s git config again, keeping branch upstreams; the same holder\'s take keeps its config', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  const wt = slotCheckout(root, 'slot1');
  const marker = path.join(root, 'ran');
  git(['config', 'alias.st', 'status'], wt);
  git(['config', 'branch.extra.remote', 'origin'], wt);
  git(['config', 'branch.extra.merge', 'refs/heads/extra'], wt);
  git(['config', 'branch.odd.remote', path.join(root, 'elsewhere.git')], wt);
  // The same holder taking its slot back keeps what it set.
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.equal(takeSlot(a, { branch: 'main', remote }), 'slot1');
  assert.equal(git(['config', '--local', '--get', 'alias.st'], wt), 'status', 'the same holder\'s config stays');
  assert.doesNotMatch(a.said.join(''), /written again/);
  git(['config', 'core.alternateRefsCommand', `touch '${marker}'`], wt);
  git(['config', 'include.path', path.join(root, 'elsewhere.cfg')], wt);
  // Review of #2135, R1: a subsection made to close its quote early when written again; R4: a link at the old temp name.
  git(['config', `branch.x\\n"] [core] fsmonitor = touch '${marker}' #.remote`, 'origin'], wt);
  git(['config', 'branch.q"x.merge', 'refs/heads/q'], wt);
  const victim = path.join(root, 'victim.txt');
  fs.writeFileSync(victim, 'mine\n');
  // A Windows account without the symlink privilege (no Developer Mode) refuses the link with EPERM (lothdesktop, w5616):
  // the R4 leg is then left out there; CI's Linux and macOS runs keep it.
  let linked = true;
  try {
    fs.symlinkSync(victim, path.join(wt, '.git', 'config.ffu-slot'));
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    linked = false;
    t.diagnostic('R4 leg left out: this Windows account may not make symlinks (EPERM)');
  }
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.match(b.said.join(''), /git config was written again for its new holder/);
  const cfg = git(['config', '--file', path.join(wt, '.git', 'config'), '--list']);
  assert.doesNotMatch(cfg, /alternaterefscommand|include\.path|alias\.st|fsmonitor|branch\.q/i, cfg);
  if (linked) assert.equal(fs.readFileSync(victim, 'utf8'), 'mine\n', 'a link at the old temp name is not written through');
  assert.ok(fs.lstatSync(path.join(wt, '.git', 'config')).isFile(), 'the config is a plain file');
  assert.match(cfg, /^branch\.extra\.merge=refs\/heads\/extra$/m, 'an upstream on origin stays');
  assert.match(cfg, /^branch\.feat\.remote=origin$/m);
  assert.doesNotMatch(cfg, /branch\.odd/, 'one elsewhere goes');
  // The new holder's own plain git runs none of it.
  git(['fetch', '-q', 'origin'], wt);
  assert.ok(!fs.existsSync(marker), 'the last holder\'s command did not run');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'feat@{upstream}'], wt), 'origin/feat');
});

test('w5616 (review of #2135, R1): configText writes a crafted subsection as data, and resetSlotConfig keeps only plain branch names', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgtext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, 'cfg');
  const odd: [string, string][] = [
    ['branch.x\\n"] [core] fsmonitor = touch /tmp/PWNED #.remote', 'origin'],
    ['branch.a\\"b\tc[core].merge', 'refs/heads/a'],
    ['branch.sandbox/a.b.merge', 'refs/heads/sandbox/a.b'],
  ];
  fs.writeFileSync(cfg, configText(odd));
  const back = spawnSync('git', ['config', '--file', cfg, '--list', '-z'], { encoding: 'utf8', env: GIT_ENV }).stdout.split('\0').filter(Boolean).map((e) => e.split('\n'));
  assert.deepEqual(back, odd, 'every key reads back as written, and no core key appears');
  assert.equal(configText([['branch.a\nb.remote', 'origin'], ['branch.a\0b.remote', 'origin'], ['core.bare', 'false']]), '[core]\n\tbare = "false"\n', 'a newline or NUL in a key is left out');
  for (const b of ['feat', 'sandbox/slot1-w6257', 'a.b', 'w5616-review-f3-f7']) assert.ok(slotBranchName(b), b);
  for (const b of ['', '@', 'a"b', 'a\\b', 'a b', 'a..b', 'a@{1}', '-a', '/a', 'a/', 'a.', 'a//b', 'a/.b', 'a.lock', 'a~1', 'a:b', 'a\tb']) assert.ok(!slotBranchName(b), JSON.stringify(b));
  assert.ok(keptUpstream(['branch.feat.remote', 'origin']));
  assert.ok(keptUpstream(['branch.feat.merge', 'refs/heads/feat']));
  assert.ok(!keptUpstream(['branch.feat.remote', '/elsewhere']));
  assert.ok(!keptUpstream(['branch.feat.merge', 'refs/heads/a"b']));
  assert.ok(!keptUpstream(['branch.x\\n"] [core] fsmonitor = x #.remote', 'origin']));
  assert.ok(!keptUpstream(['branch.feat.pushremote', 'origin']));
});

test('w5616 (review of #2066, F3): a peer slot whose checkout the pin warns about is not fetched from; its branch is taken at origin\'s tip', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wa = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wa, 'more.rs'), '// more\n');
  git(['add', '-A'], wa);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'more'], wa);
  // slot1 now borrows objects from another worker's clone too.
  const other = path.join(root, 'other.git');
  git(['init', '-q', '--bare', other]);
  fs.appendFileSync(path.join(wa, '.git', 'objects', 'info', 'alternates'), `${path.join(other, 'objects').replace(/\\/g, '/')}\n`);
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  assert.match(b.said.join(''), /feat's tip was not read from slot1/);
  assert.equal(git(['rev-parse', 'HEAD'], slotCheckout(root, 'slot2')), git(['rev-parse', 'refs/heads/feat'], remote));
});

test('w5616 (review of #2066, F4): the shared clone\'s gc.pruneExpire is forced to never before its fetch', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  git(['config', 'gc.pruneExpire', 'now'], repo);
  const calls: string[] = [];
  const real = a.git;
  a.git = (args, cwd, env) => {
    if (cwd && path.resolve(cwd) === path.resolve(repo)) calls.push(args.join(' '));
    return real(args, cwd, env);
  };
  takeSlot(a, { branch: 'feat', remote });
  const set = calls.indexOf('config --local gc.pruneExpire never');
  const fetch = calls.findIndex((c) => c.startsWith('fetch --prune'));
  assert.ok(set >= 0 && fetch > set, calls.join('\n'));
});

// w8942: on m3 every low pass took a released slot's target whole (15.0, 12.8, 9.7 GB on 2026-12-07) and each next take built
// cold, writing 12 to 22 GB within the hour (w8725). Above the critical line a released target is now trimmed to the cap.
test('w8942: a low pass above the critical line trims a released target (stale units, idle incremental) and never takes it whole', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8942a-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  unitTarget(root, 'slot1'); // released: an old sim build and the dependency only it used are stale
  target(root, 'slot2', 2, 2000, 5000); // released, no units: only its idle incremental cache goes
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [] }));
  for (const scope of [undefined, 'ffu-slots-sweep'] as const) {
    const p = await plan(root, { low: true, ...(scope ? { scope } : {}), settings: { ffuFirstSweepMode: 'on' } });
    const m = `${scope ?? 'all'}: ${JSON.stringify(p.items.map((i) => i.why))}`;
    assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target/debug/incremental'], m);
    const it = p.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot1/target');
    assert.ok(it?.members, `slot1 is swept by its members, not taken whole: ${m}`);
    assert.deepEqual(sweptHashes(it), ['2222222222222222', '4444444444444444'], m);
    const slot2 = p.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot2/target/debug/incremental');
    assert.match(slot2?.why ?? '', /stays warm \(w8942\)|no worker holds the slot.*\(w11872\)/, m);
  }
  // Below the critical line the released targets go whole, as before.
  const critical = await plan(root, { low: true, critical: true });
  assert.deepEqual(ffuItems(root, critical), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target']);
});
