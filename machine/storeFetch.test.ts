import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run, type RunResult } from '../server/proc.ts';
import { fetchStore, StoreFetcher, type StoreFetchResult, type StoreNet } from './storeFetch.ts';
import type { RawGit } from '../server/isolatedFetch.ts';
import { pool, ready, repos, until } from '../server/machineSandboxesTestKit.ts';

/**
 * w7773: the remote guard lets local origins through only where a test sets this (server/testLocalRemotes.ts, which the
 * test kit imports). The fixture's origin is a local bare repository, so the fetch tests turn it on, and the guard's own
 * tests turn it off to see what a daemon sees.
 */
const localRemotes = (on: boolean) => ((globalThis as { ffTestLocalRemotes?: boolean }).ffTestLocalRemotes = on);
const GITHUB = 'https://github.com/Final-Factory/FinalFactory.git';
/** Answers the guard's reads (`git remote`, `git remote get-url`) as a store whose origin is `url`. */
const remoteAnswer = (args: string[], url: string): RunResult | undefined => {
  if (args[0] !== 'remote') return undefined;
  if (args.length === 1) return { code: 0, stdout: 'origin\n', stderr: '' };
  return { code: 0, stdout: `${url}\n`, stderr: '' };
};

const OK: RunResult = { code: 0, stdout: '', stderr: '' };

/**
 * w7790: the store's fetch runs in a git folder of its own with an unbound git (`raw`). For fake stores: `fetch` answers
 * what onFetch says, `init` makes the folder, and the rest succeed with nothing.
 */
function fakeNet(onFetch: (args: string[]) => RunResult | Promise<RunResult>): StoreNet {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-net-'));
  const raw: RawGit = async (args) => {
    if (args[0] === 'init') {
      fs.mkdirSync(args[args.length - 1], { recursive: true });
      fs.writeFileSync(path.join(args[args.length - 1], 'HEAD'), 'ref: refs/heads/master\n');
      return OK;
    }
    if (args.includes('fetch')) return onFetch(args);
    return OK;
  };
  return { raw, gitDir: path.join(dir, 'store.git'), scratch: path.join(dir, 'scratch.git') };
}

/** The daemon's real unbound git (as machine/sandboxes.ts daemonRawGit, without the store lock's mark). */
const realRaw: RawGit = (args, o = {}) => run('git', args, { timeoutMs: o.timeoutMs ?? 60_000, signal: o.signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...o.env } });

// w7744: the shared store fetches origin itself (slot repos' fetches no longer move its refs) and warns when it cannot.

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

/** An "origin" with a commit on master, a work clone to push from, and a bare store cloned from origin as BEAST's is. */
function fixture(local = true) {
  localRemotes(local);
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
  const net: StoreNet = { raw: realRaw, gitDir: store, scratch: path.join(dir, 'daemon', 'fetch-scratch', 'store.git') };
  return { dir, origin, work, store, commit, first, git, net };
}

test('fetchStore moves origin/master to origin\'s newest and makes the bare store\'s missing master there', async () => {
  const f = fixture();
  try {
    const second = f.commit('two');
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, true, res.line);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), second);
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/master'), second, 'the missing master is made at origin/master');
    assert.match(res.line, /made master at origin\/master/);
    // A later commit: master only lagged, so it moves up with origin/master.
    const third = f.commit('three');
    assert.equal((await fetchStore(f.git, f.net)).ok, true);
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
    assert.equal((await fetchStore(f.git, f.net)).ok, true);
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/master'), kept);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('fetchStore says why when origin cannot be fetched', async () => {
  const f = fixture();
  try {
    sh(f.store, 'remote', 'set-url', 'origin', path.join(f.dir, 'gone.git'));
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, false);
    assert.match(res.line, /git fetch failed/);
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
    const remote = remoteAnswer(args, GITHUB);
    if (remote) return remote;
    if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/master')) return { code: 0, stdout: 'abcdef0123456789\n', stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
  const net = fakeNet(() => (fail ? { code: 128, stdout: '', stderr: 'fatal: could not read Username for \'https://github.com\'' } : OK));
  const f = new StoreFetcher({
    git,
    net: () => net,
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
    net: () => fakeNet(() => OK),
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
      const remote = remoteAnswer(args, GITHUB);
      if (remote) return remote;
      return { code: 128, stdout: '', stderr: 'fatal: nope' };
    },
    net: () =>
      fakeNet(() => {
        fetches += 1;
        return { code: 128, stdout: '', stderr: 'fatal: nope' };
      }),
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

// ---------------------------------------------------------------- w7773: the origin guard before the daemon's store fetches

/** A git whose origin reads as `url`, counting fetches; every other call succeeds with nothing. */
function fakeStore(url: string) {
  const calls = { fetches: 0 };
  const git = async (args: string[]): Promise<RunResult> => {
    const remote = remoteAnswer(args, url);
    if (remote) return remote;
    if (args[0] === 'rev-parse' && args.includes('refs/remotes/origin/master')) return { code: 0, stdout: 'abcdef0123456789\n', stderr: '' };
    return { code: args[0] === 'rev-parse' || args[0] === 'symbolic-ref' ? 1 : 0, stdout: '', stderr: '' };
  };
  const net = fakeNet(() => {
    calls.fetches += 1;
    return OK;
  });
  return { git, calls, net };
}

test('w7773: the store fetch refuses an origin on the disk in macOS, Linux and Windows forms, runs no fetch, and warns', async () => {
  localRemotes(false);
  for (const url of ['/Users/w/ffw/planted.git', '/home/w/planted.git', 'F:/ffw/planted.git', 'F:\\ffw\\planted.git', 'file:///F:/ffw/planted.git', 'file:///Users/w/planted.git', '../planted', 'ext::sh -c x', 'http://github.com/o/r.git']) {
    const { git, calls, net } = fakeStore(url);
    const warns: string[] = [];
    const logs: string[] = [];
    const f = new StoreFetcher({ git, net: () => net, lock: (fn) => fn(), now: () => 0, log: (l) => logs.push(l), warn: (t) => warns.push(t), firstMs: 0 });
    const r = await f.maybeRun();
    assert.equal(r?.ok, false, url);
    assert.equal(calls.fetches, 0, `no fetch with origin ${url}`);
    assert.match(r!.line, /^no fetch: refused by FF Factory: origin points at .*not a GitHub repository/, url);
    assert.equal(warns.length, 1, `the warning fires for ${url}`);
    assert.match(warns[0], /warning: the main clone could not fetch origin \(1 in a row.*refused by FF Factory/);
    assert.equal(logs.length, 1);
  }
});

test('w7773: a GitHub origin over https or ssh still fetches', async () => {
  localRemotes(false);
  for (const url of [GITHUB, 'git@github.com:Final-Factory/FinalFactory.git', 'ssh://git@github.com/Final-Factory/FinalFactory.git']) {
    const { git, calls, net } = fakeStore(url);
    const r = await fetchStore(git, net);
    assert.equal(r.ok, true, `${url}: ${r.line}`);
    assert.equal(calls.fetches, 1, url);
  }
});

test('w7773: a store without an origin, or whose origin cannot be read, is not fetched', async () => {
  localRemotes(false);
  let fetches = 0;
  const net = fakeNet(() => {
    fetches += 1;
    return OK;
  });
  const noOrigin = async (args: string[]): Promise<RunResult> => {
    if (args[0] === 'remote' && args.length === 1) return { code: 0, stdout: 'upstream\n', stderr: '' };
    return { code: 0, stdout: `${GITHUB}\n`, stderr: '' };
  };
  const r = await fetchStore(noOrigin, net);
  assert.equal(r.ok, false);
  assert.match(r.line, /no remote named origin/);
  const unreadable = async (args: string[]): Promise<RunResult> => {
    if (args[0] === 'remote' && args.length === 1) return { code: 0, stdout: 'origin\n', stderr: '' };
    return { code: 128, stdout: '', stderr: 'fatal' };
  };
  assert.match((await fetchStore(unreadable, net)).line, /could not read origin's URL/);
  assert.equal(fetches, 0);
});

test('w7773: a real store whose origin is a bare repository on the disk is refused, and nothing moves', async () => {
  const f = fixture(false);
  try {
    f.commit('two');
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, false);
    assert.match(res.line, /refused by FF Factory: origin points at/);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), f.first, 'no fetch ran');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('w7773 (review w7778): a planted pushurl, or an origin only in a .git/remotes file, is refused with no fetch', async () => {
  for (const plant of ['pushurl', 'remotes file'] as const) {
    const f = fixture(false);
    try {
      f.commit('two');
      const local = f.origin.replace(/\\/g, '/');
      if (plant === 'pushurl') {
        sh(f.store, 'remote', 'set-url', 'origin', GITHUB);
        sh(f.store, 'config', 'remote.origin.pushurl', local);
      } else {
        sh(f.store, 'remote', 'remove', 'origin');
        fs.mkdirSync(path.join(f.store, 'remotes'), { recursive: true });
        fs.writeFileSync(path.join(f.store, 'remotes', 'origin'), `URL: ${local}\nPull: +refs/heads/*:refs/remotes/origin/*\n`);
      }
      const res = await fetchStore(f.git, f.net);
      assert.equal(res.ok, false, `${plant}: ${res.line}`);
      assert.match(res.line, /^no fetch: refused by FF Factory/, plant);
      assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), f.first, `${plant}: no fetch ran`);
    } finally {
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test('w7773: a url.<x>.insteadOf that turns the GitHub origin into a path on the disk is refused', async () => {
  const f = fixture(false);
  try {
    f.commit('two');
    sh(f.store, 'remote', 'set-url', 'origin', GITHUB);
    sh(f.store, 'config', `url.${f.origin.replace(/\\/g, '/')}.insteadOf`, 'https://github.com/Final-Factory/FinalFactory.git');
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, false, res.line);
    // The git fence (w5573) already refuses every git call in a repository whose own config sets insteadOf; the guard's
    // refusal carries that reason, and no fetch runs.
    // review w7778: the guard also refuses the rewritten origin by itself ("origin points at") if the fence ever lets it by.
    assert.match(res.line, /^no fetch: refused by FF Factory: (could not read origin's URL.*git said: .*insteadof|origin points at)/is);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), f.first, 'no fetch ran');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('w7773: a new sandbox is not made when the main clone\'s origin is a path on the disk; it is with the test kit\'s origin allowed', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  t.after(() => localRemotes(true));
  const { p } = pool(r);
  localRemotes(false);
  await p.create({ id: 'planted', branch: 'sandbox/planted', base: 'origin/master', seedLibrary: false, startUnity: false });
  await until('the create to fail', () => p.list().find((x) => x.id === 'planted')?.status === 'error');
  const row = p.list().find((x) => x.id === 'planted')!;
  assert.match(row.statusDetail ?? '', /refused by FF Factory: origin points at .*the sandbox was not made/);
  assert.equal(fs.existsSync(path.join(row.path, '.git')), false, 'no checkout was made');
  localRemotes(true);
  await p.create({ id: 'allowed', branch: 'sandbox/allowed', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'allowed');
});

// ---------------------------------------------------------------- w7790: the fetch takes the URL the guard approved

/** A second bare repository whose master has a commit the real origin lacks: what a planted URL would fetch. */
function evilRepo(f: ReturnType<typeof fixture>) {
  const evil = path.join(f.dir, 'evil.git');
  sh(f.dir, 'clone', '--quiet', '--bare', f.origin, evil);
  const tree = sh(evil, 'rev-parse', 'master^{tree}');
  const planted = sh(evil, 'commit-tree', '-p', 'master', '-m', 'planted', tree);
  sh(evil, 'update-ref', 'refs/heads/master', planted);
  return { evil, planted };
}

test('w7790: origin rewritten after the guard checked it is not what is fetched', async () => {
  const f = fixture();
  try {
    const second = f.commit('two');
    const { evil, planted } = evilRepo(f);
    // The worker's write lands between the guard's last read (`remote get-url --push`) and the fetch.
    const racing = async (args: string[]): Promise<RunResult> => {
      const r = await f.git(args);
      if (args[0] === 'remote' && args.includes('--push')) sh(f.store, 'remote', 'set-url', 'origin', evil);
      return r;
    };
    const res = await fetchStore(racing, f.net);
    assert.equal(res.ok, true, res.line);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), second, 'the approved origin was fetched');
    assert.notEqual(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), planted);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('w7790: a planted [remote "<approved URL>"] url = <a path> section does not redirect the fetch', async () => {
  const f = fixture();
  try {
    const second = f.commit('two');
    const { evil, planted } = evilRepo(f);
    // Measured on git 2.50.1: `git fetch <URL>` in the store takes this section's url (remote.c remote_get_1).
    sh(f.store, 'config', `remote.${f.origin}.url`, evil);
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, true, res.line);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), second);
    assert.notEqual(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), planted);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('w7790: keys in the store\'s config that run a program during a fetch take no part, and the fetch still works', async () => {
  for (const key of ['remote.origin.uploadpack', 'core.gitProxy', 'core.sshCommand', 'credential.helper', 'core.askPass', 'remote.origin.receivepack']) {
    const f = fixture();
    try {
      const second = f.commit('two');
      const marker = path.join(f.dir, 'ran').replace(/\\/g, '/');
      const script = path.join(f.dir, 'plant.sh');
      fs.writeFileSync(script, `#!/bin/sh\necho "$@" >> '${marker}'\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
      sh(f.store, 'config', key, key === 'credential.helper' ? `!echo planted >> '${marker}'` : script.replace(/\\/g, '/'));
      const res = await fetchStore(f.git, f.net);
      assert.equal(res.ok, true, `${key}: ${res.line}`);
      assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), second, key);
      assert.equal(fs.existsSync(marker), false, `${key} ran`);
    } finally {
      fs.rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test('w7790: the fetch prunes a branch gone from origin, leaves the store\'s other refs alone, and its own folder holds no refs of the store\'s branches', async () => {
  const f = fixture();
  try {
    sh(f.work, 'push', '--quiet', 'origin', 'master:gone');
    assert.equal((await fetchStore(f.git, f.net)).ok, true);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/gone'), f.first);
    sh(f.work, 'push', '--quiet', 'origin', '--delete', 'gone');
    const third = f.commit('three');
    sh(f.store, 'update-ref', 'refs/heads/keep', f.first);
    const res = await fetchStore(f.git, f.net);
    assert.equal(res.ok, true, res.line);
    assert.equal(sh(f.store, 'rev-parse', 'refs/remotes/origin/master'), third);
    assert.throws(() => sh(f.store, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/gone'), 'pruned');
    assert.equal(sh(f.store, 'rev-parse', 'refs/heads/keep'), f.first);
    assert.equal(sh(f.store, 'cat-file', '-t', third), 'commit', 'the objects landed in the store');
    assert.equal(sh(f.net.scratch, 'for-each-ref', 'refs/heads'), '', 'nothing of the store\'s branches in the fetch\'s own folder');
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
