/** w11039: git that could not run, or failed once, is no answer: the repository stays for that pass and is judged again. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { failGitForTests, GIT_NOT_RUN, GIT_REFUSED, planCleanup, unpushedWorkWhy, type CleanupGuard } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { both, checks, eachCall, FAULTS, ONCE, place, repositories } from './testGitFaults.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const { clone, commit, shapes } = repositories(git);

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
