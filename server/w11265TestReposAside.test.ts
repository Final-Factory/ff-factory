/** w11265: a closed worker's throwaway test repository with no remote is set aside whole, and goes after 30 days; real work stays. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ASIDE_KEEP_MS, ASIDE_MAX_BYTES, FAILED_MS, GIT_CALLS_PER_PASS, NEEDED_MS, TEST_REPO_IDLE_MS, asideRoot, mayName, readObjects, sweepTestRepos, testReposMode, type TestReposDeps } from '../machine/testReposAside.ts';
import { Borrowers, gitWalk, type GitWalk } from './borrowers.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const env = { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
const as = (who: string, mail: string) => ({ ...env, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: mail, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: mail });
const TESTER = as('t', 't@x');
const PERSON = as('Lothsahn', '10092359+Lothsahn@users.noreply.github.com');
const git = (cwd: string, a: string[], e: NodeJS.ProcessEnv = TESTER) => execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...a], { cwd, env: e, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

/** Every file under `dir` with its bytes. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(dir, p)] = fs.readFileSync(p, 'latin1');
  }
  return out;
}

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11265-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  fs.mkdirSync(session, { recursive: true });
  const log: string[] = [];
  const s = { now: Date.now() + 2 * TEST_REPO_IDLE_MS, closed: true, user: undefined as string | undefined, guard: undefined as string | undefined, git: 0, users: 0, during: () => {} };
  const d: TestReposDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    still: () => s.closed,
    user: async () => (s.users++, s.user),
    guard: () => s.guard,
    log: (l) => log.push(l),
    act: true,
    seen: new Map(),
    read: async (g) => (s.git++, s.during(), readObjects(g)),
    now: () => s.now,
  };
  /** A test's own repository: `git init`, a file, a commit. */
  const repo = (name: string, more?: (dir: string) => void) => {
    const dir = path.join(session, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    put(path.join(dir, 'a.txt'), 'one\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-qm', 'one']);
    more?.(dir);
    return dir;
  };
  // A new Borrowers each pass: its walk is remembered for two minutes.
  const pass = (over: Partial<TestReposDeps> = {}) => sweepTestRepos({ ...d, borrowers: new Borrowers({ roots: () => [root] }), ...over });
  const stays = async (dir: string, why: RegExp) => {
    log.length = 0;
    for (const m of d.seen!.values()) (delete m.said, delete m.later); // a line is said once, and what stays is left alone for hours
    assert.deepEqual(await pass(), []);
    assert.ok(fs.existsSync(path.join(dir, '.git')), `${dir} is still there`);
    assert.match(log.join('\n'), why);
    assert.deepEqual(fs.existsSync(asideRoot(root)) ? fs.readdirSync(asideRoot(root), { recursive: true }).filter((f) => String(f).endsWith('repo')) : [], []);
  };
  return { root, session, log, s, d, repo, pass, stays };
}

test('a throwaway test repository is set aside whole, and moving it back restores every byte', async (t) => {
  const w = world(t);
  const dir = w.repo('probe/1/r', (r) => {
    git(r, ['checkout', '-q', '-b', 'side']);
    put(path.join(r, 'b.txt'), 'two\n');
    git(r, ['add', '.']);
    git(r, ['commit', '-qm', 'two']);
    put(path.join(r, 'b.txt'), 'stashed\n');
    git(r, ['stash']);
  });
  const before = files(dir);
  const done = await w.pass();
  assert.equal(done.length, 1);
  assert.ok(!fs.existsSync(dir));
  const to = done[0]!.to!;
  assert.ok(to.startsWith(path.join(w.root, 'backups', 'closed-test-repos', 'ffa-0a1b2c3d')));
  const note = JSON.parse(fs.readFileSync(path.join(path.dirname(to), 'moved.json'), 'utf8')) as { from: string };
  fs.renameSync(to, note.from);
  assert.deepEqual(files(dir), before);
  git(dir, ['fsck', '--full', '--strict']);
  assert.equal(git(dir, ['stash', 'list']).split('\n').length, 1);
  assert.equal(git(dir, ['show', 'stash@{0}:b.txt']), 'stashed');
  // Put back by hand, it is not taken again.
  await w.stays(dir, /somebody put it back/);
});

test('warn only says what would be moved, once, and off is off', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  assert.deepEqual(await w.pass({ act: false }), [{ dir, bytes: (await w.pass({ act: false }))[0]!.bytes }]);
  assert.ok(fs.existsSync(dir));
  assert.ok(!fs.existsSync(path.join(w.root, 'backups')));
  assert.equal(w.log.filter((l) => l.startsWith('would set aside')).length, 1);
  assert.deepEqual([undefined, 'on', ' ON ', 'off', 'warn', 'true', true].map(testReposMode), ['on', 'on', 'on', 'off', 'warn', 'warn', 'warn']);
});

test('one real commit among test ones keeps the repository, on a branch or lost', async (t) => {
  const w = world(t);
  const dir = w.repo('r', (r) => git(r, ['commit', '-q', '--allow-empty', '-m', 'real'], PERSON));
  await w.stays(dir, /by no test identity/);
  git(dir, ['reset', '-q', '--hard', 'HEAD~1']);
  git(dir, ['reflog', 'expire', '--expire=now', '--all']);
  await w.stays(dir, /by no test identity/);
});

test('a prototype under a test identity stays', async (t) => {
  const w = world(t);
  const code = Array.from({ length: 30 }, (_, i) => `export const step${i} = (x: number) => x + ${i};\n`).join('');
  const dir = w.repo('proto', (r) => {
    put(path.join(r, 'src', 'main.ts'), code);
    git(r, ['add', '.']);
    git(r, ['commit', '-qm', 'prototype']);
  });
  await w.stays(dir, /holds a file of \d+ bytes/);
  // Also when only its history still holds it.
  git(dir, ['rm', '-q', 'src/main.ts']);
  git(dir, ['commit', '-qm', 'gone']);
  await w.stays(dir, /holds a file of \d+ bytes/);
});

test('a new file, an ignored one, an edit, and a file put in .git keep it; a carriage return does not', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  put(path.join(dir, 'new.txt'), 'new\n');
  await w.stays(dir, /new\.txt is an edit or a new file/);
  put(path.join(dir, '.git', 'info', 'exclude'), 'new.txt\n');
  await w.stays(dir, /new\.txt is an edit or a new file/);
  fs.rmSync(path.join(dir, 'new.txt'));
  put(path.join(dir, 'a.txt'), 'edited\n');
  await w.stays(dir, /a\.txt is an edit/);
  put(path.join(dir, 'a.txt'), 'one\r\n');
  put(path.join(dir, '.git', 'notes.txt'), 'mine');
  await w.stays(dir, /something git did not put there \(\.git\/notes\.txt\)/);
  fs.rmSync(path.join(dir, '.git', 'notes.txt'));
  // The clean-up's own mark, which is empty, does not keep it (w11194); one somebody wrote in does.
  put(path.join(dir, '.git', 'ff-rescue-begun'), 'mine');
  await w.stays(dir, /something git did not put there \(\.git\/ff-rescue-begun\)/);
  put(path.join(dir, '.git', 'ff-rescue-begun'), '');
  assert.equal((await w.pass()).length, 1);
});

test('a remote, a git operation under way, a hook, a link and a broken git folder keep it', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  put(path.join(dir, '.git', 'index.lock'), '');
  await w.stays(dir, /under way/);
  fs.rmSync(path.join(dir, '.git', 'index.lock'));
  put(path.join(dir, '.git', 'hooks', 'pre-commit'), 'x');
  await w.stays(dir, /git hook of its own/);
  fs.rmSync(path.join(dir, '.git', 'hooks', 'pre-commit'));
  fs.symlinkSync(w.root, path.join(dir, 'link'), 'junction');
  await w.stays(dir, /is a link/);
  (process.platform === 'win32' ? fs.rmdirSync : fs.unlinkSync)(path.join(dir, 'link'));
  fs.renameSync(path.join(dir, '.git', 'HEAD'), path.join(w.root, 'HEAD'));
  await w.stays(dir, /not whole|did not put there/);
  fs.renameSync(path.join(w.root, 'HEAD'), path.join(dir, '.git', 'HEAD'));
  git(dir, ['remote', 'add', 'origin', 'https://example.com/a.git']);
  await w.stays(dir, /^$/); // other rules judge it
});

test('git that fails, answers late or gives half an answer keeps it, and is asked again a day later', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const bad = async (read: TestReposDeps['read'], why: RegExp) => {
    assert.deepEqual(await w.pass({ read }), []);
    assert.ok(fs.existsSync(dir));
    assert.match(w.log.at(-1)!, why);
  };
  await bad(async () => Promise.reject(new Error('git did not answer in time')), /could not be read \(.*in time/);
  w.s.git = 0;
  await w.pass();
  assert.equal(w.s.git, 0, 'not again at once');
  w.s.now += FAILED_MS + 1000;
  await bad(async (g) => (await readObjects(g)).slice(0, -3), /cut off/);
  w.d.seen!.clear();
  await bad(async () => '', /no commit/);
  w.d.seen!.clear();
  assert.equal((await w.pass()).length, 1);
});

test('in use, guarded, resumed, touched lately or changed meanwhile: it stays', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  w.s.user = 'node watch.js';
  await w.stays(dir, /a running process names its folder/);
  w.s.user = undefined;
  w.s.guard = 'a slot in use';
  await w.stays(dir, /a slot in use/);
  w.s.guard = undefined;
  w.d.seen!.clear();
  // Written to after git read it, before the move.
  assert.deepEqual(await w.pass({ user: async () => (put(path.join(dir, 'late.txt'), 'late'), undefined) }), []);
  assert.match(w.log.at(-1)!, /used meanwhile/);
  assert.ok(fs.existsSync(path.join(dir, 'late.txt')));
  fs.rmSync(path.join(dir, 'late.txt'));
  w.s.now += NEEDED_MS + 1000; // what could not be moved is not tried again for hours
  assert.deepEqual(await w.pass({ user: async () => ((w.s.closed = false), undefined) }), []);
  assert.match(w.log.at(-1)!, /resumed/);
  w.s.closed = true;
  w.s.now = Date.now();
  await w.stays(dir, /^$/);
});

test('a test repository another clone fetches from stays; one only its own superproject needs goes with it', async (t) => {
  const w = world(t);
  const s = w.repo('2/s');
  const sup = w.repo('2/super', (r) => {
    git(r, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', s.replace(/\\/g, '/'), 'sub']);
    git(r, ['commit', '-qm', 'sub']);
  });
  const user = path.join(w.root, 'work', 'clone');
  fs.mkdirSync(path.dirname(user));
  git(w.root, ['clone', '-q', s, user]);
  assert.deepEqual((await w.pass()).map((x) => x.dir), [sup]);
  assert.match(w.log.join('\n'), /another clone needs it/);
  assert.ok(fs.existsSync(s));
  fs.rmSync(user, { recursive: true, force: true });
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual((await w.pass()).map((x) => x.dir), [s]);
});

test('what our own git tests leave goes: a submodule with a filter, a hostile config and one line of attributes, committed as t at GitHub', async (t) => {
  const w = world(t);
  const T = as('t', 't@users.noreply.github.com');
  const s = w.repo('p/s', (r) => git(r, ['commit', '-q', '--allow-empty', '-m', 's2'], T));
  const ran = path.join(w.root, 'ran');
  const evil = `echo x >> '${ran.replace(/\\/g, '/')}'; cat`;
  const sup = w.repo('p/super', (r) => {
    git(r, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', s.replace(/\\/g, '/'), 'sub']);
    git(r, ['commit', '-qm', 'sub'], T);
    const mod = path.join(r, '.git', 'modules', 'sub');
    for (const [k, v] of [['filter.w.clean', evil], ['filter.w.smudge', evil], ['remote.origin.uploadpack', evil], ['diff.external', evil]]) git(r, ['config', '--file', path.join(mod, 'config'), k!, v!]);
    put(path.join(mod, 'info', 'attributes'), '*.txt filter=w\n');
  });
  const own = path.join(sup, '.git', 'info', 'attributes');
  put(own, `# ${'what the next step of the plan is, '.repeat(3)}\n`);
  await w.stays(sup, /something git did not put there \(\.git\/info\/attributes\)/);
  fs.rmSync(own);
  // The same address under a person's name, or another account's, is no test's.
  const other = w.repo('q', (r) => git(r, ['commit', '-q', '--allow-empty', '-m', 'x'], as('tim', 't@users.noreply.github.com')));
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual((await w.pass()).map((x) => x.dir).sort(), [s, sup].sort(), w.log.join('\n'));
  assert.ok(fs.existsSync(other));
  assert.ok(!fs.existsSync(ran), 'no filter or command of its config ran');
});

/** BEAST's `probe4-215436/19`: a repository, the source of its submodule and a worktree side by side. */
function sideBySide(w: ReturnType<typeof world>, name = 'p/19', relative = false) {
  const s = w.repo(`${name}/s`);
  const sup = w.repo(`${name}/super`, (r) => {
    git(r, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', s.replace(/\\/g, '/'), 'sub']);
    git(r, ['commit', '-qm', 'sub']);
    if (relative) git(r, ['config', 'worktree.useRelativePaths', 'true']); // a git before 2.48 writes whole paths all the same
    git(r, ['worktree', 'add', '-q', '-b', 'other', '../wt']);
    git(path.join(r, '..', 'wt'), ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init']);
  });
  return { all: path.dirname(sup), s, sup, wt: path.join(path.dirname(sup), 'wt') };
}

test('a test repository with a worktree beside it goes as the folder that holds both, and one move brings all back', async (t) => {
  const w = world(t);
  const g = sideBySide(w);
  assert.ok(fs.existsSync(path.join(g.sup, '.git', 'worktrees', 'wt', 'modules', 'sub', 'HEAD')));
  const before = files(g.all);
  // Only named while groups are off, once, and nothing in it goes alone.
  assert.deepEqual(await w.pass({ groups: false }), []);
  await w.pass({ groups: false });
  assert.equal(w.log.filter((l) => /would set aside .*19 \(/.test(l)).length, 1, w.log.join('\n'));
  assert.deepEqual(files(g.all), before);
  w.s.now += NEEDED_MS + 1000;
  const [moved, ...rest] = await w.pass(); // groups are on by default
  assert.deepEqual([moved?.dir, rest], [g.all, []], w.log.join('\n'));
  assert.deepEqual(files(moved!.to!), before);
  fs.renameSync(moved!.to!, g.all);
  assert.equal(git(g.wt, ['status', '--porcelain']), '');
  // Put back, neither it nor a repository in it is taken again.
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual(await w.pass({ groups: true }), []);
  assert.match(w.log.join('\n'), /19 stays: it was set aside before, and somebody put it back/);
  fs.rmSync(path.join(g.sup, '.git', 'worktrees'), { recursive: true });
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual(await w.pass({ groups: true }), []);
  assert.match(w.log.join('\n'), /super stays: it was set aside before, and somebody put it back/);
  assert.deepEqual(files(g.s), Object.fromEntries(Object.entries(before).flatMap(([k, v]) => (k.startsWith(`s${path.sep}`) ? [[k.slice(2), v]] : []))));
});

test('a repository and its worktree set aside go after ASIDE_KEEP_MS, unless they were changed', async (t) => {
  const w = world(t);
  const [a, b, c] = [sideBySide(w, 'p/a'), sideBySide(w, 'p/b'), sideBySide(w, 'p/c', true)];
  const moved = await w.pass({ groups: true });
  assert.deepEqual(moved.map((x) => x.dir).sort(), [a.all, b.all, c.all], w.log.join('\n'));
  const at = (dir: string) => moved.find((x) => x.dir === dir)!.to!;
  put(path.join(at(b.all), 'wt', 'top.txt'), 'edited\n');
  w.s.now += ASIDE_KEEP_MS + 1000;
  await w.pass({ groups: true });
  assert.ok(!fs.existsSync(at(a.all)) && !fs.existsSync(at(c.all)), w.log.join('\n'));
  assert.ok(fs.existsSync(at(b.all)));
  assert.match(w.log.join('\n'), /stays: it was changed since/);
});

test('work in or beside a worktree, a worktree elsewhere, a remote and a protected name keep all of it', async (t) => {
  const w = world(t);
  const g = sideBySide(w);
  const stays = async (why: RegExp, make: () => void, undo: () => void) => {
    make();
    w.log.length = 0;
    w.s.now += NEEDED_MS + 1000;
    for (const m of w.d.seen!.values()) delete m.said;
    assert.deepEqual(await w.pass({ groups: true }), [], String(why));
    assert.match(w.log.join('\n'), why);
    undo();
  };
  const file = (p: string, s: string) => [() => put(p, s), () => fs.rmSync(p)] as const;
  const edit = (p: string) => [() => fs.appendFileSync(p, 'a plan\n'), () => put(p, 'one\n')] as const;
  await stays(/19 stays: wt\/notes.md is an edit or a new file/, ...file(path.join(g.wt, 'notes.md'), 'a plan\n'));
  await stays(/19 stays: wt\/a.txt is an edit or a new file/, ...edit(path.join(g.wt, 'a.txt')));
  await stays(
    /19 stays: x.git in it has a remote/,
    () => (git(g.all, ['clone', '-q', '--bare', g.s, 'x.git']), git(path.join(g.all, 'x.git'), ['config', 'remote.origin.url', 'https://example.com/x.git'])),
    () => fs.rmSync(path.join(g.all, 'x.git'), { recursive: true, force: true }),
  );
  const [away, back] = [path.join(w.root, 'wt'), g.wt];
  await stays(/19 stays: a worktree of it is not where git says/, () => fs.renameSync(back, away), () => fs.renameSync(away, back));
  await stays(/19 stays: notes.md is an edit or a new file/, ...file(path.join(g.all, 'notes.md'), 'a plan\n'));
  await stays(/19 stays: its git folder holds something .*worktrees\/wt\/plan.md/, ...file(path.join(g.sup, '.git', 'worktrees', 'wt', 'plan.md'), 'a plan\n'));
  // At any depth: with the folder, all that is in it goes. Empty, so nothing but its name can keep it.
  await stays(/19 stays: something protected is in it \(Packages\)/, () => put(path.join(g.all, 'Packages', 'x'), ''), () => fs.rmSync(path.join(g.all, 'Packages'), { recursive: true }));
  await stays(/19 stays: something protected is in it \(b\/c\/Assets\)/, () => put(path.join(g.all, 'b', 'c', 'Assets', 'x'), ''), () => fs.rmSync(path.join(g.all, 'b'), { recursive: true }));
  w.d.guard = (p) => (path.basename(p) === '.env' ? 'a protected name' : undefined);
  await stays(/19 stays: something protected is in it \(b\/.env\)/, () => put(path.join(g.all, 'b', '.env'), ''), () => fs.rmSync(path.join(g.all, 'b'), { recursive: true }));
  await stays(
    /19 stays: a worktree of it is elsewhere/,
    () => git(g.sup, ['worktree', 'add', '-q', '-b', 'far', path.join(w.root, 'far')]),
    () => git(g.sup, ['worktree', 'remove', '--force', path.join(w.root, 'far')]),
  );
  await stays(
    /19 stays: s\/.git in it has a remote/,
    () => git(g.s, ['remote', 'add', 'origin', 'https://example.com/x.git']),
    () => git(g.s, ['remote', 'remove', 'origin']),
  );
  await stays(
    /19 stays: a commit in it is by no test identity/,
    () => git(g.wt, ['commit', '-q', '--allow-empty', '-m', 'real'], PERSON),
    () => {},
  );
});

test('one that goes alone from a folder of worktrees is not taken for one put back; warn mode names the folder once', async (t) => {
  const w = world(t);
  const g = sideBySide(w);
  const lone = w.repo('p/19/lone');
  assert.deepEqual(await w.pass({ groups: false }), []); // the folder is named, and lone with it
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual((await w.pass({ groups: false })).map((x) => x.dir), [lone], w.log.join('\n'));
  w.s.now += NEEDED_MS + 1000;
  await w.pass({ act: false, groups: true });
  const users = w.s.users;
  assert.deepEqual((await w.pass({ act: false, groups: true })).map((x) => x.dir), [g.all]);
  assert.equal(w.s.users, users, 'named already: no processes listed and no walk again');
  assert.deepEqual((await w.pass({ groups: true })).map((x) => x.dir), [g.all], w.log.join('\n'));
  assert.doesNotMatch(w.log.join('\n'), /put it back/);
});

test('a repository in another one, with a remote of its own, keeps both', async (t) => {
  const w = world(t);
  const r = w.repo('r');
  const inner = path.join(r, 'inner');
  git(r, ['clone', '-q', r, inner]);
  await w.stays(r, /r stays: inner\/.git in it has a remote/);
});

test('a repository with a worktree directly in the temp folder never takes the temp folder with it', async (t) => {
  const w = world(t);
  const r = w.repo('r', (x) => git(x, ['worktree', 'add', '-q', '-b', 'other', '../wt']));
  assert.deepEqual(await w.pass({ groups: true }), []);
  assert.ok(fs.existsSync(r) && fs.existsSync(w.session));
});

test('when the look for clones that need it was cut short, it stays', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const borrowers = { of: async () => undefined, repos: async () => ({ dirs: [], cut: 'x could not be read' }) } as unknown as Borrowers;
  assert.deepEqual(await w.pass({ borrowers }), []);
  assert.ok(fs.existsSync(dir));
  assert.match(w.log.at(-1)!, /not every folder could be looked at/);
});

test('a worktree elsewhere with a folder named config at its top holds nothing back but what it fetches from', async (t) => {
  const w = world(t);
  const [dir, wanted] = [w.repo('r'), w.repo('wanted')];
  // BEAST, 2026-12-25: a worktree of another project, whose own folder `config` was read as a bare repository's file.
  const other = path.join(w.root, 'other');
  put(path.join(other, 'config', 'a.json'), '{}\n');
  git(other, ['init', '-q', '-b', 'main']);
  git(other, ['add', '.']);
  git(other, ['commit', '-qm', 'one'], PERSON);
  const slot = path.join(w.root, 'sandboxes', 'slot4');
  git(other, ['worktree', 'add', '-q', '--detach', slot]);
  // Its repository lies where no look goes, so only the worktree itself can tell what it fetches from.
  const far = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11265-far-')));
  t.after(() => fs.rmSync(far, { recursive: true, force: true }));
  fs.renameSync(other, path.join(far, 'other'));
  git(path.join(far, 'other'), ['worktree', 'repair', slot]);
  git(slot, ['remote', 'add', 'origin', wanted]);
  assert.ok(fs.statSync(path.join(slot, '.git')).isFile() && fs.statSync(path.join(slot, 'config')).isDirectory());
  assert.deepEqual((await w.pass()).map((x) => x.dir), [dir]);
  assert.ok(fs.existsSync(wanted));
  assert.match(w.log.join('\n'), /wanted stays: another clone needs it \(.*slot4\)/);
});

test('a submodule whose own remote is a test repository keeps it', async (t) => {
  const w = world(t);
  const [dir, sub] = [w.repo('r'), w.repo('sub')];
  const top = path.join(w.root, 'sandboxes', 'top');
  put(path.join(top, 'a.txt'), 'one\n');
  git(top, ['init', '-q', '-b', 'main']);
  git(top, ['submodule', 'add', '-q', sub, 'config']);
  // Only the submodule's own config names it now.
  git(top, ['config', 'submodule.config.url', 'https://example.com/x.git']);
  assert.ok(fs.statSync(path.join(top, 'config', '.git')).isFile());
  assert.deepEqual((await w.pass()).map((x) => x.dir), [dir]);
  assert.match(w.log.join('\n'), /sub stays: another clone needs it/);
});

test('a folder that may not be listed lets a repository be moved, never deleted; any other gap keeps it', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const shut = path.join(w.root, 'tmp', 'shut');
  // The real class, over a walk that tells of a folder it may not list.
  const look = (more: Partial<GitWalk>) => new Borrowers({ roots: () => [w.root], now: () => w.s.now, walk: async (...a) => ({ ...(await gitWalk(...a)), cut: `${shut} could not be read`, shut: [shut], ...more }) });
  assert.deepEqual(await w.pass({ borrowers: look({ other: 'the look took over 10 min' }) }), [], 'time ran out as well');
  assert.ok(fs.existsSync(dir));
  assert.match(w.log.at(-1)!, /stays: not every folder could be looked at .*took over 10 min/);

  // A clone that can be seen still keeps it.
  const needs = path.join(w.root, 'needs');
  git(w.root, ['clone', '-q', '--shared', dir, needs]);
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual(await w.pass({ borrowers: look({}) }), []);
  assert.match(w.log.join('\n'), /stays: another clone needs it/);
  fs.rmSync(needs, { recursive: true, force: true });

  w.s.now += NEEDED_MS + 1000;
  const moved = await w.pass({ borrowers: look({}) });
  assert.equal(moved.length, 1, w.log.join('\n'));
  assert.ok(!fs.existsSync(dir));
  assert.match(w.log.join('\n'), /1 folder could not be listed/);
  const entry = path.dirname(moved[0]!.to!);

  w.s.now += ASIDE_KEEP_MS + NEEDED_MS;
  w.log.length = 0;
  await w.pass({ borrowers: look({}) });
  assert.ok(fs.existsSync(path.join(entry, 'repo', '.git')), 'not deleted while a clone may be missing');
  assert.match(w.log.join('\n'), /stays: not every folder could be looked at/);

  // It can be listed at last, and the clone in it names the old place through a link.
  const link = path.join(w.root, 'link');
  fs.symlinkSync(w.session, link, 'junction');
  git(w.root, ['init', '-q', shut]);
  put(path.join(shut, '.git', 'objects', 'info', 'alternates'), `${path.join(link, 'r', '.git', 'objects')}\n`);
  w.s.now += NEEDED_MS + 1000;
  w.log.length = 0;
  await w.pass();
  assert.ok(fs.existsSync(path.join(entry, 'repo', '.git')), 'a clone names it through a link');
  assert.match(w.log.join('\n'), /stays: another clone needs it/);
  fs.rmSync(shut, { recursive: true, force: true });

  const was = path.join(w.root, 'closed-session', 'r');
  assert.ok(mayName(path.join(w.root, 'CLOSED~1', 'r', '.git'), was) && mayName(path.join(was, '.git'), was));
  assert.ok(!mayName(path.join(w.root, 'CLOSED~1', 'other'), was) && !mayName(path.join(w.root, 'CLOSED~1'), was));
  w.s.now += NEEDED_MS + 1000;
  await w.pass();
  assert.ok(!fs.existsSync(entry), w.log.join('\n'));
});

test('dozens of repositories: git is asked once for each, within the limit of a pass, and never again', async (t) => {
  const w = world(t);
  const first = w.repo('many/0');
  const n = 24;
  const calls = 15;
  assert.equal(GIT_CALLS_PER_PASS, 100);
  for (let i = 1; i < n; i++) fs.cpSync(first, path.join(w.session, 'many', String(i)), { recursive: true });
  const answer = await readObjects(path.join(first, '.git'));
  const read = async () => (w.s.git++, answer);
  assert.equal((await w.pass({ act: false, read, calls })).length, calls);
  assert.equal(w.s.git, calls);
  assert.equal(w.s.users, 1, 'the processes are listed once for the folder');
  assert.match(w.log.join('\n'), /9 repositories with no remote wait for the next pass/);
  assert.equal((await w.pass({ act: false, read, calls })).length, n);
  assert.equal(w.s.git, n);
  assert.equal((await w.pass({ read, calls })).length, n);
  assert.equal(w.s.git, n, 'a third pass asks git nothing');
});

test('a full holder takes no more, and nothing in it goes early', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const old = path.join(asideRoot(w.root), 'ffa-9', 'r-1');
  put(path.join(old, 'moved.json'), JSON.stringify({ from: 'x', at: w.s.now, bytes: ASIDE_MAX_BYTES, state: 'x' }));
  put(path.join(old, 'repo', 'a'));
  assert.deepEqual(await w.pass(), []);
  assert.match(w.log.at(-1)!, /is full/);
  assert.ok(fs.existsSync(dir) && fs.existsSync(path.join(old, 'repo', 'a')));
});

test('what was set aside goes after ASIDE_KEEP_MS, unless it was changed, is in use or its note is unreadable', async (t) => {
  const w = world(t);
  for (const n of ['a', 'b', 'c']) w.repo(n);
  const at = Object.fromEntries((await w.pass()).map((x) => [path.basename(x.dir), x.to!]));
  put(path.join(at.b!, 'work.txt'), 'somebody works here');
  put(path.join(path.dirname(at.c!), 'moved.json'), 'not json');
  w.s.now += ASIDE_KEEP_MS - 1000;
  await w.pass();
  assert.ok(fs.existsSync(at.a!), 'not before its time');
  w.s.now += 2000;
  await w.pass({ act: false });
  assert.ok(fs.existsSync(at.a!), 'warn removes nothing');
  w.s.user = 'node x';
  await w.pass();
  assert.ok(fs.existsSync(at.a!), 'nor while in use');
  w.s.user = undefined;
  await w.pass();
  assert.ok(!fs.existsSync(path.dirname(at.a!)));
  assert.ok(fs.existsSync(path.join(at.b!, 'work.txt')));
  assert.ok(fs.existsSync(at.c!));
  assert.match(w.log.join('\n'), /stays: it was changed since/);
});

test('objects git does not list, and text hidden in the git folder, keep it', async (t) => {
  const w = world(t);
  // A pack that lost its index, with a person's commit in it: cat-file does not mention it.
  const lost = path.join(w.root, 'lost');
  fs.mkdirSync(lost);
  git(lost, ['init', '-q', '-b', 'main']);
  git(lost, ['commit', '-q', '--allow-empty', '-m', 'real'], PERSON);
  git(lost, ['gc', '-q']);
  const packs = path.join(lost, '.git', 'objects', 'pack');
  const pack = fs.readdirSync(packs).find((f) => f.endsWith('.pack'))!;
  const dir = w.repo('r');
  const at = (...p: string[]) => path.join(dir, '.git', ...p);
  fs.copyFileSync(path.join(packs, pack), at('objects', 'pack', pack));
  await w.stays(dir, /has no index/);
  const idx = fs.readFileSync(path.join(packs, pack.replace(/pack$/, 'idx')));
  fs.writeFileSync(at('objects', 'pack', pack.replace(/pack$/, 'idx')), idx);
  await w.stays(dir, /by no test identity/);
  for (const f of fs.readdirSync(at('objects', 'pack'))) fs.rmSync(at('objects', 'pack', f), { force: true });
  // A submodule's git folder that lost its HEAD.
  fs.cpSync(path.join(lost, '.git'), at('modules', 's'), { recursive: true });
  fs.rmSync(at('modules', 's', 'HEAD'));
  await w.stays(dir, /something git did not put there \(\.git\/modules\/s\//);
  fs.rmSync(at('modules'), { recursive: true, force: true });
  for (const [f, text] of [['info/plan.md', 'plan'], ['COMMIT_EDITMSG', 'x'.repeat(2000)], ['objects/pack/tmp_pack_x', 'x']] as const) {
    const had = fs.existsSync(at(f)) ? fs.readFileSync(at(f)) : undefined;
    put(at(f), text);
    await w.stays(dir, /something git did not put there/);
    if (had) fs.writeFileSync(at(f), had);
    else fs.rmSync(at(f));
  }
  git(dir, ['gc', '-q']);
  assert.equal((await w.pass()).length, 1, 'packed by git, it goes');
});

test('a protected name on the way to it keeps it: with no repository left, the closed worker rule takes the folder whole', async (t) => {
  const w = world(t);
  const dir = w.repo('proj/r');
  put(path.join(w.session, 'proj', '.env'), 'SECRET=1');
  const guard = (p: string) => (path.basename(p) === '.env' ? 'a protected name' : undefined);
  assert.deepEqual(await w.pass({ guard }), []);
  assert.ok(fs.existsSync(dir));
  assert.match(w.log.at(-1)!, /something protected is beside it/);
  fs.rmSync(path.join(w.session, 'proj', '.env'));
  put(path.join(w.session, 'Assets', 'Work.cs'));
  await w.stays(dir, /something protected is beside it/);
  // In a folder with no repository, which that rule takes whole today too, it does not matter.
  fs.mkdirSync(path.join(w.session, 'other'));
  fs.renameSync(path.join(w.session, 'Assets'), path.join(w.session, 'other', 'Assets'));
  w.d.seen!.clear();
  assert.equal((await w.pass()).length, 1);
});

test('repositories git fails on take no turn from the next one', async (t) => {
  const w = world(t);
  for (const n of ['a', 'b']) w.repo(n);
  const good = w.repo('c');
  const read = async (g: string) => (g.startsWith(good) ? readObjects(g) : Promise.reject(new Error('late')));
  assert.deepEqual(await w.pass({ read, calls: 2 }), []);
  assert.deepEqual((await w.pass({ read, calls: 2 })).map((x) => x.dir), [good]);
});

test('one put back is never taken again, moved or copied, and written to while it is removed it stays', async (t) => {
  const w = world(t);
  const moved = w.repo('moved');
  const copied = w.repo('copied');
  const busy = w.repo('busy');
  const at = Object.fromEntries((await w.pass()).map((x) => [path.basename(x.dir), x.to!]));
  fs.renameSync(at.moved!, moved);
  fs.cpSync(at.copied!, copied, { recursive: true, preserveTimestamps: true });
  for (let i = 0; i < 2; i++) {
    w.s.now += ASIDE_KEEP_MS + 1000;
    // The process list is read after the first look at it: a file written then must be seen by the second.
    assert.deepEqual(await w.pass({ user: async () => (fs.existsSync(at.busy!) && put(path.join(at.busy!, 'late.txt'), 'late'), undefined) }), []);
    assert.ok(fs.existsSync(moved) && fs.existsSync(copied) && fs.existsSync(at.copied!));
    assert.equal(fs.readFileSync(path.join(at.busy!, 'late.txt'), 'utf8'), 'late');
  }
  assert.ok(!fs.existsSync(busy));
});

test('old ones are removed with one process listing, and none past the time limit', async (t) => {
  const w = world(t);
  for (const n of ['a', 'b', 'c']) w.repo(n);
  const all = (await w.pass()).map((x) => x.to!);
  w.s.now += ASIDE_KEEP_MS + 1000;
  w.s.users = 0;
  await w.pass({ phaseMs: -1 });
  assert.ok(all.every((p) => fs.existsSync(p)));
  assert.equal(w.s.users, 0);
  await w.pass();
  assert.ok(all.every((p) => !fs.existsSync(p)));
  assert.equal(w.s.users, 1);
});

test('a submodule pair that shares its object files goes aside, and both go in the end', async (t) => {
  const w = world(t);
  const s = w.repo('1/s');
  w.repo('1/super', (r) => {
    git(r, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', s.replace(/\\/g, '/'), 'sub']);
    git(r, ['commit', '-qm', 'sub']);
  });
  const done = await w.pass();
  assert.equal(done.length, 2, w.log.join('\n'));
  w.s.now += ASIDE_KEEP_MS + 1000;
  // A clone that takes its objects from one of them keeps that one.
  const shared = path.join(w.root, 'shared');
  const lender = done.find((x) => x.dir === s)!.to!;
  git(w.root, ['clone', '-q', '--shared', lender, shared]);
  await w.pass();
  assert.deepEqual(done.filter((x) => fs.existsSync(x.to!)).map((x) => x.dir), [s]);
  fs.rmSync(shared, { recursive: true, force: true });
  w.s.now += NEEDED_MS + 1000;
  await w.pass();
  assert.deepEqual(fs.readdirSync(asideRoot(w.root)), [], w.log.join('\n'));
});

test('one that stays does not cost a walk of the install on every pass', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  put(path.join(w.session, 'Assets', 'a'));
  let walks = 0;
  const borrowers = { of: async () => undefined, repos: async () => (walks++, { dirs: [] }) } as unknown as Borrowers;
  for (const act of [false, true]) for (let i = 0; i < 2; i++) assert.deepEqual(await w.pass({ act, borrowers }), []);
  assert.equal(walks, 0);
  fs.rmSync(path.join(w.session, 'Assets'), { recursive: true });
  w.s.now += NEEDED_MS + 1000;
  for (let i = 0; i < 3; i++) assert.deepEqual((await w.pass({ act: false, borrowers })).map((x) => x.dir), [dir]);
  assert.equal(walks, 1);
});

test('a move that cannot be made does not cost a walk of the install on every pass', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  let walks = 0;
  const borrowers = { of: async () => undefined, repos: async () => (walks++, { dirs: [] }) } as unknown as Borrowers;
  const user = async () => { throw new Error('no process list'); };
  for (let i = 0; i < 3; i++) assert.deepEqual(await w.pass({ act: i > 0, borrowers, user }), []);
  assert.equal(walks, 1);
  assert.match(w.log.join('\n'), /could not be moved \(.*no process list/);
  w.s.now += NEEDED_MS + 1000;
  assert.deepEqual((await w.pass({ borrowers })).map((x) => x.dir), [dir]);
  assert.equal(walks, 2);
});

test('before an old one is deleted: a clone made beside it, a walk cut short and a process started during the walk keep it', async (t) => {
  const w = world(t);
  w.repo('r');
  const lender = (await w.pass())[0]!.to!;
  w.s.now += ASIDE_KEEP_MS + 1000;
  const mine = path.join(path.dirname(path.dirname(lender)), 'mine');
  git(w.root, ['clone', '-q', '--shared', lender, mine]);
  await w.pass();
  assert.equal(git(mine, ['log', '--format=%s']), 'one');
  assert.match(w.log.join('\n'), /stays: another clone needs it/);
  fs.rmSync(mine, { recursive: true, force: true });

  let walks = 0;
  w.s.now += NEEDED_MS + 1000;
  const cut = { of: async () => undefined, repos: async () => (walks++, { dirs: [], cut: 'late' }) } as unknown as Borrowers;
  for (let i = 0; i < 3; i++) await w.pass({ borrowers: cut });
  assert.equal(walks, 1);
  assert.ok(fs.existsSync(lender));

  w.s.now += NEEDED_MS + 1000;
  // The walk takes a minute, and a process starts in it meanwhile.
  await w.pass({ borrowers: { of: async () => undefined, repos: async () => ((w.s.now += 60_000), (w.s.user = 'node work'), { dirs: [] }) } as unknown as Borrowers });
  assert.ok(fs.existsSync(lender));
  assert.match(w.log.join('\n'), /stays: node work/);
  w.s.user = undefined;
  await w.pass();
  assert.ok(!fs.existsSync(lender), w.log.join('\n'));
});

test('a file or a clone put beside the repository, and a process started, while the install is walked keep an old one', async (t) => {
  const w = world(t);
  w.repo('r');
  const old = (await w.pass())[0]!.to!;
  const entry = path.dirname(old);
  const during = (ms: number, fn: () => void) => ({ of: async () => undefined, repos: async () => ((w.s.now += ms), fn(), { dirs: [] }) }) as unknown as Borrowers;
  w.s.now += ASIDE_KEEP_MS + 1000;
  await w.pass({ borrowers: during(0, () => put(path.join(entry, 'notes.txt'), 'work')) });
  assert.equal(fs.readFileSync(path.join(entry, 'notes.txt'), 'utf8'), 'work');
  assert.ok(fs.existsSync(old));
  assert.match(w.log.join('\n'), /put beside it meanwhile \(notes\.txt\)/);
  fs.rmSync(path.join(entry, 'notes.txt'));
  await w.pass({ borrowers: during(0, () => git(entry, ['clone', '-q', '--shared', old, 'mine'])) });
  assert.equal(git(path.join(entry, 'mine'), ['log', '--format=%s']), 'one');
  fs.rmSync(path.join(entry, 'mine'), { recursive: true, force: true });
  // The last look for clones is made after the rename, and takes time too.
  const last = (fn: (at: string) => void) => ({ repos: async () => ({ dirs: [] }), of: async (at: string) => void fn(at) }) as unknown as Borrowers;
  await w.pass({ borrowers: last((at) => put(path.join(at, 'notes.txt'), 'late')) });
  assert.equal(fs.readFileSync(path.join(entry, 'notes.txt'), 'utf8'), 'late');
  fs.rmSync(path.join(entry, 'notes.txt'));
  await w.pass({ borrowers: last((at) => put(path.join(at, 'repo', 'late.txt'), 'late')) });
  assert.equal(fs.readFileSync(path.join(old, 'late.txt'), 'utf8'), 'late');
  fs.rmSync(path.join(old, 'late.txt'));
  // Shorter than the half minute a process list is otherwise good for.
  await w.pass({ borrowers: during(20_000, () => (w.s.user = 'node work')) });
  assert.ok(fs.existsSync(old));
  w.s.user = undefined;
  await w.pass();
  assert.ok(!fs.existsSync(entry), w.log.join('\n'));
});

test('an old one stays while a clone elsewhere names the place it was at', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const old = (await w.pass())[0]!.to!;
  const other = path.join(w.root, 'other');
  git(w.root, ['init', '-q', other]);
  put(path.join(other, '.git', 'objects', 'info', 'alternates'), `${path.join(dir, '.git', 'objects').replace(/\\/g, '/')}\n`);
  w.s.now += ASIDE_KEEP_MS + 1000;
  await w.pass();
  assert.ok(fs.existsSync(old));
  assert.match(w.log.join('\n'), /another clone needs it/);
  fs.rmSync(other, { recursive: true, force: true });
  w.s.now += NEEDED_MS;
  await w.pass();
  assert.ok(!fs.existsSync(old), w.log.join('\n'));
});

test('a slow walk of the install does not leave the old ones to one a pass, and those that stay are looked at together', async (t) => {
  const w = world(t);
  for (const n of ['a', 'b', 'c']) w.repo(n);
  const all = (await w.pass()).map((x) => x.to!);
  w.s.now += ASIDE_KEEP_MS + 1000;
  let walks = 0;
  // As Borrowers does: one walk, remembered for the pass.
  const slow = { of: async () => undefined, repos: async () => (walks++ || (w.s.now += 5 * 60_000), { dirs: [] }) } as unknown as Borrowers;
  await w.pass({ borrowers: slow, phaseMs: 2 * 60_000 });
  assert.ok(all.every((p) => !fs.existsSync(p)), w.log.join('\n'));

  // Two that cannot go, found an hour apart: both are tried again in the same pass.
  w.s.now = (Math.floor(w.s.now / NEEDED_MS) + 1) * NEEDED_MS + 1000;
  let cuts = 0;
  const cut = { of: async () => undefined, repos: async () => (cuts++, { dirs: [], cut: 'late' }) } as unknown as Borrowers;
  w.repo('d');
  await w.pass({ borrowers: cut });
  w.repo('e');
  w.s.now += 3600_000;
  await w.pass({ borrowers: cut });
  assert.equal(cuts, 2);
  for (let i = 0; i < 6; i++) {
    w.s.now += 3600_000;
    await w.pass({ borrowers: cut });
  }
  assert.equal(cuts, 3);
});

test('a delete cut short is finished, and one stopped before it was decided gets its name back first', async (t) => {
  const w = world(t);
  for (const n of ['a', 'b', 'c']) w.repo(n);
  const [a, b, c] = (await w.pass()).map((x) => path.dirname(x.to!)) as [string, string, string];
  // a: stopped in the middle of its delete. b: stopped right after the rename, with a clone of c made in it.
  put(path.join(a, '.w11265-going'), '');
  fs.rmSync(path.join(a, 'repo', '.git', 'HEAD'));
  git(b, ['clone', '-q', '--shared', path.join(c, 'repo'), 'mine']);
  fs.renameSync(b, `${b}.ffclean-1798000000000`);
  // Something is at its name again: it gets another one, and does not stop the passes for good.
  put(path.join(b, 'log.txt'), 'x');
  w.s.now += ASIDE_KEEP_MS + 1000;
  // A look made before it had its name back does not see the clone in it.
  await w.pass({ borrowers: { of: async () => undefined, repos: async () => ({ dirs: [] }) } as unknown as Borrowers });
  assert.ok(fs.existsSync(path.join(c, 'repo')), w.log.join('\n'));
  const b2 = fs.readdirSync(path.dirname(b)).filter((n) => n.startsWith(`${path.basename(b)}-`));
  assert.equal(b2.length, 1);
  await w.pass();
  assert.ok(!fs.existsSync(a), w.log.join('\n'));
  assert.equal(git(path.join(path.dirname(b), b2[0]!, 'mine'), ['log', '--format=%s']), 'one');
  assert.ok(fs.existsSync(path.join(c, 'repo')));
  assert.equal(fs.readFileSync(path.join(b, 'log.txt'), 'utf8'), 'x');
});

test('one copied back while the install is walked stays set aside, and a file named like the old mark deletes nothing', async (t) => {
  const w = world(t);
  const dir = w.repo('r');
  const old = (await w.pass())[0]!.to!;
  put(path.join(path.dirname(old), 'going'), 'work');
  await w.pass();
  assert.ok(fs.existsSync(old));
  fs.rmSync(path.join(path.dirname(old), 'going'));
  w.s.now += ASIDE_KEEP_MS + 1000;
  await w.pass({ borrowers: { of: async () => undefined, repos: async () => (fs.mkdirSync(dir, { recursive: true }), { dirs: [] }) } as unknown as Borrowers });
  assert.ok(fs.existsSync(old), w.log.join('\n'));
  assert.match(w.log.join('\n'), /something is at .* again/);
});

test('w11307: a shared clone made between the borrower list and renameAway keeps the set-aside repository and restores its name', async (t) => {
  const w = world(t);
  w.repo('r');
  const lender = (await w.pass())[0]!.to!;
  const entry = path.dirname(lender);
  w.s.now += ASIDE_KEEP_MS + 1000;

  // Build the cached borrower list before the shared clone exists.
  const borrowers = new Borrowers({ roots: () => [w.root], now: () => w.s.now });
  await borrowers.repos();
  const late = path.join(w.root, 'late-shared');
  git(w.root, ['clone', '-q', '--shared', lender, late]);

  await w.pass({ borrowers });
  assert.ok(fs.existsSync(lender), 'set-aside repo was restored to its original name');
  assert.deepEqual(fs.readdirSync(path.dirname(entry)), [path.basename(entry)], 'no .ffclean-* folder left behind');
  assert.equal(git(late, ['log', '--format=%s']), 'one');
  git(late, ['fsck', '--full']);
  assert.match(w.log.join('\n'), /stays: another clone borrows its git objects/);
  fs.rmSync(late, { recursive: true, force: true });

  // When a folder cannot be inspected during the recheck after renameAway, the original name is restored too.
  w.s.now += NEEDED_MS + 1000;
  w.log.length = 0;
  const unreadable = {
    repos: async () => ({ dirs: [] }),
    of: async () => ({ by: [], why: 'it cannot be told whether another clone borrows its git objects: shut could not be read' }),
  } as unknown as Borrowers;
  await w.pass({ borrowers: unreadable });
  assert.ok(fs.existsSync(lender), 'set-aside repo was restored when a folder could not be inspected');
  assert.deepEqual(fs.readdirSync(path.dirname(entry)), [path.basename(entry)]);
  assert.match(w.log.join('\n'), /stays: it cannot be told whether another clone borrows its git objects/);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    w.s.now += NEEDED_MS + 1000;
    w.log.length = 0;
    const shut = path.join(w.root, 'shut');
    fs.mkdirSync(shut);
    const b2 = new Borrowers({ roots: () => [w.root], now: () => w.s.now });
    await b2.repos();
    fs.chmodSync(shut, 0);
    try {
      await w.pass({ borrowers: b2 });
    } finally {
      fs.chmodSync(shut, 0o755);
    }
    assert.ok(fs.existsSync(lender), 'set-aside repo was restored when fresh walk hit an unreadable folder');
    assert.deepEqual(fs.readdirSync(path.dirname(entry)), [path.basename(entry)]);
    assert.match(w.log.join('\n'), /stays: it cannot be told whether another clone borrows its git objects: .*shut could not be read/);
    fs.rmSync(shut, { recursive: true, force: true });
  }

  // Once the borrower and unreadable folder are gone, the set-aside repository is deleted.
  w.s.now += NEEDED_MS + 1000;
  await w.pass();
  assert.ok(!fs.existsSync(entry), w.log.join('\n'));
});
