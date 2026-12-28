import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { freeableBytes, githubSlug, hasLocalWork, localRemotePath, localWorkWhy, norm, setGithubContains, unpushedWorkWhy } from './cleanup.ts';
import { EMPTY_SLOT_WHY, FACTS_MAX_AGE_MS, factsProblem, gitKeeps, judgePath, judgeSession, judgeTiming, planFolders, renderFolders, type CleanupFacts } from './cleanupFolders.ts';
import { ownersOf } from './resumable.ts';
import { foldersMain, hostSessionsIn, installLeftoversShim, slotContext, slotPathOf } from '../machine/leftovers.ts';
import type { WorkItem } from '../shared/types.ts';
import { fencedPs } from './testProcs.ts';

/**
 * w1379: a clean-up deletes only the folders of closed requests and orphans, judged by the ledger, never by a list in a
 * brief. 2026-10-15, w1374 (LothDesktop's low-disk clean-up) deleted the temp folder of stopped worker a735f37c: the builds
 * and preview clips of w1332 (comet catch tail), stalled on a usage limit that day and then waiting for Ben's OK.
 */
const item = (id: string, status: WorkItem['status'], sessionIds: string[]) => ({ id, status, sessionIds }) as WorkItem;

// The three workers of the request: a735f37c is stopped on w1332 (stalled), b0b0b0b0 stopped on w900 (done), c1c1c1c1 is on
// nothing the ledger knows (an orphan). d2d2d2d2 runs now.
const WORK = [item('w1332', 'stalled', ['a735f37c']), item('w900', 'done', ['b0b0b0b0']), item('w1400', 'active', ['d2d2d2d2'])];

function world(t: { after: (fn: () => void) => void }, over: Partial<CleanupFacts> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w1379-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tempRoot = path.join(root, 'tmp');
  const mk = (rel: string) => {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.writeFileSync(path.join(root, rel, 'player.bin'), 'x'.repeat(100));
    return path.join(root, rel);
  };
  for (const sid of ['a735f37c', 'b0b0b0b0', 'c1c1c1c1', 'd2d2d2d2']) mk(`tmp/ffa-${sid}/builds/node_modules`); // a file nobody can rebuild keeps a closed worker's folder (w11687)
  mk('scratch/w1332-clips');
  mk('scratch/w900-old');
  mk('scratch/w77-gone');
  mk('scratch/loose');
  mk('sandboxes/slot1/Builds/cache/abc');
  mk('sandboxes/slot1/Library/x');
  mk('sandboxes/slot2/.nightly-builds/cache/def');
  const owners = ownersOf(
    [{ id: 'a735f37c', machineSandbox: 'slot1' }, { id: 'b0b0b0b0' }, { id: 'c1c1c1c1' }, { id: 'd2d2d2d2', machineSandbox: 'slot2' }],
    WORK,
  );
  const facts: CleanupFacts = {
    // A second ahead of the folders made above: a folder's fractional mtimeMs in the same millisecond is later than a
    // truncated `at`, and sessionSeen (w3217) then keeps it as made after the facts (flaky on CI, PR ff-factory#840).
    at: new Date(Date.now() + 1000).toISOString(),
    connected: true,
    root,
    tempRoot,
    sandboxes: [{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1') }, { id: 'slot2', path: path.join(root, 'sandboxes', 'slot2') }],
    live: ['d2d2d2d2'],
    resumable: ['a735f37c', 'd2d2d2d2'],
    known: ['0fed07fc', '31ffe8cc', '5a411a7b', '6a8d9300', '6b25d859', '9aad7b21', 'a735f37c', 'b0b0b0b0', 'c1c1c1c1', 'ca699788', 'd2d2d2d2', 'f1beecb0'],
    owners,
    open: ['w1332', 'w1400'],
    closed: ['w900', 'w77'],
    contextAt: new Date().toISOString(),
    ...over,
  };
  return { root, tempRoot, facts };
}

test('w1379: ownersOf names a session only while a request it is on has not closed, with every request of it', () => {
  const o = ownersOf(
    [{ id: 'a735f37c', machineSandbox: 'slot1' }, { id: 'b0b0b0b0' }, { id: 'c1c1c1c1' }, { id: 'e3e3e3e3' }],
    [...WORK, item('w800', 'done', ['e3e3e3e3', 'a735f37c']), item('w801', 'blocked', ['e3e3e3e3', 'f4f4f4f4'])],
  );
  assert.deepEqual(Object.keys(o).sort(), ['a735f37c', 'e3e3e3e3']);
  assert.deepEqual(o.a735f37c, { sandbox: 'slot1', requests: [{ id: 'w1332', status: 'stalled', with: true }, { id: 'w800', status: 'done', with: true }] });
  // e3e3e3e3 was on w801 first and moved on: the request is open but no longer with it.
  assert.deepEqual(o.e3e3e3e3!.requests, [{ id: 'w800', status: 'done', with: false }, { id: 'w801', status: 'blocked', with: false }]);
});

test('w1379: a stopped worker on an open request is kept, a worker on a closed request and an orphan are deleted', async (t) => {
  const { tempRoot, facts } = world(t);
  const at = (sid: string) => judgePath(path.join(tempRoot, `ffa-${sid}`, 'builds'), facts);
  const stalled = at('a735f37c');
  assert.equal(stalled.verdict, 'keep');
  assert.match(stalled.why, /stopped worker a735f37c is still on w1332 \(stalled\)/);
  assert.equal(at('b0b0b0b0').verdict, 'delete', 'its only request closed');
  assert.equal(at('c1c1c1c1').verdict, 'delete', 'no request names it: an orphan');
  assert.match(at('c1c1c1c1').why, /orphan/);
  assert.equal(at('d2d2d2d2').verdict, 'keep', 'running now');

  const rows = await planFolders(facts);
  const verdict = (name: string) => rows.find((r) => r.path.endsWith(name))?.verdict;
  assert.equal(verdict('ffa-a735f37c'), 'keep');
  assert.equal(verdict('ffa-b0b0b0b0'), 'delete');
  assert.equal(verdict('ffa-c1c1c1c1'), 'delete');
  assert.equal(rows.find((r) => r.path.endsWith('ffa-b0b0b0b0'))!.bytes, 100, 'the deletable ones are measured');
  const text = renderFolders(rows, facts);
  assert.match(text, /KEEP .*ffa-a735f37c\n\s+stopped worker a735f37c is still on w1332 \(stalled\)/);
  assert.match(text, /DELETE .*ffa-b0b0b0b0/);
});

test("w5869: Medium agents' own temp root (tmp-medium) is judged like the workers' one: a closed request's folder goes, a running one stays", async (t) => {
  const { root, facts } = world(t);
  const medium = path.join(root, 'tmp-medium');
  for (const sid of ['b0b0b0b0', 'd2d2d2d2']) fs.mkdirSync(path.join(medium, `ffa-${sid}`), { recursive: true });
  const f = { ...facts, at: new Date(Date.now() + 1000).toISOString(), mediumTempRoot: medium };
  assert.equal(judgePath(path.join(medium, 'ffa-b0b0b0b0'), f).kind, 'session-temp');
  assert.equal(judgePath(path.join(medium, 'ffa-b0b0b0b0'), f).verdict, 'delete', 'its only request closed');
  assert.equal(judgePath(path.join(medium, 'ffa-d2d2d2d2'), f).verdict, 'keep', 'running now');
  const rows = await planFolders(f, { sizes: 'none' });
  const mine = rows.filter((r) => r.path.startsWith(medium)).map((r) => `${path.basename(r.path)} ${r.verdict}`).sort();
  assert.deepEqual(mine, ['ffa-b0b0b0b0 delete', 'ffa-d2d2d2d2 keep']);
  // Without the field (the switch off, or an older daemon's facts) nothing in tmp-medium is a session folder.
  assert.equal(judgePath(path.join(medium, 'ffa-b0b0b0b0'), facts).kind, 'other');
});

test('w1379: a worker handed off its open request keeps its folders too: the request has not closed', () => {
  const o = ownersOf([{ id: 'old00001' }], [item('w50', 'active', ['old00001', 'new00002'])]);
  const f = { owners: o, live: [], resumable: [] } as unknown as CleanupFacts;
  const j = judgeSession('old00001', f);
  assert.equal(j.verdict, 'keep');
  assert.match(j.why, /moved on to another worker/);
});

test("w1379: scratch folders are judged by the requests in their names; a sandbox's output by its workers", async (t) => {
  const { facts } = world(t);
  const rows = await planFolders(facts);
  const v = (suffix: string) => rows.find((r) => r.path.replace(/\\/g, '/').endsWith(suffix));
  assert.equal(v('scratch/w1332-clips')!.verdict, 'keep');
  assert.equal(v('scratch/w900-old')!.verdict, 'delete');
  assert.equal(v('scratch/w77-gone')!.verdict, 'delete');
  assert.equal(v('scratch/loose')!.verdict, 'keep', 'names no request: cannot be attributed');
  // slot1 holds a735f37c's request (stalled, stopped): its build cache stays. slot2 has d2d2d2d2 running.
  assert.equal(v('slot1/Builds/cache/abc')!.verdict, 'keep');
  assert.match(v('slot1/Builds/cache/abc')!.why, /w1332/);
  assert.equal(v('slot2/.nightly-builds/cache/def')!.verdict, 'keep');
  assert.ok(!rows.some((r) => r.path.replace(/\\/g, '/').includes('/Library')), 'Library is never a candidate');
  // The same sandbox once its worker's request closed: other build output goes, the newest cached builds stay (w11372).
  fs.mkdirSync(path.join(facts.root!, 'sandboxes', 'slot1', 'Builds', 'other'));
  const closed = { ...facts, owners: ownersOf([{ id: 'a735f37c', machineSandbox: 'slot1' }], [item('w1332', 'done', ['a735f37c'])]), live: [], resumable: [] };
  const again = await planFolders(closed);
  assert.equal(again.find((r) => r.path.replace(/\\/g, '/').endsWith('slot1/Builds/other'))!.verdict, 'delete');
  assert.match(again.find((r) => r.path.replace(/\\/g, '/').endsWith('slot1/Builds/cache/abc'))!.why, /one of the newest 2/);
});

test('w1379: nothing is deleted on facts that are missing, old, offline, without owners, or for a path outside the install folder', async (t) => {
  const { root, tempRoot, facts } = world(t);
  const orphan = path.join(tempRoot, 'ffa-c1c1c1c1');
  assert.equal(judgePath(orphan, facts).verdict, 'delete', 'the control: an orphan goes on good facts');
  const old = { ...facts, at: new Date(Date.now() - FACTS_MAX_AGE_MS - 60_000).toISOString() };
  const offline = { ...facts, connected: false };
  const noOwners = { ...facts, owners: undefined };
  const noRoot = { ...facts, root: undefined };
  for (const [name, f, why] of [['old', old, /old/], ['offline', offline, /not connected/], ['no owners', noOwners, /predates w1379/], ['no root', noRoot, /no worker install folder/]] as const) {
    assert.equal(judgePath(orphan, f).verdict, 'keep', name);
    assert.match(factsProblem(f)!, why, name);
    const rows = await planFolders(f);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.verdict, 'keep');
    assert.match(renderFolders(rows, f), /Nothing may be deleted/);
  }
  assert.match(factsProblem(undefined)!, /no ledger facts/);
  // Outside the install folder (w896), the folder itself and the daemon's own are not candidates either.
  assert.match(judgePath(path.join(os.homedir(), 'AppData'), facts).why, /outside the worker install folder/);
  assert.equal(judgePath(root, facts).verdict, 'keep');
  assert.equal(judgePath(path.join(root, 'daemon', 'x'), facts).verdict, 'keep');
});

test('w1379: ff-leftovers folders and check read the daemon\'s facts file; check exits 1 when any path is to be kept', async (t) => {
  fencedPs(t);
  const { tempRoot, facts } = world(t);
  const file = path.join(tempRoot, '..', 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const out: string[] = [];
  const say = (s: string) => void out.push(s);
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  const codes = [
    await foldersMain('check', [path.join(tempRoot, 'ffa-b0b0b0b0'), path.join(tempRoot, 'ffa-c1c1c1c1', 'builds')], env, Date.now(), say),
    await foldersMain('check', [path.join(tempRoot, 'ffa-b0b0b0b0'), path.join(tempRoot, 'ffa-a735f37c')], env, Date.now(), say),
    await foldersMain('folders', [], env, Date.now(), say),
    await foldersMain('check', [path.join(tempRoot, 'ffa-b0b0b0b0')], {} as NodeJS.ProcessEnv, Date.now(), say),
  ];
  assert.deepEqual(codes, [0, 1, 0, 1], 'closed + orphan: 0; one kept: 1; the listing: 0; no facts file: 1');
  const text = out.join('');
  assert.match(text, /KEEP .*ffa-a735f37c/);
  assert.match(text, /no ledger facts on this machine/);
});

test('w1379: the shim hands the facts file to the command', (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w1379-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  installLeftoversShim(bin, 'node', [], 'leftovers.ts', path.join(bin, 'cleanup-facts.json'));
  assert.match(fs.readFileSync(path.join(bin, 'ff-leftovers'), 'utf8'), /FF_CLEANUP_FACTS="\$\{FF_CLEANUP_FACTS:-.*cleanup-facts\.json\}"\nexport FF_CLEANUP_FACTS\n/);
  assert.match(fs.readFileSync(path.join(bin, 'ff-leftovers.cmd'), 'utf8'), /set "FF_CLEANUP_FACTS=.*cleanup-facts\.json"/);
});

/**
 * w1387: the ledger is not a clone's only owner. 2026-10-15, w1385 (LothDesktop's next low-disk clean-up) deleted
 * V:\ffw\tmp\ffa-31ffe8cc on a DELETE row (its request w1367 was done) while the portal's clean-up had kept it three times
 * that evening: "holds a git repo with uncommitted or unpushed work (...\ffa-31ffe8cc\ff)". A clone with work on no remote
 * now keeps its folder in `folders` and `check`, with the repo and what it holds, as the portal's sweeps keep it.
 */
function git(cwd: string, ...a: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=1+dev@users.noreply.github.com', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A bare remote and a clone of it at `dir` with one pushed commit: no local work. */
function pushedClone(remotes: string, dir: string) {
  const bare = path.join(remotes, `${path.basename(path.dirname(dir))}-${path.basename(dir)}.git`);
  git(remotes, 'init', '-q', '--bare', bare);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(path.dirname(dir), 'clone', '-q', bare, dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'Builds/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  git(dir, 'push', '-q', 'origin', 'HEAD');
  return dir;
}

test('w1387: localWorkWhy names uncommitted changes, commits on no remote and stashes; a pushed clone holds none', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w1387-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const remotes = path.join(base, 'remotes');
  fs.mkdirSync(remotes);
  const clean = pushedClone(remotes, path.join(base, 'clean', 'ff'));
  assert.equal(await localWorkWhy(clean), undefined);

  const dirty = pushedClone(remotes, path.join(base, 'dirty', 'ff'));
  fs.writeFileSync(path.join(dirty, 'report.md'), 'the report\n');
  assert.equal(await localWorkWhy(dirty), '1 uncommitted change');

  const ahead = pushedClone(remotes, path.join(base, 'ahead', 'ff'));
  for (const n of ['b', 'c']) {
    fs.writeFileSync(path.join(ahead, `${n}.txt`), n);
    git(ahead, 'add', '.');
    git(ahead, 'commit', '-q', '-m', n);
  }
  assert.equal(await localWorkWhy(ahead), '2 commits on no remote');

  const stashed = pushedClone(remotes, path.join(base, 'stashed', 'ff'));
  fs.writeFileSync(path.join(stashed, 'a.txt'), 'changed\n');
  git(stashed, 'stash', 'push', '-q', '-m', 'set aside');
  assert.equal(await localWorkWhy(stashed), '1 stash');
  assert.equal(await hasLocalWork(stashed), true, "the portal's sweeps keep a stash too");

  // A linked worktree shares its main clone's stashes: they keep the main clone, not the worktree.
  const wt = path.join(base, 'stashed', 'wt');
  git(stashed, 'worktree', 'add', '-q', '--detach', wt);
  assert.equal(await localWorkWhy(wt), undefined);

  assert.match((await localWorkWhy(path.join(base, 'no-such-repo')))!, /could not be read/, 'unknown counts as work');
});

/**
 * w6630: the fence runs every scanned call with SUBMODULE_GIT_CONFIG, so the superproject's status no longer shows a
 * submodule's edits, and its commit and stash counts never showed a submodule's. Each submodule is checked as its own
 * repository: a populated one, a deinit'ed one's git folder, and (for unpushedWorkWhy) an untracked clone inside.
 */
test('w6630: localWorkWhy and unpushedWorkWhy name the work a submodule holds', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w6630-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const remotes = path.join(base, 'remotes');
  fs.mkdirSync(remotes);
  const g = (cwd: string, ...a: string[]) => git(cwd, '-c', 'protocol.file.allow=always', ...a);
  const sub = pushedClone(remotes, path.join(base, 'subsrc', 'ff'));
  const superWith = (name: string) => {
    const dir = pushedClone(remotes, path.join(base, name, 'ff'));
    g(dir, 'submodule', 'add', '-q', sub.replace(/\\/g, '/'), 'lib/sub');
    g(dir, 'commit', '-q', '-m', 'sub');
    g(dir, 'push', '-q', 'origin', 'HEAD');
    return dir;
  };
  const clean = superWith('clean');
  assert.equal(await localWorkWhy(clean), undefined);
  assert.equal(await unpushedWorkWhy(clean), undefined);

  // An edit in the submodule: the superproject's own status no longer shows it.
  const dirty = superWith('dirty');
  fs.writeFileSync(path.join(dirty, 'lib', 'sub', 'a.txt'), 'changed\n');
  assert.equal(await localWorkWhy(dirty), 'submodule lib/sub: 1 uncommitted change');

  const ahead = superWith('ahead');
  const s = path.join(ahead, 'lib', 'sub');
  fs.writeFileSync(path.join(s, 'b.txt'), 'b\n');
  git(s, 'add', '.');
  git(s, 'commit', '-q', '-m', 'b');
  fs.writeFileSync(path.join(s, 'a.txt'), 'set aside\n');
  git(s, 'stash', 'push', '-q');
  assert.match((await localWorkWhy(ahead))!, /submodule lib\/sub: 1 commit on no remote, 1 stash$/);
  assert.match((await unpushedWorkWhy(ahead))!, /^submodule lib\/sub: 1 commit on no remote, 1 stash$/);

  // Deinit'ed: the working tree goes, the commit and the stash stay in .git/modules.
  g(ahead, 'submodule', 'deinit', '-q', '-f', 'lib/sub');
  assert.ok(!fs.existsSync(path.join(s, '.git')));
  assert.equal(await unpushedWorkWhy(ahead), 'submodule git folder .git/modules/lib/sub: 1 commit on no remote, 1 stash');
  assert.match((await localWorkWhy(ahead))!, /submodule git folder \.git\/modules\/lib\/sub: 1 commit on no remote, 1 stash$/);

  // w6691: a linked worktree keeps the submodules it checked out in its own git folder, which goes with the main clone.
  const wt = path.join(base, 'clean', 'wt');
  git(clean, 'worktree', 'add', '-q', '-b', 'wt', wt);
  g(wt, 'submodule', 'update', '-q', '--init');
  const ws = path.join(wt, 'lib', 'sub');
  fs.writeFileSync(path.join(ws, 'w.txt'), 'w\n');
  git(ws, 'add', '.');
  git(ws, 'commit', '-q', '-m', 'w');
  g(wt, 'submodule', 'deinit', '-q', '-f', 'lib/sub');
  assert.equal(await unpushedWorkWhy(clean), 'submodule git folder .git/worktrees/wt/modules/lib/sub: 1 commit on no remote');
  assert.match((await localWorkWhy(wt))!, /submodule git folder \.\.\/ff\/\.git\/worktrees\/wt\/modules\/lib\/sub: 1 commit on no remote/);

  // w6691: what could not be read counts as work for localWorkWhy, and as none for unpushedWorkWhy.
  const deep = superWith('deep');
  fs.mkdirSync(path.join(deep, '.git', 'modules', 'x', '1', '2', '3', '4', '5', '6', '7', '8', '9'), { recursive: true });
  git(deep, 'init', '-q', '--bare', path.join(deep, '.git', 'modules', 'unborn'));
  const deepWhy = (await localWorkWhy(deep))!;
  assert.match(deepWhy, /submodule git folders could not be read: \.git\/modules\/x\/1\/2\/3\/4\/5\/6\/7\/8 \(more than 8 folders down\)/);
  assert.match(deepWhy, /submodule git folder \.git\/modules\/unborn: its git state could not be read/);
  // w11008: the folders nobody looked at count for both; the unborn repository holds nothing to lose.
  assert.match((await unpushedWorkWhy(deep))!, /^submodule git folders could not be read: .*\(more than 8 folders down\)$/);
  assert.equal(await localWorkWhy(clean, 15_000, 4), 'its submodules more than 4 levels down were not checked');
  // w11008: a level nobody looked at is kept by both checks.
  assert.equal(await unpushedWorkWhy(clean, 15_000, 4), 'its submodules more than 4 levels down were not checked');

  // An untracked clone inside: unpushedWorkWhy counts no uncommitted change, so it reads that clone's own work.
  const nested = pushedClone(remotes, path.join(base, 'nested', 'ff'));
  const inner = path.join(nested, 'tools', 'inner');
  git(nested, 'clone', '-q', sub, inner);
  fs.writeFileSync(path.join(inner, 'c.txt'), 'c\n');
  git(inner, 'add', '.');
  git(inner, 'commit', '-q', '-m', 'c');
  assert.equal(await unpushedWorkWhy(nested), 'clone tools/inner: 1 commit on no remote');
});

/**
 * w3330: `git status` flags a tracked file whose size differs from the index's without reading it. Two temp clones on
 * LothDesktop (V:/ffw/tmp/ffa-ca699788/clone-before, ffa-6b25d859/clone-3286) showed 4,965 and 2,889 "uncommitted
 * changes" that way, Git LFS files whose index held their 132-byte pointers' size, while `git diff` found one real change
 * in each (measured, 2026-11-07). A file rewritten with CRLF endings is the same case. Neither is work; a real edit still is.
 */
test('w3330: localWorkWhy counts no stat-only or CRLF-only change as work, and still counts a real one', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w3330-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const remotes = path.join(base, 'remotes');
  fs.mkdirSync(remotes);
  const status = (d: string) => git(d, 'status', '--porcelain').trim();

  // Its clean filter (autocrlf=input, as LothDesktop's git has it) gives the index's blob back, yet the size differs.
  const statOnly = pushedClone(remotes, path.join(base, 'stat-only', 'ff'));
  git(statOnly, 'config', 'core.autocrlf', 'input');
  fs.writeFileSync(path.join(statOnly, 'a.txt'), 'a\r\n');
  assert.equal(status(statOnly), 'M a.txt', 'git status flags the file');
  assert.equal(await localWorkWhy(statOnly), undefined);
  assert.equal(await hasLocalWork(statOnly), false);

  // No conversion: the blob differs from the index's only in its CR line ends.
  const crlf = pushedClone(remotes, path.join(base, 'crlf', 'ff'));
  git(crlf, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(crlf, 'a.txt'), 'a\r\n');
  fs.writeFileSync(path.join(crlf, '.gitignore'), 'Builds/\r\n');
  assert.equal(status(crlf).split('\n').length, 2, 'git status flags both files');
  assert.equal(await localWorkWhy(crlf), undefined);
  assert.equal(await gitKeeps(path.join(base, 'crlf'), base), undefined, 'its folder is a DELETE row in `ff-leftovers folders`');

  // A real edit, a deleted file and an untracked file count beside a CRLF-only one.
  const real = pushedClone(remotes, path.join(base, 'real', 'ff'));
  git(real, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(real, '.gitignore'), 'Builds/\r\n');
  fs.writeFileSync(path.join(real, 'a.txt'), 'b\r\n');
  git(real, 'add', 'a.txt');
  fs.writeFileSync(path.join(real, 'report.md'), 'the report\n');
  assert.equal(await localWorkWhy(real), '2 uncommitted changes', 'the staged edit and the untracked report');
  git(real, 'rm', '-q', '--cached', 'a.txt');
  fs.rmSync(path.join(real, 'a.txt'));
  assert.equal(await localWorkWhy(real), '2 uncommitted changes', 'the deleted file and the untracked report');
  assert.match((await gitKeeps(path.join(base, 'real'), base))!, /2 uncommitted changes/, 'its folder stays a KEEP row');
});

function dropRemoteRefs(dir: string) {
  for (const r of execFileSync('git', ['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/remotes'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)) git(dir, 'update-ref', '-d', r);
}

test('w3180: commits a remote holds now are not "on no remote", though the clone never fetched them', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w3180-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const remotes = path.join(base, 'remotes');
  fs.mkdirSync(remotes);
  // A sandbox whose origin is a bare "GitHub"; a scratch clone of the sandbox, detached at the sandbox's commit X.
  const sandbox = pushedClone(remotes, path.join(base, 'sb', 'ff'));
  fs.writeFileSync(path.join(sandbox, 'x.txt'), 'x');
  git(sandbox, 'add', '.');
  git(sandbox, 'commit', '-q', '-m', 'x');
  const x = execFileSync('git', ['-C', sandbox, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const scratch = path.join(base, 'tmp', 'scratch');
  git(base, 'clone', '-q', '--shared', sandbox, scratch);
  git(scratch, 'checkout', '-q', '--detach', x);
  git(sandbox, 'checkout', '-q', '--detach', 'HEAD~1'); // the sandbox moves on: no ref of it names X any more
  git(sandbox, 'branch', '-q', '-D', 'main');
  dropRemoteRefs(scratch); // its snapshot of the sandbox's heads is stale
  assert.equal(await localWorkWhy(scratch), '1 commit on no remote', 'X is not pushed yet');

  git(sandbox, 'push', '-q', 'origin', `${x}:refs/heads/pushed`);
  assert.equal(await localWorkWhy(scratch), undefined, "X is on the sandbox's origin now (its refs/remotes)");

  // The same through a file:// URL to the bare repo, with the clone's own remote refs stale.
  const viaUrl = path.join(base, 'tmp', 'via-url');
  git(base, 'clone', '-q', sandbox, viaUrl);
  git(viaUrl, 'checkout', '-q', '--detach', x);
  const bare = execFileSync('git', ['-C', sandbox, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  git(viaUrl, 'remote', 'set-url', 'origin', 'file:///' + path.resolve(bare).replace(/\\/g, '/').replace(/^\//, ''));
  git(viaUrl, 'update-ref', '-d', 'refs/remotes/origin/HEAD');
  for (const r of execFileSync('git', ['-C', viaUrl, 'for-each-ref', '--format=%(refname)', 'refs/remotes'], { encoding: 'utf8' }).split('\n').filter(Boolean)) git(viaUrl, 'update-ref', '-d', r);
  assert.equal(await localWorkWhy(viaUrl), undefined, 'X is in the bare repo the file:// URL names');
  fs.writeFileSync(path.join(viaUrl, 'y.txt'), 'y');
  git(viaUrl, 'add', '.');
  git(viaUrl, 'commit', '-q', '-m', 'y');
  assert.equal(await localWorkWhy(viaUrl), '1 commit on no remote', 'a commit no remote has still counts');
});

test('w3616: a single-branch clone whose PR branch was merged and deleted holds no work; a commit no remote has still does', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w3616-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => setGithubContains(undefined));
  const remotes = path.join(base, 'remotes');
  fs.mkdirSync(remotes);
  const seed = pushedClone(remotes, path.join(base, 'seed', 'ff'));
  const bare = execFileSync('git', ['-C', seed, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  const main = execFileSync('git', ['-C', seed, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  // A worker's single-branch clone of the default branch: one commit, pushed to a PR branch its refs/remotes never map.
  const worker = path.join(base, 'tmp', 'w2194-clone');
  git(base, 'clone', '-q', '--single-branch', '--branch', main, bare, worker);
  fs.writeFileSync(path.join(worker, 'doc.md'), 'docs\n');
  git(worker, 'add', '.');
  git(worker, 'commit', '-q', '-m', 'w2194 docs');
  git(worker, 'push', '-q', 'origin', 'HEAD:refs/heads/pr');
  assert.equal(execFileSync('git', ['-C', worker, 'for-each-ref', 'refs/remotes/origin/pr'], { encoding: 'utf8' }).trim(), '', 'no tracking ref for the PR branch');
  assert.equal(await localWorkWhy(worker), undefined, 'pushed: the PR branch holds it');
  // The PR merges (a merge commit the clone never fetches) and its branch is deleted.
  git(seed, 'fetch', '-q', 'origin', 'pr');
  git(seed, 'merge', '-q', '--no-ff', '-m', 'Merge pull request', 'FETCH_HEAD');
  git(seed, 'push', '-q', 'origin', main);
  git(seed, 'push', '-q', 'origin', '--delete', 'pr');
  assert.equal(await localWorkWhy(worker), undefined, "merged: the commit is in the default branch's history");

  // The same clone with a GitHub URL: GitHub's compare answers (ls-remote still reaches the bare repo by insteadOf).
  git(worker, 'config', `url.${bare}.insteadOf`, 'https://github.com/Final-Factory/w3616.git');
  git(worker, 'remote', 'set-url', 'origin', 'https://github.com/Final-Factory/w3616.git');
  const head = execFileSync('git', ['-C', worker, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const asked: string[] = [];
  let answer: boolean | undefined = true;
  setGithubContains(async (slug, sha) => (asked.push(`${slug} ${sha}`), answer));
  assert.equal(await localWorkWhy(worker), undefined, 'GitHub says the default branch contains it');
  assert.deepEqual(asked, [`Final-Factory/w3616 ${head}`]);
  answer = undefined;
  assert.equal(await localWorkWhy(worker), '1 commit on no remote', 'GitHub unreachable: kept (fail safe)');
  answer = false;
  assert.equal(await localWorkWhy(worker), '1 commit on no remote', 'not on the default branch: kept');
  git(worker, 'remote', 'set-url', 'origin', bare);

  // A commit truly on no remote still keeps it.
  fs.writeFileSync(path.join(worker, 'more.md'), 'more\n');
  git(worker, 'add', '.');
  git(worker, 'commit', '-q', '-m', 'unpushed');
  // Kept; the count still includes the merged commit, since the merge commit that holds it is not in this clone.
  assert.match((await localWorkWhy(worker))!, /^2 commits on no remote$/, 'a commit no remote has still counts');
});

test('w3616: githubSlug reads GitHub remote URLs only', () => {
  assert.equal(githubSlug('https://github.com/Final-Factory/FinalFactory.git'), 'Final-Factory/FinalFactory');
  assert.equal(githubSlug('https://x-access-token@github.com/Final-Factory/ff-factory'), 'Final-Factory/ff-factory');
  assert.equal(githubSlug('git@github.com:Final-Factory/ff.factory.git'), 'Final-Factory/ff.factory');
  assert.equal(githubSlug('ssh://git@github.com/o/r.git'), 'o/r');
  assert.equal(githubSlug('https://gitlab.com/o/r.git'), undefined);
  assert.equal(githubSlug('F:/ffw/repo'), undefined);
});

test('w3180: localRemotePath tells a local remote from a network one', () => {
  assert.equal(localRemotePath('https://github.com/Final-Factory/ff-factory.git', '/x'), undefined);
  assert.equal(localRemotePath('git@github.com:Final-Factory/ff-factory.git', '/x'), undefined);
  assert.equal(localRemotePath('ssh://host/repo', '/x'), undefined);
  assert.equal(localRemotePath('file:///F:/ffw/repo', '/x'), 'F:/ffw/repo');
  assert.equal(localRemotePath('F:/ffw/sandboxes/slot2', '/x'), path.resolve('/x', 'F:/ffw/sandboxes/slot2'));
  assert.equal(localRemotePath('../sb', path.resolve('/a/b')), path.resolve('/a/sb'));
});

test('w1387: a folder the ledger frees stays KEEP while a git repo in it holds work on no remote; check exits 1 and says why', async (t) => {
  fencedPs(t);
  const { root, tempRoot, facts } = world(t);
  const remotes = path.join(root, 'remotes');
  fs.mkdirSync(remotes);
  // b0b0b0b0's request closed and c1c1c1c1 is an orphan: both DELETE by the ledger (the w1379 control above).
  const closed = path.join(tempRoot, 'ffa-b0b0b0b0');
  const orphan = path.join(tempRoot, 'ffa-c1c1c1c1');
  // b0b0b0b0 left a clone with a report it never committed, as 31ffe8cc's ff clone was kept for.
  const ff = pushedClone(remotes, path.join(closed, 'ff'));
  fs.writeFileSync(path.join(ff, 'report.md'), 'x');
  // c1c1c1c1's clone, three levels down, is pushed and clean: nothing to lose.
  const deep = pushedClone(remotes, path.join(orphan, 'legs', 'leg1', 'game'));
  // The daemon writes its facts after the folders were last written (w3217 keeps a folder written after them).
  facts.at = new Date(Date.now() + 1000).toISOString();

  // w11545: an uncommitted change keeps the folder of a closed request too (w3656 let it go, and edits nobody had saved went with it).
  const rows = await planFolders(facts, { now: Date.now() + 1000 });
  const row = (p: string) => rows.find((r) => norm(r.path) === norm(p))!;
  assert.equal(row(closed).verdict, 'keep', 'a closed request\'s uncommitted change keeps it');
  assert.match(row(closed).why, /1 uncommitted change/);
  assert.equal(row(orphan).verdict, 'delete', 'a pushed, clean clone loses nothing');

  // Unpushed commits, a stash, and a clone nested deeper than the portal's one level each keep it.
  git(ff, 'add', '.');
  git(ff, 'commit', '-q', '-m', 'report');
  const rows2 = await planFolders(facts, { now: Date.now() + 1000 });
  const c2 = rows2.find((r) => norm(r.path) === norm(closed))!;
  assert.equal(c2.verdict, 'keep');
  assert.match(c2.why, /holds a git repo with uncommitted or unpushed work \(.*ff: 1 commit on no remote\)/);
  assert.match(c2.why, /The ledger alone said: no open, stalled or paused request names worker b0b0b0b0/);
  assert.match(renderFolders(rows2, facts), /KEEP .*ffa-b0b0b0b0\n\s+holds a git repo/);
  fs.writeFileSync(path.join(deep, 'a.txt'), 'changed\n');
  git(deep, 'stash', 'push', '-q');
  const o = (await planFolders(facts)).find((r) => norm(r.path) === norm(orphan))!;
  assert.equal(o.verdict, 'keep');
  assert.match(o.why, /game: 1 stash/);

  // `check` on the folder, and on a path inside the clone (the clone around it), says KEEP and exits 1.
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const out: string[] = [];
  const say = (s: string) => void out.push(s);
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  assert.equal(await foldersMain('check', [closed], env, Date.now(), say), 1);
  fs.mkdirSync(path.join(ff, 'notes'));
  fs.writeFileSync(path.join(ff, 'notes', 'brief.md'), 'job brief');
  assert.equal(await foldersMain('check', [path.join(ff, 'notes')], env, Date.now(), say), 1);
  assert.match(out.join(''), /KEEP .*notes\n\s+holds a git repo .*\(around it\)/);
  // An ignored folder inside a closed worker's clone (its Builds/) is in no push: the daemon's own pass keeps it (w11687).
  fs.mkdirSync(path.join(ff, 'Builds', 'x'), { recursive: true });
  assert.equal(await foldersMain('check', [path.join(ff, 'Builds')], env, Date.now(), say), 1, out.join(''));
  assert.match(out.join(''), /KEEP .*Builds\n.*ignored files, which are not pushed \(Builds\/\)/);
});

test("w1387: a sandbox's ignored build output stays deletable though the sandbox's own worktree has work", async (t) => {
  const { root, facts } = world(t);
  const remotes = path.join(root, 'remotes');
  fs.mkdirSync(remotes);
  // slot1 becomes a clone whose Builds/ git ignores, with uncommitted work of its own; its worker's request closes.
  const sb = path.join(root, 'sandboxes', 'slot1');
  const held = path.join(root, 'held');
  fs.renameSync(sb, held);
  pushedClone(remotes, sb);
  fs.renameSync(path.join(held, 'Builds'), path.join(sb, 'Builds'));
  fs.mkdirSync(path.join(sb, 'Builds', 'other'));
  fs.writeFileSync(path.join(sb, 'a.txt'), 'in progress\n');
  const closed = { ...facts, owners: ownersOf([{ id: 'a735f37c', machineSandbox: 'slot1' }], [item('w1332', 'done', ['a735f37c'])]), live: [], resumable: [] };
  const rows = await planFolders(closed);
  assert.equal(rows.find((r) => norm(r.path).endsWith('slot1/builds/other'))!.verdict, 'delete');
});

test('w1755: on a Windows install, ff-leftovers check keeps a path on C: without looking at it', async (t) => {
  const { tempRoot, facts } = world(t);
  const file = path.join(tempRoot, '..', 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify({ ...facts, root: 'V:\\ffw' }));
  const out: string[] = [];
  const code = await foldersMain('check', ['C:\\Users\\loth\\AppData\\Local', '/c/Users/loth/.claude'], { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv, Date.now(), (s) => void out.push(s));
  assert.equal(code, 1);
  const text = out.join('');
  assert.equal(text.match(/^KEEP /gm)?.length, 2, text);
  assert.match(text, /not looked at: off this Windows computer's install drive V:; disk work never reads, measures or touches C: \(w1755\)/);
});

test("w1755: ff-leftovers check of the game's AppData Never Games folder says KEEP: read-only, never deleted", async (t) => {
  const { tempRoot, facts } = world(t);
  const file = path.join(tempRoot, '..', 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify({ ...facts, root: 'V:\\ffw' }));
  const out: string[] = [];
  const env = { FF_CLEANUP_FACTS: file, USERPROFILE: 'C:\\Users\\loth' } as NodeJS.ProcessEnv;
  const code = await foldersMain('check', ['C:\\Users\\loth\\AppData\\LocalLow\\Never Games\\finalfactory\\PlaytestSessions', 'C:\\Users\\loth\\AppData\\LocalLow\\Unity'], env, Date.now(), (s) => void out.push(s));
  assert.equal(code, 1);
  const text = out.join('');
  assert.equal(text.match(/^KEEP /gm)?.length, 2, text);
  assert.match(text, /the game's data folder under AppData \(Never Games\): read-only, never deleted, moved or written by a clean-up \(w1755\)/);
  assert.match(text, /not looked at: off this Windows computer's install drive V:/);
});

/**
 * w2796: `ff-leftovers check` called every V:\ffw\players\slotN-M "not a place with an owner in the ledger", and w2795's worker
 * read the pool's lease files by hand to find nine free slots (about 17 GB). A slot is now judged by its own leases.
 */
test('w2796: a player slot is KEEP while leased, filling or played from, and DELETE when no live lease holds it', async (t) => {
  const { root, facts } = world(t);
  const NOW = Date.now();
  const slot = (name: string, o: { leases?: object[]; marker?: object } = {}) => {
    const d = path.join(root, 'players', name);
    fs.mkdirSync(path.join(d, 'player'), { recursive: true });
    fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(d, 'player', 'FinalFactory.exe'), 'x');
    fs.writeFileSync(path.join(d, 'slot.json'), JSON.stringify(o.marker ?? { state: 'ready', sha: 'abc', used: NOW / 1000 }));
    (o.leases ?? []).forEach((l, i) => fs.writeFileSync(path.join(d, 'leases', `l${i}.json`), JSON.stringify(l)));
    return d;
  };
  const t0 = NOW / 1000;
  const leased = slot('slot0', { leases: [{ pid: 42, host: 'lothdesktop', time: t0 - 60, session: 'a735f37c' }] });
  const dead = slot('slot1', { leases: [{ pid: 7, host: 'lothdesktop', time: t0 - 60 }] });
  const old = slot('slot2-1', { leases: [{ pid: 42, host: 'lothdesktop', time: t0 - 13 * 3600 }] });
  const remote = slot('slot3', { leases: [{ pid: 9, host: 'm5', time: t0 - 600 }] });
  const filling = slot('slot4', { marker: { state: 'filling', filled: t0 - 30 } });
  const played = slot('slot5-2');
  const empty = slot('slot6');
  const ctx = { host: 'lothdesktop', alive: (pid: number) => pid === 42, procs: [`"${path.join(played, 'player', 'FinalFactory.exe')}" -screen-fullscreen 0`] };
  const at = (p: string, c: typeof ctx | undefined = ctx) => judgePath(p, facts, NOW, c);
  assert.equal(at(leased).verdict, 'keep');
  assert.match(at(leased).why, /leased now \(worker a735f37c on lothdesktop pid 42\)/);
  assert.equal(at(remote).verdict, 'keep', "a remote holder's lease holds by its age alone");
  assert.equal(at(filling).verdict, 'keep');
  assert.match(at(filling).why, /filling/);
  assert.equal(at(played).verdict, 'keep');
  assert.match(at(played).why, /running process plays from it/);
  for (const p of [dead, old, empty]) {
    assert.equal(at(p).kind, 'player-slot');
    assert.equal(at(p).verdict, 'delete', p);
    assert.match(at(p).why, /no live lease holds/);
  }
  // A path inside a slot takes the slot's verdict; without the context, or the process list, nothing is deleted.
  assert.equal(at(path.join(dead, 'player', 'FinalFactory.exe')).verdict, 'delete');
  assert.equal(judgePath(dead, facts, NOW).verdict, 'keep');
  assert.equal(at(dead, { ...ctx, procs: undefined as unknown as string[] }).verdict, 'keep');
  assert.equal(judgePath(path.join(root, 'players', 'slots.lock'), facts, NOW, ctx).verdict, 'keep');

  // `folders` lists every slot with its verdict; `check` agrees and exits 1 on a leased one.
  const rows = await planFolders(facts, { now: NOW, sizes: 'none', slots: ctx });
  const slotRows = Object.fromEntries(rows.filter((r) => r.kind === 'player-slot').map((r) => [path.basename(r.path), r.verdict]));
  assert.deepEqual(slotRows, { slot0: 'keep', slot1: 'delete', 'slot2-1': 'delete', slot3: 'keep', slot4: 'keep', 'slot5-2': 'keep', slot6: 'delete' });
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const out: string[] = [];
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  const say = (s: string) => void out.push(s);
  assert.equal(await foldersMain('check', [dead, empty], env, NOW, say, async () => ctx), 0);
  assert.equal(await foldersMain('check', [dead, leased], env, NOW, say, async () => ctx), 1);
  assert.match(out.join(''), /KEEP .*slot0/);
});

/**
 * w3204: on LothDesktop, 2026-11-06, `ff-leftovers folders` listed every player slot DELETE and `check <slot>` answered KEEP
 * "a running process plays from it" for each, one that did not exist included: the process naming the slot was the check's
 * own command line (node leftovers.ts check <slot>). Run as the real command, so the check's own process is in the list.
 */
test('w3204: check, run as the command, judges an idle ready slot DELETE as folders does; its own command line plays from nothing', async (t) => {
  fencedPs(t);
  const { root, facts } = world(t);
  const slotDir = (name: string, leases: object[] = []) => {
    const d = path.join(root, 'players', name);
    fs.mkdirSync(path.join(d, 'player'), { recursive: true });
    fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(d, 'player', 'FinalFactory.exe'), 'x');
    fs.writeFileSync(path.join(d, 'slot.json'), JSON.stringify({ state: 'ready', sha: 'abc', used: Date.now() / 1000 }));
    leases.forEach((l, i) => fs.writeFileSync(path.join(d, 'leases', `l${i}.json`), JSON.stringify(l)));
    return d;
  };
  const idle = slotDir('slot1-1');
  const leased = slotDir('slot4-1', [{ pid: process.pid, host: os.hostname().toLowerCase(), time: Date.now() / 1000 - 60, session: '00981797' }]);
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const cli = path.join(import.meta.dirname, '..', 'machine', 'leftovers.ts');
  const runCli = (...args: string[]) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { env: { ...process.env, FF_CLEANUP_FACTS: file }, encoding: 'utf8' }) };
    } catch (e) {
      return { code: (e as { status: number }).status, out: String((e as { stdout: string }).stdout) };
    }
  };
  const idleCheck = runCli('check', idle);
  assert.equal(idleCheck.code, 0, idleCheck.out);
  assert.match(idleCheck.out, /DELETE .*slot1-1\s+a player slot no live lease holds/);
  const leasedCheck = runCli('check', leased);
  assert.equal(leasedCheck.code, 1, leasedCheck.out);
  assert.match(leasedCheck.out, /KEEP .*slot4-1\s+a player slot leased now \(worker 00981797/);

  // remove-slot, the supported delete: the idle slot is emptied (its folder stays for its path and firewall rule); the leased one is untouched.
  const removed = runCli('remove-slot', idle, leased);
  assert.equal(removed.code, 1, removed.out);
  assert.match(removed.out, /REMOVED .*slot1-1/);
  assert.match(removed.out, /KEEP .*slot4-1\s+not removed: a player slot leased now/);
  assert.deepEqual(fs.readdirSync(idle).sort(), ['leases']);
  assert.ok(fs.existsSync(path.join(leased, 'player', 'FinalFactory.exe')));
  assert.ok(fs.existsSync(path.join(leased, 'slot.json')));
});

test('w3204: slotContext leaves out this process and the shells that ran it, never a player under the slot', async () => {
  const slot = path.join(os.tmpdir(), 'ffw', 'players', 'slot6-0');
  const procs = [
    { pid: 100, ppid: 1, cmd: 'claude.exe' },
    { pid: 200, ppid: 100, cmd: `bash -c "ff-leftovers check ${slot}"` },
    { pid: 250, ppid: 200, cmd: `/bin/sh ff-leftovers check ${slot}` },
    { pid: 300, ppid: 250, cmd: `node --experimental-strip-types leftovers.ts check ${slot}` },
    { pid: 500, ppid: 1, cmd: `"${path.join(slot, 'player', 'FinalFactory.exe')}" -batchmode` },
  ];
  const ctx = await slotContext({ procs: async () => procs, self: 300, callers: [250] });
  assert.deepEqual(ctx.procs, [procs[4]!.cmd], 'the whole chain above the check is left out, the player is not');
  // A lost ppid (an MSYS parent): the shim's caller list still drops the shells.
  const lost = await slotContext({ procs: async () => procs.map((p) => (p.pid === 300 ? { ...p, ppid: 9999 } : p)), self: 300, callers: [250, 200] });
  assert.deepEqual(lost.procs, [procs[4]!.cmd]);
  assert.equal((await slotContext({ procs: async () => { throw new Error('no ps'); } })).procs, undefined);
});

test('w3204: remove-slot refuses a slot a process plays from, a path inside a slot, and anything that is not a slot', async (t) => {
  const { root, facts } = world(t);
  const d = path.join(root, 'players', 'slot2-0');
  fs.mkdirSync(path.join(d, 'player'), { recursive: true });
  fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
  fs.writeFileSync(path.join(d, 'player', 'FinalFactory.exe'), 'x');
  fs.writeFileSync(path.join(d, 'slot.json'), JSON.stringify({ state: 'ready' }));
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  const out: string[] = [];
  const say = (s: string) => void out.push(s);
  const playing = { host: 'lothdesktop', alive: () => false, procs: [`"${path.join(d, 'player', 'FinalFactory.exe')}" -screen-fullscreen 0`] };
  assert.equal(await foldersMain('remove-slot', [d], env, Date.now(), say, async () => playing), 1);
  assert.match(out.join(''), /KEEP .*slot2-0\s+not removed: a player slot no lease holds, but a running process plays from it/);
  assert.ok(fs.existsSync(path.join(d, 'player', 'FinalFactory.exe')));
  // A process that shows up between the two looks: the player folder is put back.
  let looks = 0;
  const late = async () => ({ host: 'lothdesktop', alive: () => false, procs: looks++ ? playing.procs : [] });
  assert.equal(await foldersMain('remove-slot', [d], env, Date.now(), say, late), 1);
  assert.match(out.join(''), /put back/);
  assert.ok(fs.existsSync(path.join(d, 'player', 'FinalFactory.exe')));
  const idle = async () => ({ host: 'lothdesktop', alive: () => false, procs: [] });
  out.length = 0;
  assert.equal(await foldersMain('remove-slot', [path.join(d, 'player'), path.join(root, 'scratch', 'w77-gone')], env, Date.now(), say, idle), 1);
  assert.equal(out.join('').match(/not a player slot folder/g)?.length, 2, out.join(''));
  assert.ok(fs.existsSync(path.join(d, 'player', 'FinalFactory.exe')));
  assert.equal(await foldersMain('remove-slot', [d], env, Date.now(), say, idle), 0);
  assert.deepEqual(fs.readdirSync(d), ['leases']);
});

/**
 * w3217: on LothDesktop, 2026-11-06 17:49, w3213's clean-up (worker 9aad7b21) ran `ff-leftovers folders` 44 s after its
 * session started; the facts it read predated the session, so its own temp folder was DELETE ("no open, stalled or paused
 * request names worker 9aad7b21") and it removed it. A running session's folder is KEEP whatever the facts say.
 */
test("w3217: a running session's ffa folder is KEEP though the facts do not name it: made after them, its own, or its agent host runs", async (t) => {
  const { tempRoot, facts } = world(t);
  // The facts the worker read: written before its session started, naming it nowhere.
  facts.at = new Date(Date.now() - 44_000).toISOString();
  const dir = path.join(tempRoot, 'ffa-9aad7b21');
  fs.mkdirSync(path.join(dir, 'claude'), { recursive: true });
  const now = Date.now();
  const made = judgePath(dir, facts, now);
  assert.equal(made.verdict, 'keep', made.why);
  assert.match(made.why, /after the ledger facts .* were written: they cannot speak for worker 9aad7b21 yet/);
  // Facts written after the folder (a later daemon write that still misses the session): the asking worker and its agent host keep it.
  const later = { ...facts, at: new Date(now + 1000).toISOString() };
  assert.equal(judgePath(dir, later, now + 1000).verdict, 'delete', 'the control: the ledger alone frees it');
  const ctx = { host: 'lothdesktop', alive: () => false, procs: [] as string[] };
  const own = judgePath(dir, later, now + 1000, { ...ctx, self: '9aad7b21' });
  assert.equal(own.verdict, 'keep');
  assert.match(own.why, /your own temp folder/);
  const hosted = judgePath(dir, later, now + 1000, { ...ctx, hosts: ['9aad7b21'] });
  assert.equal(hosted.verdict, 'keep');
  assert.match(hosted.why, /agent host process runs now/);
  // `check` as the clean-up runs it: its own session (FF_SESSION_ID) keeps the folder, exit 1.
  const file = path.join(path.dirname(tempRoot), 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(later));
  const out: string[] = [];
  assert.equal(await foldersMain('check', [dir], { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv, now + 1000, (s) => void out.push(s), async () => ({ ...ctx, self: '9aad7b21' })), 1);
  assert.match(out.join(''), /KEEP .*ffa-9aad7b21\n\s+it is your own temp folder/);
  // `folders` lists it KEEP too.
  const rows = await planFolders(later, { now: now + 1000, slots: { ...ctx, hosts: ['9aad7b21'] } });
  assert.equal(rows.find((r) => norm(r.path) === norm(dir))!.verdict, 'keep');
});

test('w3217: hostSessionsIn reads the agent hosts from their command lines, as LothDesktop shows them', () => {
  const cmds = [
    String.raw`"C:\Program Files\nodejs\node.exe" --experimental-strip-types --disable-warning=ExperimentalWarning D:\work\ffw\daemon\app\machine\agentHost.ts D:\work\ffw\daemon\hosts\9aad7b21`,
    '/usr/bin/node --experimental-strip-types /home/ff/ffw/daemon/app/machine/agentHost.ts /home/ff/ffw/daemon/hosts/1618470e',
    'node machine/leftovers.ts check V:/ffw/tmp/ffa-6a8d9300',
    'node daemon.ts --hosts D:/x/hosts/abcdef12 --other',
  ];
  assert.deepEqual(hostSessionsIn(cmds), ['9aad7b21', '1618470e']);
});

test('w3217: remove-slot takes the slot names check prints and both path styles', async (t) => {
  const { root, facts } = world(t);
  const slot = (name: string) => {
    const d = path.join(root, 'players', name);
    fs.mkdirSync(path.join(d, 'player'), { recursive: true });
    fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(d, 'player', 'FinalFactory.exe'), 'x');
    fs.writeFileSync(path.join(d, 'slot.json'), JSON.stringify({ state: 'ready' }));
    return d;
  };
  const [a, b, c] = [slot('slot3-0'), slot('slot3-1'), slot('slot5-0')];
  assert.equal(slotPathOf('slot3-0', root), path.join(root, 'players', 'slot3-0'));
  assert.equal(slotPathOf(String.raw`players\slot3-0`, root), path.join(root, 'players', 'slot3-0'));
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  const out: string[] = [];
  const idle = async () => ({ host: 'lothdesktop', alive: () => false, procs: [] as string[] });
  // The name as check and folders print it, and players/<name>.
  assert.equal(await foldersMain('remove-slot', ['slot3-0', 'players/slot3-1'], env, Date.now(), (s) => void out.push(s), idle), 0, out.join(''));
  assert.deepEqual(fs.readdirSync(a), ['leases']);
  assert.deepEqual(fs.readdirSync(b), ['leases']);
  // A Windows path with backslashes, as folders prints it there.
  const back = process.platform === 'win32' ? c.replaceAll('/', '\\') : c;
  assert.equal(await foldersMain('remove-slot', [back], env, Date.now(), (s) => void out.push(s), idle), 0, out.join(''));
  assert.deepEqual(fs.readdirSync(c), ['leases']);
  // What a shell left of one ("V:\ffw\players\$s" became V:\ffw\players$s): refused, and the answer says what reached it.
  out.length = 0;
  // On Windows the mangled path keeps the install's own drive and resolves from a folder inside the install, as a worker's
  // shell does: another drive, or C: outside the install, is refused first as off the install drive (w1755).
  const eaten = process.platform === 'win32' ? `${path.parse(root).root.slice(0, 2)}ffwplayersslot3-0` : 'V:ffwplayersslot3-0';
  const was = process.cwd();
  if (process.platform === 'win32') process.chdir(root);
  // Back out before world()'s clean-up removes the folder: Windows will not delete a process's working directory.
  const code = await foldersMain('remove-slot', [`${path.join(root, 'players')}$s`, eaten], env, Date.now(), (s) => void out.push(s), idle).finally(() => process.chdir(was));
  assert.equal(code, 1);
  assert.equal(out.join('').match(/a shell ate its backslashes/g)?.length, 2, out.join(''));
});

test('w3217: check says whether a timed run plays or waits on this machine, for timing/', () => {
  const base = { at: '', connected: true, sandboxes: [], live: [], resumable: [], open: [], closed: [] } as CleanupFacts;
  assert.match(judgeTiming({ ...base, timedRuns: ['t42'] }), /timed run\(s\) t42 play or wait here now and use it/);
  assert.match(judgeTiming({ ...base, timedRuns: [] }), /no timed run plays or waits here now/);
  assert.match(judgeTiming(base), /did not say which timed runs/);
});

// ffa-f1beecb0 on LothDesktop, 2026-11-08: a closed worker's folder held build-player-restore-* folders whose .git had loose
// objects only (no HEAD, no refs). The daemon's pass judged it DELETE, `ff-leftovers check` KEEP ("its git state could not be
// read"). check now judges a closed worker's folder as the pass does (w3707).
test('w3707, w11545: ff-leftovers check keeps a closed worker folder whose .git git cannot read, frees it without one, and keeps unpushed commits', async (t) => {
  fencedPs(t);
  const { root, tempRoot, facts } = world(t);
  const closed = path.join(tempRoot, 'ffa-b0b0b0b0');
  const objects = path.join(closed, 'build-player-restore-1', '.git', 'objects', 'ab');
  fs.mkdirSync(objects, { recursive: true });
  fs.writeFileSync(path.join(objects, 'cdef'), 'x');
  fs.writeFileSync(path.join(closed, 'build-player-restore-1', 'Player.log'), 'log');
  facts.at = new Date(Date.now() + 1000).toISOString();
  const file = path.join(root, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(facts));
  const out: string[] = [];
  const env = { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv;
  // A git that fails says nothing of what is in the clone (w11545): until then this was DELETE.
  assert.equal(await foldersMain('check', [closed], env, Date.now(), (s) => void out.push(s)), 1, out.join(''));
  assert.match(out.join(''), /^KEEP .*ffa-b0b0b0b0/m);
  assert.equal((await planFolders(facts, { now: Date.now() + 1000 })).find((r) => norm(r.path) === norm(closed))!.verdict, 'keep');
  fs.rmSync(path.join(closed, 'build-player-restore-1', '.git'), { recursive: true });
  const listed = async () => (await planFolders(facts, { now: Date.now() + 1000 })).find((r) => norm(r.path) === norm(closed))!;
  // What is left is a file in no repository, which the daemon's own pass keeps too (w11687).
  assert.match((await listed()).why, /files in no git repository \(.*Player\.log\)/);
  assert.equal((await listed()).verdict, 'keep');
  fs.rmSync(path.join(closed, 'build-player-restore-1', 'Player.log'));
  assert.equal((await listed()).verdict, 'delete', 'the listing agrees');

  // A clone with a commit on no remote in the same folder still keeps it, in check and in the listing.
  const remotes = path.join(root, 'remotes');
  fs.mkdirSync(remotes);
  const ff = pushedClone(remotes, path.join(closed, 'ff'));
  fs.writeFileSync(path.join(ff, 'report.md'), 'x');
  git(ff, 'add', '.');
  git(ff, 'commit', '-q', '-m', 'report');
  facts.at = new Date(Date.now() + 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(facts));
  out.length = 0;
  assert.equal(await foldersMain('check', [closed], env, Date.now(), (s) => void out.push(s)), 1);
  assert.match(out.join(''), /ff: 1 commit on no remote/);
});

/**
 * w4394: `ff-leftovers remove <path>` deletes only what `check` judges DELETE, inside the install folder. On the m3,
 * 2026-11-16, w4391's clean-up found tmp/ffa-0fed07fc (18 GB) and tmp/ffa-5a411a7b both DELETE and could remove neither:
 * there was only remove-slot, and the harness rightly denies a raw `rm -rf`. Fixtures only: no real folder or process.
 */
function removeWorld(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  const daemon = path.join(w.root, 'daemon');
  fs.mkdirSync(daemon);
  const file = path.join(daemon, 'cleanup-facts.json');
  fs.writeFileSync(file, JSON.stringify(w.facts));
  const log = path.join(w.root, 'logs', 'removed.jsonl');
  const env = { FF_CLEANUP_FACTS: file, FF_LEFTOVERS_REMOVE_LOG: log } as NodeJS.ProcessEnv;
  const out: string[] = [];
  const idle = async () => ({ host: 'lothdesktop', alive: () => false, procs: [] as string[] });
  const remove = (...paths: string[]) => foldersMain('remove', paths, env, Date.now(), (s) => void out.push(s), idle);
  return { ...w, daemon, log, out, remove };
}

test('w4394: remove deletes a DELETE folder, measures it and logs it', async (t) => {
  fencedPs(t);
  const { tempRoot, log, out, remove } = removeWorld(t);
  const closed = path.join(tempRoot, 'ffa-b0b0b0b0');
  assert.equal(await remove(closed), 0, out.join(''));
  assert.equal(fs.existsSync(closed), false);
  assert.match(out.join(''), /^REMOVED .*ffa-b0b0b0b0\n\s+0 MB freed; .*requests are closed/m);
  const line = JSON.parse(fs.readFileSync(log, 'utf8').trim());
  assert.equal(norm(line.path), norm(closed));
  assert.equal(line.bytes, 100);
});

test('w4394: remove refuses a KEEP folder: a stopped worker on an open request, and a running one', async (t) => {
  const { tempRoot, log, out, remove } = removeWorld(t);
  const stalled = path.join(tempRoot, 'ffa-a735f37c');
  const live = path.join(tempRoot, 'ffa-d2d2d2d2');
  assert.equal(await remove(stalled, live), 1);
  assert.match(out.join(''), /KEEP .*ffa-a735f37c\n\s+not removed: .*w1332 \(stalled\)/);
  assert.match(out.join(''), /KEEP .*ffa-d2d2d2d2\n\s+not removed:/);
  assert.ok(fs.existsSync(path.join(stalled, 'builds', 'node_modules', 'player.bin')));
  assert.ok(fs.existsSync(path.join(live, 'builds', 'node_modules', 'player.bin')));
  assert.equal(fs.existsSync(log), false, 'nothing removed, nothing logged');
});

test('w4394: remove refuses outside the install folder, the folder itself, its top folders, the main clone, the daemon and a slot', async (t) => {
  const { root, tempRoot, daemon, out, remove } = removeWorld(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w4394-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  // A folder of the main clone named for a closed request: `check` judges such names by the ledger, remove never takes the clone.
  const clone = path.join(root, 'repo', 'specs', 'w900-old');
  fs.mkdirSync(clone, { recursive: true });
  const slot = path.join(root, 'players', 'slot2-0');
  fs.mkdirSync(slot, { recursive: true });
  assert.equal(await remove(outside, root, tempRoot, clone, daemon, slot), 1);
  const text = out.join('');
  assert.equal(text.match(/^KEEP /gm)?.length, 6, text);
  assert.doesNotMatch(text, /REMOVED/);
  assert.match(text, /outside the worker install folder/);
  assert.match(text, /a top folder of the install folder \(tmp\)/);
  assert.match(text, /main clone/);
  assert.match(text, /daemon's folder/);
  // An empty slot goes to remove-slot's judgement since w5168: nothing to free, kept.
  assert.match(text, /an empty player slot/);
  for (const p of [outside, clone, daemon, slot, tempRoot]) assert.ok(fs.existsSync(p), p);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')));
});

test('w4394: remove refuses a link and a path through a link that escapes, and a delete never follows a link inside', async (t) => {
  const { tempRoot, out, remove } = removeWorld(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w4394-escape-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.mkdirSync(path.join(outside, 'inner'));
  fs.writeFileSync(path.join(outside, 'inner', 'precious.txt'), 'x');
  const orphan = path.join(tempRoot, 'ffa-c1c1c1c1');
  const link = path.join(orphan, 'builds', 'node_modules', 'escape');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await remove(link, path.join(link, 'inner')), 1);
  assert.match(out.join(''), /KEEP .*escape\n\s+not removed: a symbolic link or junction/);
  assert.match(out.join(''), /KEEP .*inner\n\s+not removed: a path through a link to .*outside the worker install folder/);
  assert.ok(fs.existsSync(path.join(outside, 'inner', 'precious.txt')));
  // The orphan's folder is DELETE: removing it unlinks the link and leaves its target whole.
  out.length = 0;
  assert.equal(await remove(orphan), 0, out.join(''));
  assert.equal(fs.existsSync(orphan), false);
  assert.ok(fs.existsSync(path.join(outside, 'inner', 'precious.txt')), 'the target outside survives');
});

test('w4394: on a Windows install, remove refuses a C: path without looking at it', async () => {
  const facts = { at: new Date().toISOString(), connected: true, root: 'V:/ffw', tempRoot: 'V:/ffw/tmp', sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date().toISOString() } as CleanupFacts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w4394-win-'));
  try {
    const file = path.join(dir, 'cleanup-facts.json');
    fs.writeFileSync(file, JSON.stringify(facts));
    const out: string[] = [];
    const idle = async () => ({ host: 'lothdesktop', alive: () => false, procs: [] as string[] });
    assert.equal(await foldersMain('remove', ['C:/Users/someone/AppData/Local/Temp/x'], { FF_CLEANUP_FACTS: file } as NodeJS.ProcessEnv, Date.now(), (s) => void out.push(s), idle), 1);
    assert.match(out.join(''), /install drive V:.*w1755/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * w5168: in w5165 (LothDesktop, 2026-11-23) `folders` listed 12 player slots as DELETE at 1.3 GB each (15.7 GB), `remove`
 * refused every one (only remove-slot took them), emptying them freed almost nothing (their files were hard links to a build
 * that still exists), and the 12 emptied slots stayed DELETE rows at 0 MB. Fixtures with real hard links on a temp folder.
 */
const MB = 1_048_576;

/** A kept build (outside every candidate) and a player slot whose exe is a hard link to it, plus `own` bytes of its own. */
function linkedSlot(root: string, name: string, own = 0) {
  const build = path.join(root, 'nightly', 'build-abc');
  fs.mkdirSync(build, { recursive: true });
  const exe = path.join(build, 'FinalFactory.exe');
  if (!fs.existsSync(exe)) fs.writeFileSync(exe, Buffer.alloc(MB));
  const d = path.join(root, 'players', name);
  fs.mkdirSync(path.join(d, 'player'), { recursive: true });
  fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
  fs.linkSync(exe, path.join(d, 'player', 'FinalFactory.exe'));
  if (own) fs.writeFileSync(path.join(d, 'player', 'own.dat'), Buffer.alloc(own));
  fs.writeFileSync(path.join(d, 'slot.json'), JSON.stringify({ state: 'ready', sha: 'abc', used: Date.now() / 1000 }));
  return { d, exe };
}

const idleSlots = { host: 'lothdesktop', alive: () => false, procs: [] as string[] };

test('w5168: freeableBytes counts a hard-linked file only when every link is deleted, alone and together', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w5168-links-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['a', 'b', 'a/inner']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'shared'), Buffer.alloc(3000));
  fs.linkSync(path.join(dir, 'a', 'shared'), path.join(dir, 'b', 'shared'));
  fs.writeFileSync(path.join(dir, 'a', 'inner', 'own'), Buffer.alloc(500));
  const [a, b, inner] = ['a', 'b', 'a/inner'].map((d) => path.join(dir, d));
  const all = await freeableBytes([a!, b!, inner!]);
  assert.deepEqual(all.each, [{ bytes: 3500, freed: 500 }, { bytes: 3000, freed: 0 }, { bytes: 500, freed: 500 }], 'alone, neither folder frees the shared file');
  assert.deepEqual(all.together, { bytes: 6500, freed: 3500 }, 'together both links go, so it is freed once; a/inner, inside a, is not counted twice');
  const oneSide = await freeableBytes([a!, b!], { inTotal: [true, false] });
  assert.deepEqual(oneSide.together, { bytes: 3500, freed: 500 }, 'b is kept: its link keeps the file');
});

test('w5168: folders sizes a slot by what removing it frees, shows its hard links apart, and the total too', async (t) => {
  const { root, facts } = world(t);
  const { d } = linkedSlot(root, 'slot1-0', 2000);
  const rows = await planFolders(facts, { slots: idleSlots });
  const slot = rows.find((r) => norm(r.path) === norm(d))!;
  assert.equal(slot.verdict, 'delete', slot.why);
  assert.equal(slot.bytes, 2000 + fs.statSync(path.join(d, 'slot.json')).size, 'only its own files free anything');
  assert.equal(slot.linked, MB, 'the exe is a link to the kept build');
  assert.match(slot.why, /`ff-leftovers remove <slot>`/, 'the row names the command that removes it');
  const del = rows.filter((r) => r.verdict === 'delete');
  assert.equal(rows.freed, del.reduce((n, r) => n + (r.bytes ?? 0), 0));
  assert.equal(rows.linked, MB);
  const text = renderFolders(rows, facts);
  assert.match(text, /DELETE  0 MB, \+1 MB hard-linked to files kept elsewhere, not freed  .*slot1-0/);
  assert.match(text, /deletable \(0 MB freed by deleting them all, \+1 MB hard-linked/);
  assert.match(text, /Delete every DELETE row, player slots included, with `ff-leftovers remove <path>/);
});

test('w5168: remove empties a DELETE player slot as remove-slot does, reports what it freed, and the empty slot leaves folders', async (t) => {
  const { root, facts, log, out, remove } = removeWorld(t);
  const { d, exe } = linkedSlot(root, 'slot3-0', 4000);
  assert.equal(await remove(path.join(d, 'player')), 1);
  assert.match(out.join(''), /KEEP .*player\n\s+not removed: inside a player slot: remove the slot itself/);
  out.length = 0;
  assert.equal(await remove(d), 0, out.join(''));
  assert.match(out.join(''), /^REMOVED .*slot3-0\n\s+0 MB freed \(1 MB more were hard links to files kept elsewhere, a build, so not freed\); the folder stays empty/m);
  assert.deepEqual(fs.readdirSync(d), ['leases'], 'emptied, its folder and leases/ kept for its path and firewall rule');
  assert.ok(fs.existsSync(exe), 'the build it linked to is untouched');
  const line = JSON.parse(fs.readFileSync(log, 'utf8').trim());
  assert.equal(norm(line.path), norm(d));
  assert.equal(line.bytes, 4000, 'the log records the bytes freed, not the links');

  // Emptied, the slot is no DELETE row any more: folders leaves it out and says so, check keeps it, remove refuses it.
  const rows = await planFolders(facts, { slots: idleSlots });
  assert.equal(rows.find((r) => norm(r.path) === norm(d)), undefined);
  assert.equal(rows.emptySlots, 1);
  assert.match(renderFolders(rows, facts), /1 empty player slot\(s\) not listed: nothing to free/);
  assert.deepEqual(judgePath(d, facts, Date.now(), idleSlots), { path: d, kind: 'player-slot', verdict: 'keep', why: EMPTY_SLOT_WHY });
  out.length = 0;
  assert.equal(await remove(d), 1);
  assert.match(out.join(''), /KEEP .*slot3-0\n\s+not removed: an empty player slot/);
});

const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;

test('w9768: remove does not touch a DELETE row this worker cannot write and names the daemon pass as its route', { skip: process.platform === 'win32' || asRoot ? 'POSIX permissions as a non-root user' : false }, async (t) => {
  const { tempRoot, log, out, remove } = removeWorld(t);
  const closed = path.join(tempRoot, 'ffa-b0b0b0b0');
  // A read-only folder answers the probe as m5's fence did (EPERM there, EACCES here): no entry inside can be unlinked.
  fs.chmodSync(closed, 0o555);
  const before = fs.readdirSync(closed).sort();
  const code = await remove(closed).finally(() => fs.chmodSync(closed, 0o755));
  assert.equal(code, 1, out.join(''));
  assert.match(out.join(''), /KEEP .*ffa-b0b0b0b0\n\s+not removed: this worker cannot write here \(EACCES.*the FF Factory daemon runs outside the fence.*machine_cleanup.*\(w9768\)/);
  assert.doesNotMatch(out.join(''), /failed part-way/);
  assert.deepEqual(fs.readdirSync(closed).sort(), before, 'nothing inside was removed, and no probe folder was left');
  assert.equal(fs.existsSync(log), false);
});
