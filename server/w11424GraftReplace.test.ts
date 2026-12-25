// w11424: git grafts (.git/info/grafts) and replace refs (refs/replace/*) must never make unsaved commits look saved in
// clean-up checks (lightFolders.ts, cleanup.ts, ffuSlots.ts), and a replace ref itself still counts as unsaved work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LIGHT_DIR, LightFolders, onlyHere, unsavedWork, type GitRun } from '../machine/lightFolders.ts';
import { localWorkWhy, unpushedWorkWhy } from './cleanup.ts';
import { checkoutWork, realFfuSlotDeps, repoDir, slotCheckout } from '../machine/ffuSlots.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { run } from './proc.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function makeLightFixture(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11424-light-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', pathToFileURL(bare).href, repo], { stdio: 'ignore' });
  const commit = (file: string, text = file): string => {
    fs.writeFileSync(path.join(repo, file), text);
    sh(repo, 'add', '.');
    sh(repo, 'commit', '-q', '-m', file);
    return sh(repo, 'rev-parse', 'HEAD');
  };
  sh(repo, 'checkout', '-q', '-B', 'main');
  const c1 = commit('one.txt', 'one\n');
  const c2 = commit('two.txt', 'two\n');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');

  // Intercepts only `remote get-url` so `isNetworkRemote` treats `origin` as a network remote while real git talks to `bare`.
  const git: GitRun = async (cwd, args, env) => {
    if (args[0] === 'remote' && args[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    return run('git', ['-C', cwd, ...args], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  const remove = (o: { over?: true; retire?: boolean } = {}) =>
    new LightFolders({ root: () => root, git, places: async () => [] }).remove('agent1', o);
  return { root, bare, dir, repo, c1, c2, commit, git, remove };
}

test('w11424 (1): .git/info/grafts making an unsaved commit a parent of a remote-listed tip refuses delete in retire, over, and plain modes', async (t) => {
  const f = makeLightFixture(t);
  sh(f.repo, 'checkout', '-q', '-b', 'unsaved');
  const u1 = f.commit('unsaved.txt', 'only here\n');
  sh(f.repo, 'checkout', '-q', 'main');
  fs.mkdirSync(path.join(f.repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, '.git', 'info', 'grafts'), `${f.c2} ${f.c1} ${u1}\n`);

  await assert.rejects(f.remove({ retire: true }), /delete refused/, 'retire must keep folder');
  assert.ok(fs.existsSync(f.repo));
  await assert.rejects(f.remove({ over: true }), /delete refused/, 'over must keep folder');
  assert.ok(fs.existsSync(f.repo));
  await assert.rejects(f.remove({}), /delete refused/, 'plain delete must keep folder');
  assert.ok(fs.existsSync(f.repo));
});

test('w11424 (2): git replace --graft making an unsaved commit a parent of a remote-listed tip refuses delete in over and retire modes', async (t) => {
  const f = makeLightFixture(t);
  sh(f.repo, 'checkout', '-q', '-b', 'unsaved');
  const u1 = f.commit('unsaved.txt', 'only here\n');
  sh(f.repo, 'checkout', '-q', 'main');
  sh(f.repo, 'replace', '--graft', f.c2, f.c1, u1);

  await assert.rejects(f.remove({ over: true }), /delete refused/, 'over must keep folder');
  assert.ok(fs.existsSync(f.repo));
  await assert.rejects(f.remove({ retire: true }), /delete refused/, 'retire must keep folder');
  assert.ok(fs.existsSync(f.repo));
});

test('w11424 (3): a replace ref from the old listed commit to a rewritten one refuses delete in over and retire modes', async (t) => {
  const f = makeLightFixture(t);
  sh(f.repo, 'checkout', '-q', '-b', 'rewritten', f.c1);
  const rewritten = f.commit('two.txt', 'rewritten content\n');
  sh(f.repo, 'checkout', '-q', 'main');
  sh(f.repo, 'replace', f.c2, rewritten);

  await assert.rejects(f.remove({ over: true }), /delete refused/, 'over must keep folder');
  assert.ok(fs.existsSync(f.repo));
  await assert.rejects(f.remove({ retire: true }), /delete refused/, 'retire must keep folder');
  assert.ok(fs.existsSync(f.repo));
});

test('w11424: a replace ref itself counts as unsaved work even when its target is already on the remote', async (t) => {
  const f = makeLightFixture(t);
  // Both c1 and c2 are already pushed on origin/main, so only the replace ref itself is unique to this clone.
  sh(f.repo, 'replace', f.c2, f.c1);

  assert.ok((await unsavedWork(f.dir, f.git)).length > 0, 'unsavedWork must report local replace ref');
  assert.ok((await onlyHere(f.dir, f.git)).length > 0, 'onlyHere must report local replace ref');
  await assert.rejects(f.remove({ over: true }), /delete refused/, 'over must keep folder with local replace ref');
  await assert.rejects(f.remove({ retire: true }), /delete refused/, 'retire must keep folder with local replace ref');
  assert.ok(fs.existsSync(f.repo));
});

test('w11424: cleanup.ts localWorkWhy and unpushedWorkWhy ignore grafts and replace refs, and keep local replace refs', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11424-cleanup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);

  const makeClone = (name: string) => {
    const repo = path.join(root, name);
    execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
    return repo;
  };

  // Seed remote with c1 -> c2 (using non-test author so isTestsOwnClone is false).
  const seed = makeClone('seed');
  const commitAs = (repo: string, file: string, text = file) => {
    fs.writeFileSync(path.join(repo, file), text);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Alice Dev', '-c', 'user.email=alice@nevergames.dev', 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, '-c', 'user.name=Alice Dev', '-c', 'user.email=alice@nevergames.dev', 'commit', '-q', '-m', file], { stdio: 'ignore' });
    return sh(repo, 'rev-parse', 'HEAD');
  };
  sh(seed, 'checkout', '-q', '-B', 'main');
  const c1 = commitAs(seed, 'one.txt');
  const c2 = commitAs(seed, 'two.txt');
  sh(seed, 'push', '-q', '-u', 'origin', 'main');

  // Case A: .git/info/grafts hides unsaved commit on HEAD from origin/main
  const graftRepo = makeClone('graft');
  const u1 = commitAs(graftRepo, 'unsaved.txt', 'unsaved\n');
  fs.mkdirSync(path.join(graftRepo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(graftRepo, '.git', 'info', 'grafts'), `${c2} ${c1} ${u1}\n`);
  assert.ok(await localWorkWhy(graftRepo), 'localWorkWhy must detect unsaved commit despite .git/info/grafts');
  assert.ok(await unpushedWorkWhy(graftRepo), 'unpushedWorkWhy must detect unsaved commit despite .git/info/grafts');

  // Case B: git replace --graft hides unsaved commit on HEAD from origin/main
  const replaceGraftRepo = makeClone('replace-graft');
  const u2 = commitAs(replaceGraftRepo, 'unsaved2.txt', 'unsaved2\n');
  sh(replaceGraftRepo, 'replace', '--graft', c2, c1, u2);
  assert.ok(await localWorkWhy(replaceGraftRepo), 'localWorkWhy must detect unsaved commit despite git replace --graft');
  assert.ok(await unpushedWorkWhy(replaceGraftRepo), 'unpushedWorkWhy must detect unsaved commit despite git replace --graft');

  // Case C: replace ref pointing to an already-pushed commit is still local-only work
  const replaceRefRepo = makeClone('replace-ref');
  sh(replaceRefRepo, 'replace', c2, c1);
  assert.ok(await localWorkWhy(replaceRefRepo), 'localWorkWhy must keep clone with local replace ref');
  assert.ok(await unpushedWorkWhy(replaceRefRepo), 'unpushedWorkWhy must keep clone with local replace ref');

  // Case D (review finding 1): replace ref is still kept when another branch has stale tracking ref (hasCommits > 0)
  sh(replaceRefRepo, 'checkout', '-q', '-b', 'side');
  commitAs(replaceRefRepo, 'side.txt', 'side\n');
  sh(replaceRefRepo, 'push', '-q', 'origin', 'side:refs/heads/side');
  sh(replaceRefRepo, 'checkout', '-q', 'main');
  assert.ok(await localWorkWhy(replaceRefRepo), 'localWorkWhy must keep clone with local replace ref even when hasCommits > 0');
  assert.ok(await unpushedWorkWhy(replaceRefRepo), 'unpushedWorkWhy must keep clone with local replace ref even when hasCommits > 0');
});

test('w11424: moveRescue rescueCheckout does not drop dirty edits when HEAD is replaced via refs/replace', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11424-mr-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const repo = path.join(root, 'repo');
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(repo, 'one.txt'), 'one\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'c1');
  const c1 = sh(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'two.txt'), 'two\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'c2');
  const c2 = sh(repo, 'rev-parse', 'HEAD');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');

  // Replace HEAD (c2) with c1, and delete two.txt in working tree so tree matches c1
  sh(repo, 'replace', c2, c1);
  fs.rmSync(path.join(repo, 'two.txt'));

  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  const res = await rescueCheckout(
    {
      session: 'sess1234',
      request: 'w11424',
      save: true,
      targets: [{ dir: repo, label: 'mr' }],
      scratch,
      localOrigin: true,
      git: async (args, cwd, env) => {
        const r = await run('git', args, { cwd, timeoutMs: 60_000, env: { ...process.env, ...env } });
        return { code: r.code, out: r.stdout, err: r.stderr };
      },
      publish: async () => 'att_test',
    },
    { dir: repo, label: 'mr' },
  );
  assert.ok(res.dirty > 0, 'dirty count must reflect deletion of two.txt');
  assert.ok(res.rescue?.pushed, 'rescue must push snapshot commit instead of dropping dirty deletion');
});

test('w11424: ffuSlots checkoutWork ignores grafts and replace refs hiding unpushed commits', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11424-slot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = path.join(root, 'seed');
  execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'ignore' });
  sh(seed, 'checkout', '-q', '-B', 'main');
  fs.writeFileSync(path.join(seed, 'a.txt'), 'a\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-q', '-m', 'c1');
  const c1 = sh(seed, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(seed, 'b.txt'), 'b\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-q', '-m', 'c2');
  const c2 = sh(seed, 'rev-parse', 'HEAD');
  sh(seed, 'push', '-q', '-u', 'origin', 'main');

  // Set up an ffu-slot layout using the real slot paths: repoDir(root) (bare) + worktree slotCheckout(root, 'slot1')
  const shared = repoDir(root);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', bare, shared], { stdio: 'ignore' });
  sh(shared, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  sh(shared, 'fetch', '-q', 'origin');
  const wt = slotCheckout(root, 'slot1');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  sh(shared, 'worktree', 'add', '-q', '-b', 'work', wt, 'origin/main');

  // Make an unpushed commit in slot1
  fs.writeFileSync(path.join(wt, 'unsaved.txt'), 'slot work\n');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-q', '-m', 'slot unsaved');
  const u1 = sh(wt, 'rev-parse', 'HEAD');

  const d = realFfuSlotDeps({ ...process.env, FF_WORKER_ROOT: root, FF_SESSION_ID: 'test-sess' });

  // Graft makes c2 (origin/main) appear to have u1 as parent
  fs.mkdirSync(path.join(shared, 'info'), { recursive: true });
  const graftPath = path.join(shared, 'info', 'grafts');
  fs.writeFileSync(graftPath, `${c2} ${c1} ${u1}\n`);
  assert.ok(checkoutWork(d, 'slot1'), 'checkoutWork must detect unpushed commit despite .git/info/grafts');
  fs.rmSync(graftPath, { force: true });

  // git replace --graft makes c2 appear to have u1 as parent
  sh(wt, 'replace', '--graft', c2, c1, u1);
  assert.ok(checkoutWork(d, 'slot1'), 'checkoutWork must detect unpushed commit despite git replace --graft');
});
