import './testLocalRemotes.ts'; // the origin here is a bare repository in a temp folder
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { checkBaseClone, removeBaseClone, reportText, saveBaseClone, type BaseCloneTarget } from './baseCloneRemoval.ts';
import { baseCloneNone, NO_CLONE_FILE } from './baseClone.ts';
import { refreshBaseClone, refreshTick } from './baseRefresh.ts';

/** w11649: the main portal's clone goes only when nothing is only there, and its folder stays. Real git, throwaway folders. */

// The operation runs on the portal's Linux server; Windows has neither find, du nor the ownership it checks.
const skip = process.platform === 'win32' ? 'the portal server is Linux' : false;

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...a], { stdio: 'pipe' }).toString().trim();

function rig(t: TestContext) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-baseremove-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const [origin, work, root] = ['origin.git', 'work', 'srv'].map((d) => path.join(top, d)) as [string, string, string];
  const base = path.join(root, 'base');
  const game = path.join(root, 'projects', 'final-factory', 'base');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.dirname(game), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  git(work, 'switch', '-q', '-c', 'develop');
  fs.writeFileSync(path.join(work, 'README.md'), 'one\n');
  fs.writeFileSync(path.join(work, '.gitignore'), 'Library/\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'one');
  git(work, 'push', '-q', '-u', 'origin', 'develop');
  for (const d of [base, game]) execFileSync('git', ['clone', '-q', origin, d], { stdio: 'pipe' });
  git(base, 'checkout', '-q', '--detach', 'origin/develop');
  // A chat's transcript, filed under a name made from the clone's path (Claude Code).
  const chat = path.join(root, 'home', '.claude', 'projects', '-srv-fff-base', 'chat.jsonl');
  fs.mkdirSync(path.dirname(chat), { recursive: true });
  fs.writeFileSync(chat, '{"type":"user"}\n');
  const target: BaseCloneTarget = { root, base, url: origin, searchIn: [root], proc: path.join(top, 'proc') };
  return { top, origin, work, root, base, game, chat, target };
}
type Rig = ReturnType<typeof rig>;
const marker = (r: Rig) => JSON.parse(fs.readFileSync(path.join(r.root, 'data', NO_CLONE_FILE), 'utf8'));
const commit = (dir: string, file: string, msg: string) => {
  fs.writeFileSync(path.join(dir, file), `${msg}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
};

test('a clone with nothing of its own: check changes nothing, remove empties the same folder and keeps everything else', { skip }, (t) => {
  const r = rig(t);
  const before = fs.statSync(r.base);
  const c = checkBaseClone(r.target);
  assert.deepEqual([c.state, c.doubts, c.unsaved], ['clone', [], []]);
  assert.match(reportText(r.target, c), new RegExp(`Nothing was changed\\. To remove it: fffctl base-clone remove --plan ${c.plan} `));
  assert.deepEqual(fs.readdirSync(path.join(r.root, 'data')), [], 'check wrote nothing');
  assert.ok(fs.existsSync(path.join(r.base, '.git')));
  // The refresh timer moving the clone to newer code on GitHub is no new plan.
  commit(r.work, 'README.md', 'two');
  git(r.work, 'push', '-q');
  git(r.base, 'fetch', '-q');
  git(r.base, 'checkout', '-q', '--detach', 'origin/develop');
  assert.equal(checkBaseClone(r.target).plan, c.plan);
  assert.throws(() => removeBaseClone(r.target, 'aaaaaaaaaaaa', 'lothsahn'), /not the aaaaaaaaaaaa that was checked/);
  assert.throws(() => removeBaseClone(r.target, c.plan, ''), /--by/);
  assert.ok(fs.existsSync(path.join(r.base, 'README.md')), 'refusals touched nothing');
  const done = removeBaseClone(r.target, c.plan, 'lothsahn');
  assert.ok(done.freedBytes > 0);
  const after = fs.statSync(r.base);
  assert.deepEqual([after.ino, after.dev, after.mode, after.uid], [before.ino, before.dev, before.mode, before.uid], 'the same folder: a mount of it and a chat in it go on');
  assert.deepEqual(fs.readdirSync(r.base), []);
  assert.deepEqual([marker(r).state, marker(r).plan, marker(r).by], ['none', c.plan, 'lothsahn']);
  assert.equal(fs.readFileSync(r.chat, 'utf8'), '{"type":"user"}\n');
  assert.equal(git(r.game, 'status', '--porcelain'), '', "Final Factory's clone is whole");
  // Again: nothing to do, said so. Then the way back: a clone into the empty folder.
  assert.equal(checkBaseClone(r.target).state, 'none');
  assert.throws(() => removeBaseClone(r.target, c.plan, 'lothsahn'), /empty already/);
  execFileSync('git', ['clone', '-q', r.origin, r.base], { stdio: 'pipe' });
  assert.equal(fs.statSync(r.base).ino, before.ino);
});

/** Each of these makes the check refuse, and remove touch nothing. */
const doubts: [string, (r: Rig) => void, RegExp][] = [
  ['a linked worktree', (r) => void git(r.base, 'worktree', 'add', '-q', '--detach', path.join(r.top, 'linked')), /linked worktrees: linked/],
  ['a clone that borrows its objects', (r) => void execFileSync('git', ['clone', '-q', '--shared', r.base, path.join(r.root, 'borrower')], { stdio: 'pipe' }), /borrower\/\.git\/objects\/info\/alternates borrows its objects/],
  ['a link into it', (r) => fs.symlinkSync(path.join(r.base, 'README.md'), path.join(r.root, 'data', 'link')), /data\/link is a link into it/],
  ['objects borrowed from elsewhere', (r) => fs.writeFileSync(path.join(r.base, '.git/objects/info/alternates'), `${r.origin}/objects\n`), /borrows objects from another repository/],
  ['another origin', (r) => void git(r.base, 'remote', 'set-url', 'origin', 'https://github.com/x/y.git'), /its origin is/],
  ['a second remote', (r) => void git(r.base, 'remote', 'add', 'mine', r.origin), /other remotes than origin/],
  ['a git lock', (r) => fs.writeFileSync(path.join(r.base, '.git/index.lock'), ''), /in the middle of something there: index\.lock/],
  ['a merge half done', (r) => fs.writeFileSync(path.join(r.base, '.git/MERGE_HEAD'), `${git(r.base, 'rev-parse', 'HEAD')}\n`), /MERGE_HEAD/],
  ['a file git is told not to look at', (r) => void git(r.base, 'update-index', '--assume-unchanged', 'README.md'), /assume-unchanged/],
  ['GitHub not answering', (r) => fs.renameSync(r.origin, `${r.origin}.gone`), /GitHub did not say/],
  ["no clone of Final Factory's own", (r) => fs.rmSync(r.game, { recursive: true }), /Final Factory's own clone is not at/],
  ["Final Factory's clone of another repo", (r) => void git(r.game, 'remote', 'set-url', 'origin', 'https://github.com/x/y.git'), /is of "x\/y"/],
  ['a move under way', (r) => fs.writeFileSync(path.join(r.root, 'data', 'migrate-h4.request'), ''), /migrate-h4\.request/],
  ['git running there', (r) => {
    const p = path.join(r.target.proc!, '4242');
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'comm'), 'git\n');
    fs.writeFileSync(path.join(p, 'cmdline'), `git\0-C\0${r.base}\0fetch\0`);
  }, /git is running there: git \(pid 4242\)/],
  ['something mounted in it', (r) => {
    fs.mkdirSync(path.join(r.target.proc!, 'self'), { recursive: true });
    fs.writeFileSync(path.join(r.target.proc!, 'self', 'mountinfo'), `36 35 98:0 / ${r.base}/Library rw - ext4 /dev/sda1 rw\n`);
  }, /something is mounted at/],
];
for (const [name, make, why] of doubts) {
  test(`refused: ${name}`, { skip }, (t) => {
    const r = rig(t);
    const plan = checkBaseClone(r.target).plan;
    make(r);
    const c = checkBaseClone(r.target);
    assert.match(c.doubts.join('\n'), why);
    assert.match(reportText(r.target, c), /a removal is REFUSED/);
    assert.throws(() => removeBaseClone(r.target, c.plan || plan, 'lothsahn'), /refused, nothing was touched/);
    assert.ok(fs.existsSync(path.join(r.base, '.git')) && fs.existsSync(path.join(r.base, 'README.md')));
    assert.ok(!fs.existsSync(path.join(r.root, 'data', NO_CLONE_FILE)), 'no marker');
  });
}

test('only <root>/base, a real folder: another path or a link is refused before anything is read', { skip }, (t) => {
  const r = rig(t);
  assert.match(checkBaseClone({ ...r.target, base: r.game }).doubts[0], /only that one path is ever emptied/);
  assert.match(checkBaseClone({ ...r.target, base: `${r.root}/x/../base` }).doubts[0], /only that one path/);
  fs.renameSync(r.base, `${r.base}.real`);
  fs.symlinkSync(`${r.base}.real`, r.base);
  assert.match(checkBaseClone(r.target).doubts[0], /symbolic link/);
  assert.throws(() => removeBaseClone(r.target, 'aaaaaaaaaaaa', 'lothsahn'), /refused, nothing was touched/);
  // The command itself takes the server's path and no other.
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'baseCloneRemoval.ts'), 'check', r.root, r.base, r.origin, 'fff'], { encoding: 'utf8', env: { ...process.env, FFF_TEST_NOROOT: '' } });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /is not \/srv\/fff\/base/);
});

test('everything that is only there is named, saved, and only then may the clone go', { skip }, (t) => {
  const r = rig(t);
  const start = git(r.base, 'rev-parse', 'HEAD');
  git(r.base, 'branch', 'on-github');
  const branch = (git(r.base, 'switch', '-q', '-c', 'local'), commit(r.base, 'a.txt', 'local branch'));
  const gone = commit(r.base, 'b.txt', 'reset away');
  git(r.base, 'reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(r.base, 'README.md'), 'stashed\n');
  git(r.base, 'stash');
  const stash = git(r.base, 'rev-parse', 'refs/stash');
  git(r.base, 'tag', '-a', 'mine', '-m', 'a tag', start);
  const tag = git(r.base, 'rev-parse', 'refs/tags/mine');
  git(r.base, 'checkout', '-q', '--detach', 'origin/develop');
  fs.writeFileSync(path.join(r.base, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(r.base, 'new file.txt'), 'untracked\n');
  fs.mkdirSync(path.join(r.base, 'Library'));
  fs.writeFileSync(path.join(r.base, 'Library', 'x'), 'ignored\n');
  fs.writeFileSync(path.join(r.base, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nmine\n');
  const c = checkBaseClone(r.target);
  assert.deepEqual(c.doubts, []);
  const ids = c.unsaved.map((u) => u.id);
  for (const id of [branch, gone, stash, tag, 'README.md', 'new file.txt', 'Library/', '.git/hooks/pre-push']) assert.ok(ids.includes(id), `${id} in ${ids.join(' ')}`);
  assert.ok(!ids.includes(start), 'a commit GitHub has is not');
  assert.throws(() => removeBaseClone(r.target, c.plan, 'lothsahn'), /exist only there\. Run save first/);
  const dir = saveBaseClone(r.target, c.plan);
  assert.equal(dir, path.join(r.root, 'data', 'base-clone-saved', c.plan));
  // Restored from the copy alone: the commits into a fresh clone, the files into a folder.
  const back = path.join(r.top, 'back');
  execFileSync('git', ['clone', '-q', r.origin, back], { stdio: 'pipe' });
  git(back, 'fetch', '-q', path.join(dir, 'commits.bundle'), 'refs/saved/*:refs/saved/*');
  for (const s of [branch, gone, stash, tag]) git(back, 'cat-file', '-e', s);
  assert.equal(git(back, 'show', `${stash}:README.md`), 'stashed');
  fs.mkdirSync(path.join(r.top, 'files'));
  execFileSync('tar', ['-C', path.join(r.top, 'files'), '-xzf', path.join(dir, 'files.tar.gz')]);
  assert.equal(fs.readFileSync(path.join(r.top, 'files', 'new file.txt'), 'utf8'), 'untracked\n');
  assert.equal(fs.readFileSync(path.join(r.top, 'files', 'Library', 'x'), 'utf8'), 'ignored\n');
  assert.match(fs.readFileSync(path.join(dir, 'changed.patch'), 'utf8'), /\+changed/);
  // Something new after the save: another plan, and that is not saved.
  fs.writeFileSync(path.join(r.base, 'later.txt'), 'x\n');
  assert.throws(() => removeBaseClone(r.target, c.plan, 'lothsahn'), /not the/);
  fs.rmSync(path.join(r.base, 'later.txt'));
  // A copy that is damaged counts for nothing.
  const bundle = fs.readFileSync(path.join(dir, 'commits.bundle'));
  fs.writeFileSync(path.join(dir, 'commits.bundle'), 'broken');
  assert.equal(checkBaseClone(r.target).saved, undefined);
  fs.writeFileSync(path.join(dir, 'commits.bundle'), bundle);
  assert.equal(checkBaseClone(r.target).saved, dir);
  removeBaseClone(r.target, c.plan, 'lothsahn');
  assert.deepEqual(fs.readdirSync(r.base), []);
  assert.ok(fs.existsSync(path.join(dir, 'MANIFEST.json')), 'the copy stays');
});

test('a branch that moved on at GitHub after the last fetch: its older commits are not only here, one made here still is', { skip }, (t) => {
  const r = rig(t);
  const merged = commit(r.work, 'm.txt', 'merged');
  git(r.work, 'push', '-q');
  git(r.base, 'fetch', '-q');
  git(r.base, 'checkout', '-q', '--detach', 'origin/develop');
  commit(r.work, 'n.txt', 'merged later');
  git(r.work, 'push', '-q');
  const objects = () => git(r.base, 'count-objects', '-v');
  const before = objects();
  const c = checkBaseClone(r.target);
  assert.deepEqual([c.doubts, c.unsaved], [[], []]);
  assert.equal(objects(), before, 'the check fetched nothing into the clone');
  const mine = commit(r.base, 'o.txt', 'made here');
  assert.deepEqual(checkBaseClone(r.target).unsaved.map((u) => u.id), [mine]);
  assert.notEqual(merged, mine);
});

test('a dropped stash is found; a branch deleted on GitHub that was only fetched is a note', { skip }, (t) => {
  const r = rig(t);
  git(r.work, 'switch', '-q', '-c', 'theirs');
  const theirs = commit(r.work, 'c.txt', 'fetched');
  git(r.work, 'push', '-q', '-u', 'origin', 'theirs');
  git(r.base, 'fetch', '-q');
  git(r.work, 'push', '-q', 'origin', '--delete', 'theirs');
  git(r.base, 'fetch', '-q', '--prune');
  const c = checkBaseClone(r.target);
  assert.deepEqual(c.unsaved.filter((u) => u.id === theirs), []);
  assert.match(c.notes.join('\n'), /1 commits of branches since deleted on GitHub/);
  fs.writeFileSync(path.join(r.base, 'README.md'), 'stashed\n');
  git(r.base, 'stash');
  const stash = git(r.base, 'rev-parse', 'refs/stash');
  git(r.base, 'stash', 'drop', '-q');
  assert.ok(checkBaseClone(r.target).unsaved.some((u) => u.id === stash));
});

test('a removal that stopped half way goes on with the same plan, and only in that folder', { skip }, (t) => {
  const r = rig(t);
  const plan = checkBaseClone(r.target).plan;
  const st = fs.statSync(r.base);
  const half = { state: 'removing', plan, by: 'lothsahn', at: 'x', path: r.base, dev: st.dev, ino: st.ino };
  fs.renameSync(path.join(r.base, '.git'), path.join(r.base, '.git.removing'));
  assert.match(checkBaseClone(r.target).doubts.join(), /no removal of it was begun/, 'without the marker nobody knows what this is');
  fs.writeFileSync(path.join(r.root, 'data', NO_CLONE_FILE), JSON.stringify({ ...half, ino: st.ino + 1 }));
  assert.match(checkBaseClone(r.target).doubts.join(), /no removal of it was begun/, 'another folder than the one it began in');
  fs.writeFileSync(path.join(r.root, 'data', NO_CLONE_FILE), JSON.stringify(half));
  assert.equal(checkBaseClone(r.target).state, 'half-removed');
  removeBaseClone(r.target, plan, 'lothsahn');
  assert.deepEqual(fs.readdirSync(r.base), []);
  assert.equal(marker(r).state, 'none');
});

test('the portal: quiet about a clone removed on purpose, loud about one that vanished or is a project cell\'s', { skip }, async (t) => {
  const r = rig(t);
  const cfg = { repo: { basePath: r.base, url: 'https://github.com/x/y.git' }, defaultBase: 'origin/develop', dataDir: path.join(r.root, 'data') };
  removeBaseClone(r.target, checkBaseClone(r.target).plan, 'lothsahn');
  const failed: string[] = [];
  const alert = { fetched: () => undefined, failed: (line: string) => void failed.push(line) };
  const refresh = () => refreshBaseClone(cfg.repo.basePath, cfg.defaultBase, cfg.dataDir);
  assert.equal(baseCloneNone(cfg), true);
  assert.equal(await refreshTick(cfg, alert, refresh), undefined);
  assert.deepEqual(failed, []);
  assert.equal(baseCloneNone({ ...cfg, cellMode: { id: 'final-factory' } }), false);
  fs.rmSync(path.join(cfg.dataDir, NO_CLONE_FILE));
  assert.equal(baseCloneNone(cfg), false);
  await refreshTick(cfg, alert, refresh);
  assert.match(failed.join(), /^no base clone at /);
});
