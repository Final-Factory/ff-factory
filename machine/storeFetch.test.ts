import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run, type RunResult } from '../server/proc.ts';
import { fetchStore, StoreFetcher, type StoreFetchResult } from './storeFetch.ts';

// w7744: the shared store fetches origin itself (slot repos' fetches no longer move its refs) and warns when it cannot.

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

/** An "origin" with a commit on master, a work clone to push from, and a bare store cloned from origin as BEAST's is. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-fetch-'));
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  const store = path.join(dir, 'store');
  sh(dir, 'init', '--quiet', '--bare', '--initial-branch=master', origin);
  sh(dir, 'clone', '--quiet', origin, work);
  sh(work, 'checkout', '--quiet', '-b', 'master');
  const commit = (msg: string) => {
    fs.writeFileSync(path.join(work, 'f.txt'), msg);
    sh(work, 'add', 'f.txt');
    sh(work, 'commit', '--quiet', '-m', msg);
    sh(work, 'push', '--quiet', 'origin', 'master');
    return sh(work, 'rev-parse', 'HEAD');
  };
  const first = commit('one');
  // A bare clone has no remote.origin.fetch: fetchStore names its refspec. The store's own master is deleted, as on BEAST
  // ("no commits yet"), and origin/master is set by hand at the first commit (the stale 11-26 state).
  sh(dir, 'clone', '--quiet', '--bare', origin, store);
  sh(store, 'update-ref', 'refs/remotes/origin/master', first);
  sh(store, 'update-ref', '-d', 'refs/heads/master');
  const git = (args: string[]): Promise<RunResult> => run('git', ['-C', store, ...args], { timeoutMs: 60_000 });
  return { dir, origin, store, commit, first, git };
}

test('fetchStore moves origin/master to origin\'s newest and makes the bare store\'s missing master there', async () => {
  const f = fixture();
  try {
    const second = f.commit('two');
    const res = await fetchStore(f.git);
    assert.equal(res.ok, true, res.line);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), second);
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/master'), second, 'the missing master is made at origin/master');
    assert.match(res.line, /made master at origin\/master/);
    // A later commit: master only lagged, so it moves up with origin/master.
    const third = f.commit('three');
    assert.equal((await fetchStore(f.git)).ok, true);
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/master'), third);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('fetchStore never moves a store branch that has commits origin lacks', async () => {
  const f = fixture();
  try {
    const kept = sh(f.store, 'commit-tree', '-p', f.first, '-m', 'kept', sh(f.store, 'rev-parse', `${f.first}^{tree}`));
    sh(f.store, 'update-ref', 'refs/heads/master', kept);
    f.commit('two');
    assert.equal((await fetchStore(f.git)).ok, true);
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/master'), kept);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('fetchStore says why when origin cannot be fetched', async () => {
  const f = fixture();
  try {
    sh(f.store, 'remote', 'set-url', 'origin', path.join(f.dir, 'gone.git'));
    const res = await fetchStore(f.git);
    assert.equal(res.ok, false);
    assert.match(res.line, /git fetch origin failed/);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), f.first, 'nothing moved');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('StoreFetcher runs when due, warns on the first failure, again only after warnAgainMs, and says when it works again', async () => {
  let now = 0;
  let fail = true;
  const logs: string[] = [];
  const warns: string[] = [];
  let locked = 0;
  const git = async (args: string[]): Promise<RunResult> => {
    if (args.includes('fetch')) return fail ? { code: 128, stdout: '', stderr: 'fatal: could not read Username for \'https://github.com\'' } : { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/master')) return { code: 0, stdout: 'abcdef0123456789\n', stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
  const f = new StoreFetcher({
    git,
    lock: async (fn) => {
      locked += 1;
      return fn();
    },
    now: () => now,
    log: (l) => logs.push(l),
    warn: (t) => warns.push(t),
    firstMs: 100,
    everyMs: 1000,
    warnAgainMs: 5000,
  });
  assert.equal(f.maybeRun(), undefined, 'not due before firstMs');
  now = 100;
  let r = (await f.maybeRun()) as StoreFetchResult;
  assert.equal(r.ok, false);
  assert.equal(locked, 1, 'under the main clone\'s lock');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /warning: the main clone could not fetch origin \(1 in a row.*could not read Username/);
  assert.equal(f.maybeRun(), undefined, 'not due again before everyMs');
  now = 1100;
  await f.maybeRun();
  assert.equal(warns.length, 1, 'the second failure is logged, not warned again');
  assert.equal(logs.filter((l) => l.startsWith('warning:')).length, 2);
  now = 5100;
  await f.maybeRun();
  assert.equal(warns.length, 2, 'warned again after warnAgainMs');
  assert.match(warns[1], /3 in a row/);
  fail = false;
  now = 6100;
  r = (await f.maybeRun()) as StoreFetchResult;
  assert.equal(r.ok, true);
  assert.equal(warns.length, 3);
  assert.match(warns[2], /works again after 3 failed fetches: origin\/master abcdef0123/);
  now = 7100;
  await f.maybeRun();
  assert.equal(warns.length, 3, 'a working fetch warns nothing');
});

test('StoreFetcher reports a fetch that threw as a failure, and one fetch at a time', async () => {
  let now = 0;
  const warns: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((res) => (release = res));
  const f = new StoreFetcher({
    git: async () => {
      await gate;
      throw new Error('spawn git ENOENT');
    },
    lock: (fn) => fn(),
    now: () => now,
    log: () => undefined,
    warn: (t) => warns.push(t),
    firstMs: 0,
    everyMs: 10,
  });
  const p = f.maybeRun();
  assert.ok(p);
  now = 100;
  assert.equal(f.maybeRun(), undefined, 'a running fetch is not started again');
  release();
  const r = await p;
  assert.equal(r?.ok, false);
  assert.match(warns[0], /the fetch threw: spawn git ENOENT/);
});

test('StoreFetcher never rejects when its log or warning throws, and fetches again when due', async () => {
  let now = 0;
  let fetches = 0;
  const f = new StoreFetcher({
    git: async (args) => {
      if (args.includes('fetch')) fetches += 1;
      return { code: 128, stdout: '', stderr: 'fatal: nope' };
    },
    lock: (fn) => fn(),
    now: () => now,
    log: () => {
      throw new Error('log is gone');
    },
    warn: () => {
      throw new Error('portal is gone');
    },
    firstMs: 0,
    everyMs: 10,
  });
  const r = await f.maybeRun();
  assert.equal(r?.ok, false);
  now = 10;
  await f.maybeRun();
  assert.equal(fetches, 2);
});
