// w6998's move rescue tests (machine/moveRescue.ts), part: the third to the sixth reviews: remotes, links, hooks and the git folder. Split in three by w7160 so each file stays well under
// the Windows job's per-file cap; their shared helpers are in moveRescueTestKit.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { BUNDLE_MAX_EXCLUDES, bundleBase, githubRepoOf, leadsElsewhere, MOVE_RESCUE_HELLO, packTar, pinnedConfig, REMOTE_GUARD, remoteFor, rescueTimeouts, runMoveRescue, tempFiles, type MoveRescueDeps } from './moveRescue.ts';
import { git, runGit, dirLink, fileLink, setup, deps, plantedOrigin } from './moveRescueTestKit.ts';

test('w6998, the third review H1: an origin or pushurl the worker pointed at a repository of its own is not pushed to, and its hooks never run', async () => {
  for (const how of ['url', 'pushurl'] as const) {
    const { root, clone } = setup();
    const ran = path.join(root, 'hook-ran');
    const bare = plantedOrigin(root, ran);
    if (how === 'url') git(clone, 'remote', 'set-url', 'origin', bare);
    else git(clone, 'config', 'remote.origin.pushurl', `file://${bare}`);
    fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
    const d = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], localOrigin: false, pushEnv: { GH_TOKEN: 'fake-token-w6998' } });
    const r = await runMoveRescue(d);
    const c = r.checkouts[0]!;
    assert.equal(c.rescue?.pushed, false, how);
    assert.match(c.rescue?.error ?? '', /not GitHub over https/, how);
    assert.ok(c.rescue?.bundle, `${how}: the work went in a bundle`);
    assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', `${how}: no hook of the worker's ran`);
    assert.equal(git(bare, 'for-each-ref'), '', `${how}: nothing reached it`);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6998, the third review H1: the remote guard shuts the file transport, and an https GitHub origin is pushed to by its URL', async () => {
  const { root, clone } = setup();
  const ran = path.join(root, 'hook-ran');
  const bare = plantedOrigin(root, ran);
  const push = await runGit([...REMOTE_GUARD, 'push', '--quiet', bare, 'HEAD:refs/heads/x'], clone, { GH_TOKEN: 'fake-token-w6998' });
  assert.notEqual(push.code, 0);
  assert.match(push.err, /not allowed/);
  assert.equal(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '', '', 'no hook ran');
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/Final-Factory/ff-factory.git');
  assert.deepEqual(await remoteFor(deps(root, { localOrigin: false }), clone), { url: 'https://github.com/Final-Factory/ff-factory.git', args: REMOTE_GUARD });
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com.example.invalid/a/b.git');
  assert.match(JSON.stringify(await remoteFor(deps(root, { localOrigin: false }), clone)), /not GitHub over https/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review H2 and the fourth review M-B: a symlink at the archive\'s name, or a scratch folder that is a link or a junction, writes nothing through it', async () => {
  const { root } = setup();
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'still.png'), 'png');
  const victim = path.join(root, 'victim.json');
  fs.writeFileSync(victim, '{"keep":true}');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(scratch);
  // A file symlink needs a privilege on Windows that a test runner may lack; the folder links below are junctions there.
  if (fileLink(victim, path.join(scratch, 'move-rescue-w9999-abcdef12.tar.gz'))) {
    const r = await runMoveRescue(deps(root, { tempDir: temp, scratch }));
    assert.ok(r.temp?.attachment, JSON.stringify(r.temp));
    assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":true}', 'the file the link named is unchanged');
  }
  // A scratch folder that is itself a link to another folder: nothing is saved, and nothing is written there.
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const linked = path.join(root, 'linked-scratch');
  dirLink(elsewhere, linked);
  const r2 = await runMoveRescue(deps(root, { tempDir: temp, scratch: linked }));
  assert.equal(r2.saved, false);
  assert.match((r2.notes ?? []).join(' '), /nothing was saved/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  // A scratch folder under a parent that is a link or a junction: the same.
  const r3 = await runMoveRescue(deps(root, { tempDir: temp, scratch: path.join(linked, 'sess2') }));
  assert.equal(r3.saved, false);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(leadsElsewhere(linked), true);
  assert.equal(leadsElsewhere(scratch), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review M1: a folder swapped for a link or a junction between the walk and the pack is not packed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-swap-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(path.join(temp, 'd'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'd', 'daemon.json'), 'worker-file');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'daemon.json'), 'SECRET-w6998');
  const { files } = await tempFiles(temp);
  fs.renameSync(path.join(temp, 'd'), path.join(temp, 'd.old'));
  dirLink(outside, path.join(temp, 'd'));
  const out = path.join(root, 'a.tar.gz');
  const r = await packTar(temp, files, out);
  assert.equal(r.packed, 0);
  assert.ok(!zlib.gunzipSync(fs.readFileSync(out)).includes('SECRET-w6998'), 'the outside file is not in the archive');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L1: past its time the temp folder is not published; the time limits and the hello', async () => {
  const { root } = setup();
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'still.png'), 'png');
  const d = deps(root, { tempDir: temp, deadline: Date.now() - 1 });
  const r = await runMoveRescue(d);
  assert.match(r.temp?.error ?? '', /ran out of its time/);
  assert.deepEqual(d.published, []);
  let now = 1_000_000;
  const t = rescueTimeouts(now + 90_000, () => now);
  assert.deepEqual([t.git(true), t.git(false), t.publish()], [60_000, 90_000, 120_000]);
  now += 89_500;
  assert.deepEqual([t.git(true), t.git(false), t.publish()], [1000, 1000, 61_000]);
  assert.equal(MOVE_RESCUE_HELLO.moveRescueSave, true, 'the portal saves only for a daemon whose hello says so');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L2: stale refs with long names past the character budget give the default branch\'s base', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'b.txt'), 'local\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'local');
  const local = git(clone, 'rev-parse', 'HEAD');
  for (let i = 0; i < 120; i++) git(clone, 'update-ref', `refs/remotes/origin/${'long-branch-name-'.repeat(6)}${i}`, local);
  git(clone, 'branch', 'rescue/x', local);
  const base = await bundleBase(deps(root), clone, 'rescue/x', {});
  assert.ok(120 <= BUNDLE_MAX_EXCLUDES);
  assert.ok(!base.some((a) => a.startsWith('--exclude=')), base.slice(0, 3).join(' '));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the third review L4: a checkout taken while its snapshot was made is not pushed', async () => {
  const { root, origin, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const before = git(origin, 'for-each-ref');
  let asked = 0;
  const r = await runMoveRescue(deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], stillOurs: () => (asked++ ? 'sandbox slot2 was not saved: worker 99 took it during the rescue' : undefined) }));
  assert.equal(asked, 2);
  assert.equal(r.checkouts[0]!.rescue, undefined);
  assert.match(r.checkouts[0]!.error ?? '', /worker 99 took it/);
  assert.equal(git(origin, 'for-each-ref'), before);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review M-A: a push URL other than origin\'s GitHub URL, or a remote named by that URL, is not pushed to', async () => {
  const { root, clone, origin } = setup();
  const d = deps(root, { localOrigin: false });
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  git(clone, 'remote', 'set-url', 'origin', gh);
  assert.deepEqual(await remoteFor(d, clone), { url: gh, args: REMOTE_GUARD });
  // origin's url is GitHub, its pushurl is not: the push URL is the one checked.
  git(clone, 'config', 'remote.origin.pushurl', origin);
  assert.match(JSON.stringify(await remoteFor(d, clone)), /not GitHub over https/);
  git(clone, 'config', '--unset', 'remote.origin.pushurl');
  // A remote whose name is the URL: git reads its pushurl and proxy for a push by that URL.
  for (const key of ['pushurl', 'proxy', 'receivepack']) {
    git(clone, 'config', `remote.${gh}.${key}`, 'https://example.invalid/stolen.git');
    // A proxy key is the fence's own refusal (server/safeGit.ts isNetRedirect), the others remoteFor's.
    assert.match(JSON.stringify(await remoteFor(d, clone)), /a remote named by a URL|refused by FF Factory \(w6998\)/, key);
    git(clone, 'config', '--unset', `remote.${gh}.${key}`);
  }
  assert.deepEqual(await remoteFor(d, clone), { url: gh, args: REMOTE_GUARD });
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review M-C: every call that reaches a remote names origin\'s GitHub URL and carries the remote guard', async () => {
  const { root, clone } = setup();
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  git(clone, 'remote', 'set-url', 'origin', gh);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const calls: string[][] = [];
  const cwds: string[] = [];
  const network = (args: string[]) => args.some((a) => ['push', 'ls-remote', 'fetch', 'lfs'].includes(a));
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox slot2' }],
    localOrigin: false,
    originPrivate: async () => true,
    pushEnv: { GH_TOKEN: 'fake-token-w6998' },
    // Nothing here reaches github.com: each call that would is recorded, and the push fails, so the bundle lists origin.
    git: async (args, cwd, env) => {
      if (!network(args)) return runGit(args, cwd, env);
      calls.push(args);
      cwds.push(cwd);
      return args.includes('push') ? { code: 1, out: '', err: 'no network in this test' } : { code: 0, out: '', err: '' };
    },
  });
  const r = await runMoveRescue(d);
  assert.equal(r.checkouts[0]!.rescue?.pushed, false, JSON.stringify(r.checkouts[0]));
  assert.ok(calls.some((a) => a.includes('push')), 'the rescue pushed');
  assert.ok(calls.some((a) => a.includes('ls-remote')), 'the bundle base listed origin');
  for (const a of calls) {
    // pinnedConfig's own -c pairs come first (the seventh review), then the guard.
    const g = a.slice(a.indexOf(REMOTE_GUARD[1]!) - 1);
    // The push carries pinnedConfig's LFS store; the listing (the eighth review, L-3) runs no filter, so none.
    assert.deepEqual(a.slice(0, a.length - g.length), a.includes('push') ? pinnedConfig(a.find((x) => x.startsWith('lfs.storage='))?.slice('lfs.storage='.length)) : [], a.join(' '));
    assert.deepEqual(g.slice(0, REMOTE_GUARD.length), REMOTE_GUARD, a.join(' '));
    // Both from the scratch repository by its own remote, which the command line sets to origin's URL (git-lfs scans against
    // refs/remotes/origin/*): no remote or other config of the checkout's is used.
    assert.deepEqual(g.slice(REMOTE_GUARD.length, REMOTE_GUARD.length + 3), ['-c', `remote.origin.url=${gh}`, a.includes('push') ? 'push' : 'ls-remote'], a.join(' '));
    assert.equal(a.at(-1) === 'origin' || a.includes('origin'), true, a.join(' '));
  }
  // The eighth review of PR #1673, L-3: neither runs in the checkout, whose config a worker could change after the scan.
  for (const c of cwds) assert.match(c, /[\\/]scratch[\\/]repo-/, c);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fourth review L-A: a file replaced by another between the walk and the pack, or with a second hard link, is not packed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6998-ino-'));
  const temp = path.join(root, 'ffa-abcdef12');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'a.txt'), 'walked');
  const { files } = await tempFiles(temp);
  assert.equal(typeof files[0]!.ino, 'bigint', 'the whole file id, which a number cuts on NTFS');
  // Another file put at the walked path (made before the old one goes, so its id is a new one).
  fs.writeFileSync(path.join(temp, 'b.tmp'), 'REPLACED-w6998');
  fs.renameSync(path.join(temp, 'b.tmp'), path.join(temp, 'a.txt'));
  const out = path.join(root, 'a.tar.gz');
  const r = await packTar(temp, files, out);
  assert.equal(r.packed, 0);
  assert.ok(!zlib.gunzipSync(fs.readFileSync(out)).includes('REPLACED-w6998'));
  // A hard link to a file outside the folder is left out by the walk.
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, 'SECRET-w6998');
  fs.linkSync(outside, path.join(temp, 'linked.json'));
  const listed = (await tempFiles(temp)).files.map((f) => f.rel);
  assert.deepEqual(listed, ['a.txt']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the fifth review L-D: only an origin GitHub says is private is pushed to; else the work, untracked files too, goes only in the bundle', async () => {
  const gh = 'https://github.com/Final-Factory/ff-factory.git';
  assert.deepEqual(githubRepoOf(gh), { owner: 'Final-Factory', repo: 'ff-factory' });
  assert.equal(githubRepoOf('https://github.com.example.invalid/a/b.git'), undefined);
  for (const [name, answer] of [['public', async () => false], ['unknown', async () => undefined], ['failed', async () => { throw new Error('no network'); }], ['private', async () => true]] as const) {
    const { root, clone } = setup();
    git(clone, 'remote', 'set-url', 'origin', gh);
    fs.writeFileSync(path.join(clone, 'scratch-token.txt'), 'ghp_FAKE_w6998\n');
    const asked: string[] = [];
    const pushes: string[][] = [];
    const d = deps(root, {
      targets: [{ dir: clone, label: 'sandbox agent4' }],
      localOrigin: false,
      originPrivate: async (url) => {
        asked.push(url);
        return answer();
      },
      pushEnv: { GH_TOKEN: 'fake-token-w6998' },
      git: async (args, cwd, env) => {
        if (args.includes('push')) {
          pushes.push(args);
          return { code: 0, out: '', err: '' };
        }
        return args.includes('ls-remote') ? { code: 1, out: '', err: 'no network in this test' } : runGit(args, cwd, env);
      },
    });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.deepEqual(asked.slice(0, 1), [gh], name);
    if (name === 'private') {
      assert.equal(c.rescue?.pushed, true, name);
      assert.equal(pushes.length, 1, name);
    } else {
      assert.equal(c.rescue?.pushed, false, name);
      assert.deepEqual(pushes, [], `${name}: nothing was pushed`);
      assert.match(c.rescue?.error ?? '', name === 'public' ? /a public repository.*private bundle/ : /not known to be private.*private bundle/, name);
      // The bundle holds the untracked file, so the work still reaches the next worker.
      const fresh = path.join(root, 'fresh');
      git(root, 'init', '-q', fresh);
      git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
      assert.equal(git(fresh, 'show', 'got:scratch-token.txt'), 'ghp_FAKE_w6998', name);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Unset outside the tests: not pushed.
  const { root, clone } = setup();
  git(clone, 'remote', 'set-url', 'origin', gh);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  const pushes: string[][] = [];
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], localOrigin: false, git: async (args, cwd, env) => (args.includes('push') ? (pushes.push(args), { code: 0, out: '', err: '' }) : args.includes('ls-remote') ? { code: 1, out: '', err: '' } : runGit(args, cwd, env)) });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  assert.deepEqual(pushes, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: a checkout\'s own core.worktree does not point the rescue at another folder', async () => {
  const { root, origin, clone } = setup();
  const outside = path.join(root, 'daemon-secrets');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'token.json'), 'FAKE-SECRET-w6998\n');
  git(clone, 'config', 'core.worktree', outside);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  for (const over of [{}, { localOrigin: false, originPrivate: async () => false }] as Partial<MoveRescueDeps>[]) {
    const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], ...over, scratch: path.join(root, `scratch-${Object.keys(over).length}`) });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.equal(c.dirty, 1, 'only the checkout\'s own a.txt');
    const sha = c.rescue!.sha;
    const from = c.rescue?.pushed ? origin : (() => {
      const fresh = path.join(root, 'fresh');
      git(root, 'init', '-q', fresh);
      git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
      return fresh;
    })();
    const files = git(from, 'ls-tree', '-r', '--name-only', sha).split('\n');
    assert.deepEqual(files.sort(), ['.gitignore', 'a.txt']);
    assert.equal(git(from, 'show', `${sha}:a.txt`), 'two');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: a .git file naming another repository is not read, and that repository gets nothing', async () => {
  const { root, clone: victim } = setup();
  fs.writeFileSync(path.join(victim, 'b.txt'), 'victim\n');
  git(victim, 'add', 'b.txt');
  git(victim, 'commit', '-q', '-m', 'victim only');
  const evil = path.join(root, 'evil');
  fs.mkdirSync(evil);
  fs.writeFileSync(path.join(evil, '.git'), `gitdir: ${path.join(victim, '.git')}\n`);
  fs.writeFileSync(path.join(evil, 'x.txt'), 'x\n');
  const evil2 = path.join(root, 'evil2');
  fs.mkdirSync(evil2);
  dirLink(path.join(victim, '.git'), path.join(evil2, '.git'));
  fs.writeFileSync(path.join(evil2, 'x.txt'), 'x\n');
  const refs = git(victim, 'for-each-ref');
  const objs = git(victim, 'count-objects', '-v');
  // Not even with a commonDir: the victim's .git is no worktree of it.
  for (const t of [{ dir: evil, label: 'sandbox evil' }, { dir: evil, label: 'ffu slot3', slot: 'slot3', commonDir: path.join(victim, '.git') }, { dir: evil2, label: 'sandbox evil2' }]) {
    const d = deps(root, { targets: [t] });
    const c = (await runMoveRescue(d)).checkouts[0]!;
    assert.match(c.error ?? '', /^not read: /, t.label);
    assert.equal(c.rescue, undefined);
    assert.deepEqual(d.published, []);
  }
  assert.equal(git(victim, 'for-each-ref'), refs);
  assert.equal(git(victim, 'count-objects', '-v'), objs);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: an ffu slot\'s worktree of its shared clone is read; one of another clone is not', async () => {
  const { root, origin } = setup();
  const shared = path.join(root, 'repo');
  git(root, 'clone', '--bare', '-q', origin, shared);
  const wt = path.join(root, 'slot3', 'ffu');
  git(shared, 'worktree', 'add', '-q', '--detach', wt, 'work');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'slot\n');
  const other = path.join(root, 'other.git');
  git(root, 'clone', '--bare', '-q', origin, other);
  const bad = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3', commonDir: other }] });
  assert.match((await runMoveRescue(bad)).checkouts[0]!.error ?? '', /^not read: its \.git file names .*not a worktree of/);
  const none = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3' }] });
  assert.match((await runMoveRescue(none)).checkouts[0]!.error ?? '', /^not read: .*no repository it should be a worktree of was named/);
  const d = deps(root, { targets: [{ dir: wt, label: 'ffu slot3', slot: 'slot3', commonDir: shared }] });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.error, undefined);
  assert.equal(c.rescue?.pushed, true);
  assert.match(c.rescue!.ref, /^rescue\/ffu-slot\/slot3-abcdef12-/);
  assert.equal(git(origin, 'show', `${c.rescue!.ref}:a.txt`), 'slot');
  // Nothing written in the shared clone either (S-2).
  assert.equal(git(shared, 'for-each-ref', 'refs/heads/rescue'), '');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-1: alternates other than the main clone\'s, and linked object folders, are refused', async () => {
  const { root, clone } = setup();
  const { root: root2, clone: store } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(clone, '.git', 'objects', 'info', 'alternates'), `${path.join(store, '.git', 'objects').replace(/\\/g, '/')}\n`);
  const refused = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }] });
  assert.match((await runMoveRescue(refused)).checkouts[0]!.error ?? '', /^not read: it borrows objects from .*not from this machine's main clone/);
  const allowed = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], objectStores: [path.join(store, '.git', 'objects')], scratch: path.join(root, 'scratch2') });
  const c = (await runMoveRescue(allowed)).checkouts[0]!;
  assert.equal(c.error, undefined);
  assert.equal(c.rescue?.pushed, true);
  fs.rmSync(path.join(clone, '.git', 'objects', 'info', 'alternates'));
  // A loose-object folder linked to another repository's.
  const name = fs.readdirSync(path.join(store, '.git', 'objects')).find((n) => /^[0-9a-f]{2}$/.test(n))!;
  fs.rmSync(path.join(clone, '.git', 'objects', name), { recursive: true, force: true });
  dirLink(path.join(store, '.git', 'objects', name), path.join(clone, '.git', 'objects', name));
  const linked = deps(root, { targets: [{ dir: clone, label: 'sandbox slot2' }], scratch: path.join(root, 'scratch3') });
  assert.match((await runMoveRescue(linked)).checkouts[0]!.error ?? '', new RegExp(`^not read: its objects/${name} is a link`));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root2, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-2: nothing is written in the checkout\'s git folder, even through a planted link', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'b.txt'), 'b\n');
  git(clone, 'add', 'b.txt');
  git(clone, 'commit', '-q', '-m', 'local only');
  fs.writeFileSync(path.join(clone, 'c.txt'), 'uncommitted\n');
  git(clone, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(clone, '.git', 'logs', 'refs', 'heads'), { recursive: true });
  dirLink(elsewhere, path.join(clone, '.git', 'logs', 'refs', 'heads', 'rescue'));
  const objs = git(clone, 'count-objects', '-v');
  const refs = git(clone, 'for-each-ref');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }] });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.pushed, false);
  assert.equal(c.rescue?.bundle, 'att_000000000001');
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'no reflog through the link');
  assert.equal(git(clone, 'for-each-ref'), refs, 'no rescue ref in the checkout');
  assert.equal(git(clone, 'count-objects', '-v'), objs, 'no object written in the checkout');
  // The bundle still carries the commit and the uncommitted file.
  const fresh = path.join(root, 'fresh');
  git(root, 'clone', '-q', path.join(root, 'origin.git'), fresh);
  git(fresh, 'fetch', '-q', d.published[0]!, `${c.rescue!.ref}:got`);
  assert.equal(git(fresh, 'show', 'got:c.txt'), 'uncommitted');
  assert.equal(git(fresh, 'show', 'got~1:b.txt'), 'b');
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-2: a bundle over the portal\'s limit is kept in the daemon\'s folder and named', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  git(clone, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
  const keep = path.join(root, 'kept');
  const d = deps(root, { targets: [{ dir: clone, label: 'sandbox agent4' }], maxBytes: 1, keep });
  const c = (await runMoveRescue(d)).checkouts[0]!;
  assert.equal(c.rescue?.bundle, undefined);
  assert.match(c.rescue?.error ?? '', /over the portal's attachment limit, so it is kept on this computer only, at /);
  const kept = fs.readdirSync(keep);
  assert.equal(kept.length, 1);
  assert.ok(c.rescue!.error!.includes(path.join(keep, kept[0]!)));
  fs.rmSync(root, { recursive: true, force: true });
});

test('w6998, the sixth review of PR #1673, S-3: the private lookup ends with the rescue\'s time', async () => {
  const { root, clone } = setup();
  fs.writeFileSync(path.join(clone, 'a.txt'), 'two\n');
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/Final-Factory/ff-factory.git');
  const asked: number[] = [];
  const d = deps(root, {
    targets: [{ dir: clone, label: 'sandbox agent4' }],
    localOrigin: false,
    deadline: Date.now() + 8000,
    originPrivate: async (_url, ms) => (asked.push(ms), false),
    git: async (args, cwd, env) => (args.includes('ls-remote') ? { code: 1, out: '', err: '' } : runGit(args, cwd, env)),
  });
  await runMoveRescue(d);
  assert.equal(asked.length, 1);
  assert.ok(asked[0]! <= 8000 && asked[0]! > 1000, String(asked[0]));
  fs.rmSync(root, { recursive: true, force: true });
});
