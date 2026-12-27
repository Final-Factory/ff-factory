/** w10991: a repo that only looks like a test's keeps its real commits, and a clone in an ignored folder keeps the clone around it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clonesInside, hasRealCommits, localWorkWhy, ownUnpushedWork, unpushedWorkWhy } from '../server/cleanup.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const REAL = 'Dev <1+dev@users.noreply.github.com>';
const TEST = 'test <test@example.com>';
const git = (cwd: string, who: string, ...a: string[]) => {
  const [, name, email] = /^(.*) <(.*)>$/.exec(who)!;
  const id = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return execFileSync('git', a, { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
};
const put = (p: string, s = 'x\n') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

function session(t: { after: (fn: () => void) => void }): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10991-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  fs.mkdirSync(s, { recursive: true });
  return s;
}
function repo(dir: string, who: string, files: Record<string, string> = { 'a.txt': 'one\n' }): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, who, 'init', '-q', '-b', 'main');
  for (const [f, s] of Object.entries(files)) put(path.join(dir, f), s);
  git(dir, who, 'add', '.');
  git(dir, who, 'commit', '-qm', 'one');
  return dir;
}
/** A clone whose commits are all on its remote, a bare repository beside it, and which ignores `target/`. */
function pushed(s: string, name = 'ffu'): string {
  const dir = repo(path.join(s, name), REAL, { 'a.txt': 'one\n', '.gitignore': 'target/\n' });
  git(s, REAL, 'init', '-q', '--bare', '-b', 'main', `${name}.git`);
  git(dir, REAL, 'remote', 'add', 'origin', path.join(s, `${name}.git`));
  git(dir, REAL, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

test('w10991: a repo with a test e-mail or a fixture\'s name goes only when every commit is a test\'s', async (t) => {
  const s = session(t);
  for (const name of ['prototype', 'w2255-AbC123', 'prepush-sc-AbC123']) {
    const dir = repo(path.join(s, name), REAL);
    if (name === 'prototype') git(dir, REAL, 'config', 'user.email', 'test@example.com');
    assert.match((await unpushedWorkWhy(dir)) ?? '', /1 commit on no remote/, name);
  }
  const mixed = repo(path.join(s, 'w6998-AbC123'), TEST);
  assert.equal(await unpushedWorkWhy(mixed), undefined);
  git(mixed, REAL, 'commit', '-q', '--allow-empty', '-m', 'real');
  git(mixed, TEST, 'reset', '-q', '--hard', 'HEAD~1');
  assert.match((await unpushedWorkWhy(mixed)) ?? '', /on no remote/, 'a real commit only the reflog names');
  const ci = repo(path.join(s, 'prepush-sc-XyZ789'), 'CI <1+ci@users.noreply.github.com>');
  assert.equal(await unpushedWorkWhy(ci), undefined, 'scripts/prepush.test.ts commits so');
});

test('w10991: a clone in an ignored folder keeps the clone around it, however deep', async (t) => {
  const s = session(t);
  const outer = pushed(s);
  put(path.join(outer, 'target', 'debug', 'x.o'));
  assert.equal(await unpushedWorkWhy(outer), undefined);
  assert.equal(await localWorkWhy(outer), undefined);
  const inner = repo(path.join(outer, 'target', 'a', 'b', 'c', 'd', 'e', 'Library', 'node_modules', 'proto'), REAL);
  for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(outer)) ?? '', /clone target\/a\/b\/c\/d\/e\/Library\/node_modules\/proto: 1 commit on no remote/);
  git(s, REAL, 'init', '-q', '--bare', '-b', 'main', 'inner.git');
  git(inner, REAL, 'remote', 'add', 'origin', path.join(s, 'inner.git'));
  git(inner, REAL, 'push', '-q', '-u', 'origin', 'main');
  for (const why of [unpushedWorkWhy, localWorkWhy]) assert.equal(await why(outer), undefined, 'a pushed one does not');
});

test('w10991: so does a bare repository, and a clone inside a test\'s own repo', async (t) => {
  const s = session(t);
  const outer = pushed(s);
  const src = repo(path.join(s, 'src'), REAL);
  git(s, REAL, 'clone', '-q', '--bare', src, path.join(outer, 'target', 'only.git'));
  fs.rmSync(src, { recursive: true });
  for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(outer)) ?? '', /clone target\/only\.git: .*on no remote/);

  const fixture = repo(path.join(s, 'w2255-AbC123'), TEST, { '.gitignore': 'out/\n' });
  assert.equal(await unpushedWorkWhy(fixture), undefined);
  repo(path.join(fixture, 'out', 'real'), REAL);
  assert.match((await unpushedWorkWhy(fixture)) ?? '', /clone out\/real: 1 commit on no remote/);
});

test('w10991: clones in clones are followed, and too many levels keep the outer one', async (t) => {
  const s = session(t);
  const chain = (name: string, levels: number) => {
    const dirs = [pushed(s, name)];
    for (let i = 1; i <= levels; i++) {
      const at = path.join(dirs.at(-1)!, 'target', 'in');
      fs.mkdirSync(path.dirname(at), { recursive: true });
      git(s, REAL, 'clone', '-q', path.join(s, `${name}.git`), at);
      dirs.push(at);
    }
    return dirs;
  };
  const three = chain('three', 3);
  assert.equal(await unpushedWorkWhy(three[0]!), undefined);
  git(three[3]!, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  assert.match((await unpushedWorkWhy(three[0]!)) ?? '', /1 commit on no remote/);
  assert.match((await unpushedWorkWhy(chain('six', 6)[0]!)) ?? '', /clones more than 4 levels down were not checked/);
});

test('w10991: a folder that cannot be read keeps the clone', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const outer = pushed(session(t));
  const shut = path.join(outer, 'target', 'shut');
  put(path.join(shut, 'x'));
  fs.chmodSync(shut, 0);
  try {
    for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(outer)) ?? '', /not every folder in it could be searched for clones \(target\/shut: EACCES\)/);
  } finally {
    fs.chmodSync(shut, 0o700);
  }
});

test('w10991: a link in an ignored folder is not followed', { skip: process.platform === 'win32' }, async (t) => {
  const s = session(t);
  const outer = pushed(s);
  fs.mkdirSync(path.join(outer, 'target'));
  fs.symlinkSync(repo(path.join(s, 'elsewhere'), REAL), path.join(outer, 'target', 'link'));
  assert.equal(await unpushedWorkWhy(outer), undefined);
});

test('w10991: a search that reaches its limit says so', async (t) => {
  const outer = pushed(session(t));
  for (let i = 0; i < 30; i++) put(path.join(outer, 'target', `d${i % 5}`, `f${i}`));
  assert.deepEqual(await clonesInside(outer), { repos: [], unread: undefined });
  assert.match((await clonesInside(outer, [], 20)).unread ?? '', /more than 20 files and folders/);
});

test('w10991: a git stopped at its time limit has not said there is no work', async (t) => {
  const dir = repo(path.join(session(t), 'ffu'), REAL);
  const stopped = async (): Promise<string> => { throw Object.assign(new Error('stopped'), { killed: true, signal: 'SIGTERM' }); };
  assert.deepEqual(await ownUnpushedWork(dir, stopped, 1000), ['git did not answer in time']);
  const scan = async (): Promise<string> => { throw Object.assign(new Error('scan'), { code: 128, scanTimedOut: true }); };
  assert.deepEqual(await ownUnpushedWork(dir, scan, 1000), ['git did not answer in time'], "the fence's own look at the config");
  const refused = async (): Promise<string> => { throw Object.assign(new Error('fatal'), { killed: false, code: 128 }); };
  assert.deepEqual(await ownUnpushedWork(dir, refused, 1000), ['git refused to say what it holds'], 'a whole repository with a commit (w11039)');
  fs.rmSync(path.join(dir, '.git', 'HEAD'));
  assert.deepEqual(await ownUnpushedWork(dir, refused, 1000), []);
});

test('w10991: a repository inside a folder the clone tracks, and one git cannot read, keep the clone', async (t) => {
  const s = session(t);
  const tracks = pushed(s, 'tracks');
  put(path.join(tracks, 'tools', 'x', 'a'));
  git(tracks, REAL, 'add', '.');
  git(tracks, REAL, 'commit', '-qm', 'tools');
  git(tracks, REAL, 'push', '-q');
  repo(path.join(tracks, 'tools', 'x'), REAL);
  for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(tracks)) ?? '', /clone tools\/x: 1 commit on no remote/);

  const outer = pushed(s);
  const inner = repo(path.join(outer, 'target', 'proto'), REAL);
  for (const [file, text] of [['HEAD', ''], ['config', '[core\n']] as const) {
    const p = path.join(inner, '.git', file);
    const was = fs.readFileSync(p);
    fs.writeFileSync(p, text);
    for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(outer)) ?? '', /clone target\/proto: its git state could not be read/, file);
    fs.writeFileSync(p, was);
  }
});

test('w10991: a submodule git cannot read keeps the clone; a half-deleted repository without objects does not', async (t) => {
  const s = session(t);
  const outer = pushed(s);
  const sub = repo(path.join(outer, 'sub'), REAL);
  git(outer, REAL, 'add', 'sub');
  git(outer, REAL, 'commit', '-qm', 'sub');
  git(outer, REAL, 'push', '-q');
  assert.match((await unpushedWorkWhy(outer)) ?? '', /submodule sub: 1 commit on no remote/);
  const head = path.join(sub, '.git', 'HEAD');
  fs.writeFileSync(head, '');
  for (const why of [unpushedWorkWhy, localWorkWhy]) assert.match((await why(outer)) ?? '', /submodule sub: its git state could not be read/);

  const other = pushed(s, 'other');
  put(path.join(other, 'target', 'half', '.git', 'config'), '');
  put(path.join(other, 'target', 'empty', '.git'), '');
  assert.equal(await unpushedWorkWhy(other), undefined);
});

test('w10991: a worktree in it whose git folder is gone holds no commit', async (t) => {
  const s = session(t);
  const outer = pushed(s);
  const main = repo(path.join(s, 'main'), REAL);
  git(main, REAL, 'worktree', 'add', '-q', path.join(outer, 'target', 'wt'), '-b', 'wt');
  assert.match((await unpushedWorkWhy(outer)) ?? '', /clone target\/wt: 1 commit on no remote/);
  fs.rmSync(main, { recursive: true, force: true });
  assert.equal(await unpushedWorkWhy(outer), undefined);
});

test('w10991: a fixture by name alone (installLeftovers) is one only while no real commit shows', async (t) => {
  const s = session(t);
  const tests = repo(path.join(s, 'agent-tools-AbC123', 'x'), TEST);
  assert.equal(await hasRealCommits(tests), false);
  git(tests, REAL, 'commit', '-q', '--allow-empty', '-m', 'real');
  assert.equal(await hasRealCommits(tests), true);
  const half = path.join(s, 'build-player-restore-0iti1_sb');
  put(path.join(half, '.git', 'config'), '');
  assert.equal(await hasRealCommits(half), false, 'a half-deleted one shows none');
});
