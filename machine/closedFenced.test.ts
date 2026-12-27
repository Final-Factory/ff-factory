/** w11561: the clean-ups of closed workers' folders on a computer whose runs are fenced, on the real fence of each OS. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { Borrowers } from '../server/borrowers.ts';
import { DEFAULT_CLEANUP, cleanupRules, planCleanup } from '../server/cleanup.ts';
import { DAEMON_TMP_CHILD } from '../server/claudeHome.ts';
import { guardFiles, readFenced, readPlain, readsPlain } from '../server/fenceGuard.ts';
import { gitExecFile, gitPipe, setGitLauncher } from '../server/safeGit.ts';
import { NO_CONFIG } from '../server/testGitConfig.ts';
import { tmpDir } from '../server/testTmp.ts';
import { READ_DENIED_IN_ROOT } from '../server/workerFence.ts';
import { PACK_IDLE_MS, closedPackStore, packClosedTemp, type PackDeps } from './closedTempPack.ts';
import { fenced } from './fencedTestKit.ts';
import { type GitRan, copyChecked, rescueCheckout } from './moveRescue.ts';
import { hasLfs, lfsOid } from './moveRescueTestKit.ts';
import { ownGit, pushesTo } from './ownPush.ts';
import { readLockArgs } from './writeLock.ts';

const SECRET = 'the secret of the computer\n';
const HARMLESS = 'x'.repeat(SECRET.length);
const put = (p: string, s: string | Buffer = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const codeOf = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return 'done';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
/** The daemon's own, taken before guardFiles(): Windows lets no Low process make a junction. */
const { symlinkSync: linkPlain, renameSync: renamePlain, rmSync: rmPlain } = fs;
const REFUSED = /^(?:EPERM|EACCES)$/;

/** The kit's root with its reads closed, `secrets/key.txt` in it, and the daemon's fs and git wrapped as a project's daemon has them. */
function world(t: TestContext, shell = false) {
  const f = fenced(t, true, shell);
  if ('skip' in f) return f;
  const root = path.dirname(f.inside);
  put(path.join(root, 'secrets', 'key.txt'), SECRET);
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => f.launch);
  /** What a run started now sees of a file. */
  const asRun = (p: string) => {
    const r = spawnSync(f.launch.cmd, [...f.launch.pre, process.execPath, '-e', 'try { process.stdout.write("read " + fs.readFileSync(process.argv[1]).length) } catch (e) { process.stdout.write(e.code) }', p], { env: { ...process.env, ...f.launch.env }, encoding: 'utf8', windowsHide: true });
    return r.stdout;
  };
  return { ...f, root, secrets: path.join(root, 'secrets'), asRun };
}

test('w11561: in readFenced() every way to read a path goes with the rights of a run, or not at all', async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const at = (...p: string[]) => path.join(w.inside, ...p);
  put(at('dir', 'a.txt'), 'héllo');
  put(at('dir', 'sub', 'b.bin'), Buffer.alloc(3_000_000, 7));
  linkPlain(w.secrets, at('lead'), 'junction');
  const key = at('lead', 'key.txt');
  const own = path.join(w.root, DAEMON_TMP_CHILD, 'own');
  put(path.join(own, 'mine.txt'), 'mine');
  assert.equal(fs.readFileSync(key, 'utf8'), SECRET, 'the daemon itself follows the link');
  assert.match(w.asRun(key), REFUSED, 'a run does not');

  await readFenced([own], async () => {
    const ways: Record<string, () => unknown> = {
      readFileSync: () => fs.readFileSync(key),
      readFile: () => fs.promises.readFile(key),
      callback: () => new Promise((ok, no) => fs.readFile(key, (e, b) => (e ? no(e) : ok(b)))),
      createReadStream: async () => {
        for await (const b of fs.createReadStream(key)) assert.fail(`read ${String(b)}`);
      },
      open: async () => {
        const h = await fs.promises.open(key, 'r');
        await h.close();
      },
      openSync: () => fs.closeSync(fs.openSync(key, 'r')),
      opendirSync: () => fs.opendirSync(at('dir')).closeSync(),
      copyFile: () => fs.promises.copyFile(key, path.join(own, 'copy.txt')),
      copyFileSync: () => fs.copyFileSync(key, path.join(own, 'copy.txt')),
      cp: () => fs.promises.cp(at('lead'), path.join(own, 'copied'), { recursive: true, dereference: true }),
    };
    for (const [name, way] of Object.entries(ways)) assert.match(await codeOf(way), REFUSED, name);
    assert.deepEqual(fs.readdirSync(own), ['mine.txt']);

    assert.equal(fs.readFileSync(at('dir', 'a.txt'), 'utf8'), 'héllo');
    assert.equal((await fs.promises.readFile(at('dir', 'sub', 'b.bin'))).length, 3_000_000);
    let n = 0;
    for await (const b of fs.createReadStream(at('dir', 'sub', 'b.bin')) as AsyncIterable<Buffer>) n += b.length;
    assert.equal(n, 3_000_000);
    const h = await fs.promises.open(at('dir', 'a.txt'), 'r');
    assert.equal(String((await h.read(Buffer.alloc(6), 0, 6, 0)).buffer), 'héllo');
    await h.close();
    assert.deepEqual(fs.readdirSync(at('dir')).sort(), ['a.txt', 'sub']);
    const kinds = await fs.promises.readdir(w.inside, { withFileTypes: true });
    assert.deepEqual(kinds.map((e) => [e.name, e.isDirectory(), e.isSymbolicLink(), e.parentPath]).sort(), [['dir', true, false, w.inside], ['lead', false, true, w.inside]]);
    assert.equal(fs.existsSync(at('dir')), true);
    assert.equal(fs.existsSync(at('none')), false);
    assert.equal(fs.lstatSync(at('none'), { throwIfNoEntry: false }), undefined);
    assert.equal(await codeOf(() => fs.promises.stat(at('none'))), 'ENOENT');
    assert.equal(fs.realpathSync.native(at('dir')), at('dir'));
    assert.equal(fs.readFileSync(path.join(own, 'mine.txt'), 'utf8'), 'mine', "the daemon's own folder is read as ever");
    assert.equal(readPlain(() => fs.readFileSync(key, 'utf8')), SECRET);
    assert.equal(await readsPlain({ look: async () => fs.promises.readFile(key, 'utf8') }).look(), SECRET);
  });
  for (const p of [at('dir', 'a.txt'), at('dir'), at('lead')]) {
    for (const bigint of [false, true]) {
      const { atimeMs: _a, atimeNs: _n, atime: _d, ...plain } = fs.lstatSync(p, { bigint }) as fs.BigIntStats;
      const { atimeMs: _b, atimeNs: _o, atime: _e, ...far } = readFenced([own], () => fs.lstatSync(p, { bigint })) as fs.BigIntStats;
      assert.deepEqual({ ...far }, { ...plain }, `${p} ${bigint}`);
      assert.equal(readFenced([own], () => fs.lstatSync(p)).isSymbolicLink(), p === at('lead'));
    }
  }
  assert.throws(() => readFenced([w.inside], () => 0), /runs can write in/);
  assert.equal(fs.readFileSync(key, 'utf8'), SECRET, 'and outside it nothing changed');
});

const LATER = PACK_IDLE_MS + 60_000;
function packing(w: { root: string }) {
  const session = path.join(w.root, 'tmp', 'ffa-0a1b2c3d');
  const store = closedPackStore(w.root);
  const log: string[] = [];
  const pass = (over: Partial<PackDeps> = {}, read = readFenced) =>
    read([store], () =>
      packClosedTemp({
        root: w.root,
        store,
        tempRoots: [path.join(w.root, 'tmp')],
        closed: [session],
        low: false,
        still: () => true,
        user: async () => undefined,
        guard: () => undefined,
        borrowers: readsPlain(new Borrowers({ roots: () => [w.root] })),
        log: (l) => log.push(l),
        act: true,
        now: () => Date.now() + LATER,
        free: async () => 1e12,
        ...over,
      }),
    );
  return { session, store, log, pass };
}

test('w11561: a folder swapped for a link while it is packed brings nothing of the computer into the archive', async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const p = packing(w);
  const sub = path.join(p.session, 'sub');
  put(path.join(sub, 'key.txt'), HARMLESS);
  // Asked once the folder is listed, right before its files are read: what is swapped in now is what gets packed.
  let swaps = 0;
  const swap = async () => {
    if (swaps++) return undefined;
    renamePlain(sub, `${p.session}-sub`);
    linkPlain(w.secrets, sub, 'junction');
    return undefined;
  };
  const back = () => {
    rmPlain(sub, { force: true });
    renamePlain(`${p.session}-sub`, sub);
    swaps = 0;
  };

  let seen = '';
  const during = (step: string) => {
    if (step === 'packed') for (const n of fs.readdirSync(p.store)) seen += zlib.gunzipSync(fs.readFileSync(path.join(p.store, n))).toString('latin1');
  };
  await p.pass({ user: swap, during }, (_own, work) => work());
  assert.ok(seen.includes(SECRET), 'read by the daemon itself, the secret is in the archive: the swap is a real one');
  back();

  seen = '';
  p.log.length = 0;
  assert.deepEqual(await p.pass({ user: swap, during }), []);
  assert.equal(swaps > 0, true);
  assert.equal(seen, '', 'no archive was made');
  assert.match(p.log.join('\n'), /ffa-0a1b2c3d stays: .*(?:EPERM|EACCES|not permitted|denied)/);
  assert.deepEqual(fs.readdirSync(p.store), []);
  back();
  assert.equal(fs.readFileSync(path.join(sub, 'key.txt'), 'utf8'), HARMLESS);
});

test("w11561: the archive of a closed worker's folder is whole, and no run reads it", async (t) => {
  const w = world(t);
  if ('skip' in w) return t.skip(w.skip);
  const p = packing(w);
  put(path.join(p.session, 'notes', 'a.txt'), HARMLESS);
  put(path.join(p.session, 'big.bin'), Buffer.alloc(2_500_000, 'b'));
  linkPlain(w.secrets, path.join(p.session, 'lead'), 'junction');
  const done = await p.pass();
  assert.equal(done.length, 1, p.log.join('\n'));
  assert.equal(fs.existsSync(p.session), false);
  const archive = done[0]!.archive!;
  assert.equal(path.dirname(archive), p.store);
  const tar = zlib.gunzipSync(fs.readFileSync(archive)).toString('latin1');
  assert.ok(tar.includes(HARMLESS) && tar.includes('b'.repeat(2_500_000)) && !tar.includes(SECRET));
  assert.match(w.asRun(archive), REFUSED);
});

test('w11561: the place of the archives is closed to runs by the read rules of every OS', () => {
  const root = path.resolve('/r');
  assert.equal(closedPackStore(root), path.join(root, DAEMON_TMP_CHILD, 'closed-temp'));
  assert.ok(READ_DENIED_IN_ROOT.subpaths.includes(DAEMON_TMP_CHILD), 'macOS');
  const linux = readLockArgs({ root });
  assert.equal(linux[linux.indexOf(path.join(root, DAEMON_TMP_CHILD)) - 1], '--no-read', 'Linux');
});

/** A clone in a run's folder with work of every kind that its origin lacks. */
function clone(w: { inside: string; outside: string; root: string }) {
  const remote = path.join(w.outside, 'remote.git');
  const dir = path.join(w.inside, 'ffa-0a1b2c3d', 'work');
  git(w.outside, 'init', '-q', '--bare', '-b', 'main', remote);
  git(w.outside, 'clone', '-q', remote, dir);
  git(dir, 'checkout', '-q', '-b', 'main');
  if (hasLfs) {
    git(dir, 'lfs', 'install', '--local');
    git(dir, 'lfs', 'track', '*.bin');
  }
  put(path.join(dir, 'old.bin'), 'on origin already');
  for (const n of ['one', 'two', 'three']) {
    put(path.join(dir, 'deep', `${n}.txt`), `${n}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', n);
  }
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  put(path.join(dir, 'side.txt'), 'side\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'side');
  git(dir, 'checkout', '-q', '-b', 'both');
  git(dir, 'merge', '-q', '-m', 'both', 'main');
  git(dir, 'checkout', '-q', 'main');
  put(path.join(dir, 'deep', 'one.txt'), 'stashed\n');
  git(dir, 'stash');
  put(path.join(dir, 'committed.bin'), 'committed large file');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'four');
  put(path.join(dir, 'deep', 'two.txt'), 'edited\n');
  put(path.join(dir, 'new.bin'), 'untracked large file');

  const own = path.join(w.root, 'daemon', 'own');
  const scratch = path.join(w.inside, 'scratch');
  const outsideCalls: { args: string[]; cwd: string; err: string; env?: NodeJS.ProcessEnv }[] = [];
  const fencedCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const rescue = async (mayPush = true) => {
    for (const p of [own, scratch]) {
      fs.rmSync(p, { recursive: true, force: true });
      fs.mkdirSync(p, { recursive: true });
    }
    const run = ownGit(() => 60_000);
    return readFenced([path.dirname(own)], () =>
      rescueCheckout(
        {
          session: '0a1b2c3d',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          own: { dir: own, mayPush: (url) => mayPush && url.includes('remote.git'), git: async (args, cwd, e) => {
            const r = await run(args, cwd, { GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', ...(args.includes('push') ? { GIT_TRACE: '1' } : {}), ...e });
            outsideCalls.push({ args, cwd, err: r.err, ...(e ? { env: e } : {}) });
            return r;
          } },
          pushEnv: { FF_TEST_TOKEN: 'tok' },
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => {
            fencedCalls.push({ args, ...(e ? { env: e } : {}) });
            return new Promise<GitRan>((ok) => gitExecFile(args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => ok({ code: err ? 1 : 0, out, err: er || (err?.message ?? '') })));
          },
        },
        { dir, label: 'clone' },
      ),
    );
  };
  const branches = () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean);
  const show = (part: RegExp, file: string) => git(remote, 'show', `${branches().find((b) => part.test(b))}:${file}`);
  return { remote, dir, own, scratch, outsideCalls, fencedCalls, rescue, branches, show };
}

test("w11561: a clone's work is pushed from a repository no run can write, and only there is the token", { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  // Origin moved on since the clone last looked, and has branches that end where nothing of the clone's hangs.
  git(c.remote, 'branch', 'early', 'main~2');
  const other = path.join(w.outside, 'other');
  git(w.outside, 'clone', '-q', c.remote, other);
  put(path.join(other, 'later.txt'), 'later\n');
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'later');
  git(other, 'push', '-q', 'origin', 'main');

  const r = await c.rescue();
  assert.deepEqual([r.error, r.rescue?.error, r.rescue?.pushed], [undefined, undefined, true]);
  assert.equal(c.branches().length, 4);
  const HEAD = /^rescue\/move\/closed-0a1b2c3d-[0-9a-f]{8}$/;
  assert.equal(c.show(HEAD, 'deep/two.txt'), 'edited');
  assert.equal(c.show(HEAD, 'deep/three.txt'), 'three');
  assert.equal(c.show(/-branch-side-/, 'side.txt'), 'side');
  assert.equal(c.show(/-branch-both-/, 'side.txt') + c.show(/-branch-both-/, 'deep/three.txt'), 'sidethree');
  assert.equal(c.show(/-stash0-/, 'deep/one.txt'), 'stashed');
  git(c.remote, 'fsck', '--full', '--strict');
  if (hasLfs) {
    // A file origin shares lfs.storage with the push (moveRescueLfs.test.ts), so what git-lfs says it sent is what counts.
    const sent = c.outsideCalls.filter((x) => x.args.includes('push')).map((x) => [...x.err.matchAll(/tq: sending batch of size (\d+)/g)].reduce((n, m) => n + Number(m[1]), 0));
    assert.equal(sent.slice(1).reduce((n, m) => n + m, 0), 2, `the large files went with it: ${sent.join(' ')}`);
    const kept = (fs.readdirSync(path.join(c.own, 'push.git', 'lfs', 'objects'), { recursive: true }) as string[]).map((f) => path.basename(f));
    for (const x of ['committed large file', 'untracked large file']) assert.ok(kept.includes(lfsOid(x)), x);
  }
  assert.ok(c.outsideCalls.some((x) => x.args.includes('push')));
  for (const x of c.outsideCalls) {
    assert.equal(x.cwd === c.own || x.cwd.startsWith(c.own + path.sep), true, x.args.join(' '));
    for (const v of [...x.args, ...Object.values(x.env ?? {})]) assert.ok(!v?.includes(w.inside), `${x.args[0]} is told of ${v}`);
  }
  assert.equal(c.fencedCalls.some((x) => x.args.includes('push') || x.env?.FF_TEST_TOKEN), false);
  assert.equal(fs.existsSync(path.join(c.own, 'push.git', 'objects', 'info', 'alternates')), false);
});

test('w11561: a clone made with --depth is pushed too', { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  fs.rmSync(c.dir, { recursive: true, force: true });
  git(w.outside, 'clone', '-q', '--depth', '2', pathToFileURL(c.remote).href, c.dir);
  put(path.join(c.dir, 'only.txt'), 'only here\n');
  git(c.dir, 'add', '.');
  git(c.dir, 'commit', '-qm', 'only here');
  const r = await c.rescue();
  assert.deepEqual([r.error, r.rescue?.error, r.rescue?.pushed], [undefined, undefined, true]);
  assert.equal(c.show(/./, 'only.txt'), 'only here');
  assert.equal(git(c.remote, 'rev-list', '--count', c.branches()[0]!), '4');
  assert.equal(fs.existsSync(path.join(c.remote, 'shallow')), false);
});

test("w11561: a clone's work goes only to a repository the computer's owner named", { timeout: 200_000 }, async (t) => {
  const may = pushesTo(['Some-Org/game', 7]);
  for (const u of ['https://github.com/some-org/Game.git', 'https://github.com/Some-Org/game', 'https://github.com/Some-Org/game/']) assert.equal(may(u), true, u);
  for (const u of ['https://github.com/some-org/other', 'https://github.com/other/game', 'https://example.com/some-org/game', 'https://github.com/some-org/game/x']) assert.equal(may(u), false, u);
  assert.equal(pushesTo(undefined)('https://github.com/some-org/game'), false);
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  const r = await c.rescue(false);
  assert.match(r.rescue?.error ?? '', /closedCloneRepos/);
  assert.deepEqual([r.rescue?.pushed, c.outsideCalls, c.branches()], [false, [], []]);
});

test('w11561: all LFS files of one rescue share the room there is', async (t) => {
  const dir = tmpDir('w11561-', t);
  put(path.join(dir, 'a'), 'four');
  const room = { left: 7 };
  const copy = (to: string) => copyChecked(path.join(dir, 'a'), path.join(dir, to), lfsOid('four'), room);
  assert.deepEqual([await copy('one'), await copy('two')], [true, false]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a', 'one']);
});

test("w11561: the archives never age out of the daemon's folder", async (t) => {
  const root = tmpDir('w11561-', t);
  const store = closedPackStore(root);
  const old = new Date(Date.now() - 90 * 86_400_000);
  const daemonTemp = path.join(root, DAEMON_TMP_CHILD);
  const files = [path.join(store, 'ffa-1.tar.gz'), path.join(daemonTemp, 'stray', 'x')];
  files.forEach((p) => put(p));
  for (const p of files) for (const q of [p, path.dirname(p)]) fs.utimesSync(q, old, old);
  const rules = cleanupRules({ platform: 'linux', home: root, tmp: path.join(root, 'none'), daemonTemp }, DEFAULT_CLEANUP).filter((r) => r.dir === daemonTemp);
  const plan = JSON.stringify(await planCleanup({ rules, guard: { keep: [], inUse: [], home: path.join(root, 'home') } }));
  assert.ok(plan.includes('stray') && !plan.includes('closed-temp'), plan);
});

test('w11561: commits said to be on origin that are not there make the push fail, and nothing lands', { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  put(path.join(c.dir, 'only.txt'), 'only here\n');
  git(c.dir, 'add', 'only.txt');
  git(c.dir, 'commit', '-qm', 'only here');
  git(c.dir, 'update-ref', 'refs/remotes/origin/gone', 'HEAD');
  const r = await c.rescue();
  assert.notEqual(r.rescue?.pushed, true);
  assert.ok(r.error || r.rescue?.error);
  assert.equal(r.rescue?.bundle, undefined);
  assert.deepEqual(c.branches(), []);
  assert.equal(fs.readFileSync(path.join(c.dir, 'only.txt'), 'utf8'), 'only here\n');
});

test("w11561: a pipe between two gits answers the failure of either, and ends in time", async (t) => {
  const dir = tmpDir('w11561-', t);
  git(dir, 'init', '-q', '-b', 'main', 'from');
  git(dir, 'init', '-q', '--bare', 'to.git');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to.git');
  put(path.join(from, 'a'), 'a');
  git(from, 'add', '.');
  git(from, 'commit', '-qm', 'one');
  const head = git(from, 'rev-parse', 'HEAD');
  const pack = { args: ['pack-objects', '--stdout', '-q', '--revs'], cwd: from, input: `${head}\n` };
  const index = { args: ['index-pack', '--stdin'], cwd: to };
  assert.equal((await gitPipe(pack, index, 30_000)).code, 0);
  assert.equal(git(to, 'cat-file', '-t', head), 'commit');
  const noSuch = await gitPipe({ ...pack, input: `${'1'.repeat(40)}\n` }, index, 30_000);
  assert.ok(noSuch.code !== 0 && /1111|bad (?:object|revision)/.test(noSuch.stderr), noSuch.stderr);
  const small = await gitPipe(pack, { ...index, args: [...index.args, '--max-input-size=20'] }, 30_000);
  assert.ok(small.code !== 0 && /maximum allowed size/.test(small.stderr), small.stderr);
  const tight = await gitPipe(pack, { ...index, env: { ...process.env, GIT_ALLOC_LIMIT: '1' } }, 30_000);
  assert.ok(tight.code !== 0 && /alloc/i.test(tight.stderr), tight.stderr);
  const none = await gitPipe(pack, { ...index, cwd: path.join(dir, 'none') }, 30_000);
  assert.notEqual(none.code, 0);
  const slow = await gitPipe(pack, index, 1);
  assert.notEqual(slow.code, 0);
  assert.match(slow.stderr, /not done in/);
});
