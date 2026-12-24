/** w11039: git that could not run, or failed once, is no answer: the repository stays for that pass and is judged again. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failGitForTests, GIT_NOT_RUN, GIT_REFUSED, localWorkWhy, planCleanup, unpushedWorkWhy, type CleanupGuard } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** What a git call that did not run looks like: not startable (no memory, no handles), ended by a signal, no room for its output. */
const FAULTS: [string, () => Error][] = [
  ['not startable', () => Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN', syscall: 'spawn git' })],
  ['ended from outside', () => Object.assign(new Error('Command failed: git'), { code: null, signal: 'SIGKILL', killed: false })],
  ['a Windows start failure', () => Object.assign(new Error('Command failed: git'), { code: 3221225794 })],
];
/** A failure that git reports itself but would not repeat. */
const ONCE = () => Object.assign(new Error('Command failed: git'), { code: 128, stderr: 'fatal: unable to read a file' });

function place(t: TestContext): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11039-')));
  t.after(() => {
    failGitForTests();
    faults.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}
const commit = (dir: string, m: string) => git(dir, 'commit', '-q', '--allow-empty', '-m', m);
/** A finished clone of a kept `<at>/<name>-up.git`. */
function clone(up: string, dir: string): string {
  fs.mkdirSync(up, { recursive: true });
  git(up, 'init', '-q', '--bare', '-b', 'main', 'r.git');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'one');
  git(dir, 'remote', 'add', 'origin', path.join(up, 'r.git'));
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}
/** Every place unpushed work can lie, one repository each. */
function shapes(root: string): [string, string][] {
  const make = (n: string) => clone(path.join(root, 'up', n), path.join(root, 'r', n));
  const head = make('head');
  commit(head, 'work');
  const branch = make('branch');
  git(branch, 'checkout', '-q', '-b', 'side');
  commit(branch, 'work');
  git(branch, 'checkout', '-q', 'main');
  const tag = make('tag');
  git(tag, 'checkout', '-q', '--detach');
  commit(tag, 'work');
  git(tag, 'tag', 'kept');
  git(tag, 'checkout', '-q', 'main');
  const stash = make('stash');
  fs.writeFileSync(path.join(stash, 'f'), 'x');
  git(stash, 'add', 'f');
  git(stash, 'stash', '-q');
  const tree = make('worktree');
  git(tree, 'worktree', 'add', '-q', '--detach', path.join(root, 'wt'));
  commit(path.join(root, 'wt'), 'work');
  const sub = make('sub');
  git(sub, 'submodule', 'add', '-q', path.join(root, 'up', 'head', 'r.git'), 'inner');
  git(sub, 'commit', '-qm', 'sub');
  git(sub, 'push', '-q', 'origin', 'main');
  commit(path.join(sub, 'inner'), 'work');
  const bare = path.join(root, 'r', 'bare.git');
  git(root, 'clone', '-q', '--bare', head, bare);
  git(bare, 'remote', 'remove', 'origin');
  return [['head', head], ['branch', branch], ['tag', tag], ['stash', stash], ['worktree', tree], ['submodule', sub], ['bare', bare]];
}
type Fault = (args: string[]) => Error | undefined;
/** Faults by the repository they are for, so that several are judged at once. */
const faults = new Map<string, Fault>();
/** Runs `check` of the repository `name` once for each git call it makes, with `fault` given to that call (and to its retry when `stays`). */
async function eachCall(name: string, check: () => Promise<string | undefined>, fault: () => Error, stays: boolean, seen: (why: string | undefined, call: string) => void): Promise<number> {
  failGitForTests((args) => {
    for (const [n, f] of faults) if (args.some((a) => a.split(/[\\/]/).includes(n))) return f(args);
    return undefined;
  });
  // Starting git takes ten times as long on Windows, where every third call stands for the rest.
  for (let n = 1; ; n += process.platform === 'win32' ? 3 : 1) {
    let at = 0;
    let hit = '';
    faults.set(name, (args) => {
      at++;
      if (at === n) hit = args.join(' ');
      return at === n || (stays && hit && args.join(' ') === hit) ? fault() : undefined;
    });
    const why = await check().finally(() => faults.delete(name));
    if (!hit) return n - 1;
    seen(why, `call ${n}: git ${hit}`);
  }
}
const checks = { unpushedWorkWhy, localWorkWhy };
/** localWorkWhy asks the same questions through the same code, so two shapes are enough for it. */
const both = (name: string) => Object.entries(checks).filter(([fn]) => fn === 'unpushedWorkWhy' || name === 'head' || name === 'worktree');

test('w11039: whichever git call fails once, a repository with unpushed work stays', async (t) => {
  await Promise.all(shapes(place(t)).map(async ([name, dir]) => {
    for (const [fn, why] of both(name)) {
      const plain = await why(dir);
      assert.ok(plain, `${name} ${fn}: has work`);
      const calls = await eachCall(path.basename(dir), () => why(dir), ONCE, false, (got, call) => assert.ok(got, `${name} ${fn} ${call}`));
      assert.ok(calls > 1, `${name} ${fn}: ${calls} calls`);
    }
  }));
});

test('w11039: whichever git call cannot run, a repository with unpushed work stays', async (t) => {
  await Promise.all(shapes(place(t)).map(async ([name, dir], i) => {
    const [kind, fault] = FAULTS[i % FAULTS.length]!;
    for (const [fn, why] of both(name)) {
      await eachCall(path.basename(dir), () => why(dir), fault, true, (got, call) => assert.ok(got, `${name} ${fn} ${kind} ${call}`));
    }
  }));
});

test('w11039: a finished clone is said to be unjudged, never to hold work, and is freed on the next pass', async (t) => {
  const root = place(t);
  const dir = clone(path.join(root, 'up'), path.join(root, 'done'));
  for (const [kind, fault] of FAULTS) {
    for (const [fn, why] of Object.entries(checks)) {
      failGitForTests(fault);
      const got = await why(dir).finally(() => failGitForTests());
      assert.ok(got?.includes(GIT_NOT_RUN), `${fn} ${kind}: ${got}`);
      assert.equal(await why(dir), undefined, `${fn} after ${kind}`);
      if (kind === 'not startable') await eachCall('done', () => why(dir), fault, false, (g, call) => assert.equal(g, undefined, `${fn} ${kind} once, ${call}`));
    }
  }
});

test('w11039: a clone git itself cannot read is still no work', async (t) => {
  const root = place(t);
  const dir = clone(path.join(root, 'up'), path.join(root, 'broken'));
  fs.rmSync(path.join(dir, '.git', 'HEAD'));
  assert.equal(await unpushedWorkWhy(dir), undefined);
});

test('w11039: a closed worker\'s temp folder stays while git cannot run, says why, and goes on the next pass', async (t) => {
  const root = place(t);
  const tmp = path.join(root, 'tmp');
  const s = path.join(tmp, 'ffa-0a1b2c3d');
  clone(path.join(root, 'up'), path.join(s, 'work', 'clone'));
  const plan = () => planInstallLeftovers({
    root, sandboxes: [], tempRoots: [tmp], guard: { keep: [], inUse: [], resumable: [], home: path.join(root, 'home') },
    procs: [], skipFfuSlots: true, closed: [s], settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
  });
  failGitForTests(FAULTS[0]![1]);
  const held = await plan().finally(() => failGitForTests());
  assert.deepEqual(held.items.map((i) => i.path), []);
  assert.ok(held.listed.some((l) => l.why.includes('could not be judged on this pass')), held.listed.map((l) => l.why).join('; '));
  assert.ok((await plan()).items.some((i) => i.path === s));
});

test('w11039: one repository whose check throws stays and does not stop the pass', async (t) => {
  const root = place(t);
  const old = path.join(root, 'old');
  for (const n of ['a-bad', 'b-good']) clone(path.join(root, 'up', n), path.join(old, n));
  git(old, 'clone', '-q', '--bare', path.join(root, 'up', 'a-bad', 'r.git'), 'a-bare.git');
  fs.mkdirSync(path.join(old, 'c-plain'));
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home') };
  const plan = async () =>
    (await planCleanup({ rules: [{ id: 'temp-old', dir: old, olderThanHours: 1, what: 'old', repos: 'pushed' }], guard, now: Date.now() + 48 * 3_600_000 })).map((i) => path.basename(i.path)).sort();
  // The first throws where nothing expects it; the bare one's git folder cannot be asked for, which ended the whole pass.
  failGitForTests((args) => {
    if (args.some((a) => a.includes('a-bad'))) throw new Error('planted');
    return args.some((a) => a.includes('a-bare')) && args.includes('rev-parse') ? ONCE() : undefined;
  });
  assert.deepEqual(await plan().finally(() => failGitForTests()), ['b-good', 'c-plain']);
  assert.deepEqual(await plan(), ['a-bad', 'a-bare.git', 'b-good', 'c-plain']);
});

test('w11039: a repository with commits that git refuses one question about stays, and is not remembered as judged', async (t) => {
  const root = place(t);
  const make = (n: string) => {
    const d = clone(path.join(root, 'up', n), path.join(root, n));
    commit(d, 'work');
    return d;
  };
  const ways: [string, (d: string) => void][] = [
    ['an empty tracking ref', (d) => fs.writeFileSync(path.join(d, '.git', 'refs', 'remotes', 'origin', 'main'), '')],
    ['a branch that names a missing object', (d) => fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'gone'), `${'1'.repeat(40)}\n`)],
    ['a HEAD git may not read', (d) => { fs.rmSync(path.join(d, '.git', 'HEAD')); fs.mkdirSync(path.join(d, '.git', 'HEAD')); }],
    ['a branch file a crash zeroed', (d) => { fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), '\0'.repeat(41)); fs.rmSync(path.join(d, '.git', 'refs', 'remotes'), { recursive: true }); }],
    ['a broken config line', (d) => fs.appendFileSync(path.join(d, '.git', 'config'), '[core\n')],
  ];
  for (const [name, set] of ways) {
    const d = make(name.replace(/ /g, '-'));
    set(d);
    assert.ok(await unpushedWorkWhy(d), name);
  }
  const d = make('lasting');
  failGitForTests((a) => (a.includes('rev-list') || a.includes('for-each-ref') ? Object.assign(new Error('x'), { code: 128, stderr: "fatal: detected dubious ownership in repository" }) : undefined));
  assert.equal(await unpushedWorkWhy(d).finally(() => failGitForTests()), GIT_REFUSED);
  // Ended from outside on Windows: exit code 1 and not a word.
  failGitForTests(() => Object.assign(new Error('x'), { code: 1, stderr: '' }));
  assert.ok((await unpushedWorkWhy(d).finally(() => failGitForTests()))?.includes(GIT_NOT_RUN));
  // An empty repository has nothing to lose, though git cannot count from its HEAD.
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q');
  fs.appendFileSync(path.join(empty, '.git', 'config'), '[core\n');
  assert.equal(await unpushedWorkWhy(empty), undefined);
});

test('w11039: the rescue of closed workers\' clones leaves one git could not be run for alone', async (t) => {
  const root = place(t);
  const tmp = path.join(root, 'tmp');
  const s = path.join(tmp, 'ffa-0a1b2c3d');
  const c = clone(path.join(root, 'up'), path.join(s, 'clone'));
  commit(c, 'work');
  const said: string[] = [];
  failGitForTests(FAULTS[0]![1]);
  const done = await sweepClosedClones({
    root, tempRoots: [tmp], closed: [s], act: true, low: false, still: () => true, user: async () => undefined, isPrivate: async () => true, rescue: async () => assert.fail('rescued'), guard: () => undefined, size: async () => 1, log: (l: string) => said.push(l), now: () => Date.now() + 96 * 3_600_000,
  }).finally(() => failGitForTests());
  assert.deepEqual(done, []);
  assert.ok(fs.existsSync(c));
  assert.ok(said.some((l) => l.includes('stays for this pass')), said.join('; '));
});
