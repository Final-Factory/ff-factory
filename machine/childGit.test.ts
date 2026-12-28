/**
 * w11555: a project's light child starts git, and does its file work in worker-written folders, inside the workers' fence.
 * The live legs run the real fence of the OS they are on (Landlock, sandbox-exec, a Low node), with the worker's part played by
 * a step between the config scan and git's own start, so the race is won every time.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { restoreBundle } from '../server/agyAccounts.ts';
import { writePluginBridge } from '../server/agyQuery.ts';
import { fencedCopy, fencedFiles, fencedFilesSync, fencedRead, safeRename, safeUnlink, type FencedOp } from '../server/fencedFiles.ts';
import { guardFiles } from '../server/fenceGuard.ts';
import { removeTree, run } from '../server/proc.ts';
import { removeTree as removeAway, renameAway } from '../server/renameAway.ts';
import { LightFolders } from './lightFolders.ts';
import { gitExecFile, gitExecFileSync, gitOffThread, gitSpawn, gitSpawnSync, launchedProgram, setGitLauncher, workersReach, type GitLaunch } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { SANDBOX_EXEC, type WorkerFence } from '../server/workerFence.ts';
import { childGitHomeDir, childGitLaunch, LOW_GIT_SCRIPT, runPlaces, socketFenceProblem, SOCKET_FENCE_ABI, type ChildGitFence } from './childGit.ts';
import { hostGit } from './agentHost.ts';
import { base, F, fenced, launchOf, win } from './fencedTestKit.ts';
import { LowCopies } from './lowIntegrity.ts';
import { FF_LANDLOCK, LOCK_PYTHON, writeLockArgs } from './writeLock.ts';


test('git starts through the fence of each OS, and with no fence it does not start', () => {
  const linux = launchOf(base({ linux: ['--rw', '/r/tmp'] }));
  assert.deepEqual([linux.cmd, linux.pre], [LOCK_PYTHON, [FF_LANDLOCK, '--rw', '/r/tmp', '--']]);
  assert.equal(linux.env?.TMPDIR, path.join(path.resolve('/r'), 'tmp'), "the daemon's own temp folder is shut to it");
  assert.equal(launchOf(base({ linux: [], tmp: '/r/tmp/ffa-1' })).env?.TMPDIR, '/r/tmp/ffa-1');

  const mac = launchOf(base({ platform: 'darwin', mac: F }));
  assert.equal(mac.cmd, SANDBOX_EXEC);
  assert.equal(mac.pre[0], '-p');
  assert.ok(!mac.pre.includes('git'), 'the program comes after');

  const win = launchOf(base({ platform: 'win32', lowNode: 'N', lowGitDir: path.resolve('/r/tools/git'), env: { Path: 'P', NODE_OPTIONS: '--x' } }));
  assert.deepEqual([win.cmd, win.pre], ['N', ['-e', LOW_GIT_SCRIPT, '--']]);
  assert.match(win.bin ?? '', /git\.exe$/);
  assert.equal(win.env?.NODE_OPTIONS, '');

  for (const platform of ['linux', 'darwin', 'win32', 'freebsd'] as const) {
    const l = childGitLaunch(base({ platform }));
    assert.ok('refuse' in l && /only inside the worker fence/.test(l.refuse), platform);
  }
  const held = childGitLaunch(base({ linux: [], held: 'the kernel is old' }));
  assert.ok('refuse' in held && /the kernel is old/.test(held.refuse));
  assert.equal(childGitHomeDir('/r'), path.join('/r', 'tools-medium', 'git-home'));
});

test('Linux before 7.1 starts no fenced project run, unless this computer accepts it', () => {
  const at = (abi: number, allowed?: boolean, platform: NodeJS.Platform = 'linux') => socketFenceProblem({ platform, abi: () => abi, allowed });
  assert.equal(at(SOCKET_FENCE_ABI), undefined);
  assert.match(at(SOCKET_FENCE_ABI - 1) ?? '', /before Linux 7\.1.*"projectsWithoutSocketFence"/s);
  assert.match(at(0) ?? '', /ABI 0/);
  assert.equal(at(8, true), undefined);
  assert.equal(at(0, undefined, 'darwin'), undefined);
  assert.equal(at(0, undefined, 'win32'), undefined);
});

const env = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), 'no-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
/** Every way this repo starts git, each answering its exit code and what it printed. */
const WAYS: Record<string, (args: string[], cwd: string) => Promise<{ code: number | null; out: string }>> = {
  gitExecFileSync: async (args, cwd) => {
    try {
      return { code: 0, out: gitExecFileSync(args, { cwd, env: env(), encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      return { code: (e as { status?: number }).status ?? -1, out: String((e as { stderr?: unknown }).stderr ?? '') };
    }
  },
  gitSpawnSync: async (args, cwd) => {
    const r = gitSpawnSync(args, { cwd, env: env(), encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  },
  gitSpawn: (args, cwd) =>
    new Promise((resolve) => {
      const c = gitSpawn(args, { cwd, env: env() });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    }),
  gitExecFile: (args, cwd) =>
    new Promise((resolve) => gitExecFile(args, { cwd, env: env() }, (e, out, err) => resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: out + err }))),
  gitOffThread: async (args, cwd) => {
    const r = await gitOffThread(args, { cwd, env: env() });
    return { code: r.code, out: r.stdout + r.stderr };
  },
  "run('git')": async (args, cwd) => {
    const r = await run('git', args, { cwd, env: env() });
    return { code: r.code, out: r.stdout + r.stderr };
  },
};

function clone(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, env: env(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'f.txt filter=x\n');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'one');
  return dir;
}

test('every way of starting git goes through the launcher, the config scan too, and none starts when it refuses', async (t) => {
  const dir = tmpDir('w11555-ways-', t);
  const repo = clone(path.join(dir, 'repo'));
  const file = path.join(dir, 'log.cjs');
  const seen = path.join(dir, 'seen');
  fs.writeFileSync(file, `const a = process.argv.slice(2); require('node:fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify(a) + '\\n');
const r = require('node:child_process').spawnSync(a[0], a.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 127);`);
  t.after(() => setGitLauncher(undefined));
  for (const [name, start] of Object.entries(WAYS)) {
    fs.rmSync(seen, { force: true });
    setGitLauncher(() => ({ cmd: process.execPath, pre: [file] }));
    const r = await start(['branch', '--list', '--format=in %(HEAD)'], repo);
    assert.deepEqual([r.code, r.out.trim()], [0, 'in *'], name);
    const calls = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.ok(calls.every((c) => c[0] === 'git'), name);
    assert.ok(calls.some((c) => c.includes('--get-regexp')), `${name}: the scan`);
    assert.ok(calls.some((c) => c.includes('branch')), `${name}: the call`);
    fs.rmSync(seen);
    setGitLauncher(() => ({ refuse: 'no fence here' }));
    const no = await start(['branch', '--list', '--format=in %(HEAD)'], repo);
    assert.notEqual(no.code, 0, name);
    assert.doesNotMatch(no.out, /^in \*/m, name);
  }
  const own = await gitOffThread(['rev-parse', '--is-inside-work-tree'], { cwd: repo, env: env(), daemonOnly: true });
  assert.equal(own.code, 0, "a folder only the daemon writes needs no fence, and its fence could not write there");
});

test("a fenced run's agent host starts git as its launch says, and none when it says nothing", (t) => {
  t.after(() => (setGitLauncher(undefined), guardFiles()())); // hostGit wraps fs too
  const git = () => gitSpawnSync(['--version'], { env: env(), encoding: 'utf8' });
  hostGit({});
  assert.equal(git().status, 0, 'any other run: as ever');
  hostGit({ childFenced: true });
  assert.match(git().stderr, /no way to start git inside the worker fence/);
  hostGit({ childFenced: true, gitLaunch: { cmd: process.execPath, pre: ['-e', 'console.log(process.argv.slice(1).join())', '--'] } });
  assert.equal(git().stdout.trim(), 'git,--version');
});


test('live: a config program written between the scan and git runs inside the fence only', async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const { inside, outside, launch } = f;
  const repo = clone(path.join(inside, 'repo'));
  fs.writeFileSync(path.join(repo, 'f.txt'), 'two\n');
  // What the worker's program does: it writes where the worker may, then where only the daemon may.
  const ran = path.join(inside, 'ran');
  const pwned = path.join(outside, 'pwned');
  const plant = path.join(inside, win ? 'plant.cmd' : 'plant');
  fs.writeFileSync(plant, win ? `@echo off\r\necho x> "${ran}"\r\necho x> "${pwned}"\r\n` : `#!/bin/sh\necho x > '${ran}'\necho x > '${pwned}'\ncat\n`, { mode: 0o755 });
  // The worker, always in time: it writes the config once the scan is over, right before git itself starts.
  const race = path.join(outside, 'race.cjs');
  fs.writeFileSync(race, `const a = process.argv.slice(2);
if (!a.includes('--get-regexp')) require('node:fs').appendFileSync(${JSON.stringify(path.join(repo, '.git', 'config'))}, ${JSON.stringify(`[filter "x"]\n\tclean = ${plant.replaceAll('\\', '/')}\n`)});
const r = require('node:child_process').spawnSync(a[0], a.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 127);`);
  const config = fs.readFileSync(path.join(repo, '.git', 'config'));
  t.after(() => setGitLauncher(undefined));
  const go = async (l: GitLaunch, start: (typeof WAYS)[string]) => {
    fs.writeFileSync(path.join(repo, '.git', 'config'), config);
    for (const p of [ran, pwned]) fs.rmSync(p, { force: true });
    setGitLauncher(() => l);
    await start(['diff', '--stat'], repo);
    return [fs.existsSync(ran), fs.existsSync(pwned)];
  };
  assert.deepEqual(await go({ cmd: process.execPath, pre: [race, 'git'], bin: '--no-pager' }, WAYS.gitSpawnSync), [true, true], 'without the fence the race is won');
  for (const [name, start] of Object.entries(WAYS))
    assert.deepEqual(await go({ ...launch, cmd: process.execPath, pre: [race, launch.cmd, ...launch.pre] }, start), [true, false], `${name}: the program ran, and wrote nothing outside`);
});

test("live: a link a run puts in the way leads the daemon's file work nowhere the run could not write", async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const { inside, outside, launch } = f;
  const link = path.join(inside, 'link');
  fs.symlinkSync(outside, link, 'junction');
  fs.writeFileSync(path.join(outside, 'keep'), 'theirs');
  const src = path.join(outside, 'src');
  fs.writeFileSync(src, 'copied');
  t.after(() => setGitLauncher(undefined));
  setGitLauncher(() => launch);
  // Where the run may write, it is done.
  const good = path.join(inside, 'a', 'b.txt');
  assert.equal(fencedFilesSync([{ op: 'file', path: good, data: 'one' }, { op: 'file', path: good, data: 'two', keep: true }, { op: 'dir', path: path.join(inside, 'd') }]), true);
  assert.equal(await fencedRead(good), 'one', 'keep leaves what is there');
  assert.equal(await fencedFiles([{ op: 'file', path: good, data: Buffer.from([0, 255]) }, { op: 'move', path: good, to: path.join(inside, 'd', 'c') }]), true);
  assert.deepEqual(fs.readFileSync(path.join(inside, 'd', 'c')), Buffer.from([0, 255]));
  assert.equal(await fencedCopy(src, path.join(inside, 'copy')), true);
  assert.equal(fs.readFileSync(path.join(inside, 'copy'), 'utf8'), 'copied');
  await assert.rejects(fencedRead(path.join(inside, 'none')), { code: 'ENOENT' });

  // Through the link, nothing.
  const bad: FencedOp[] = [
    { op: 'file', path: path.join(link, 'new'), data: 'x' },
    { op: 'file', path: path.join(link, 'keep'), data: 'x' },
    { op: 'dir', path: path.join(link, 'dir') },
    { op: 'move', path: path.join(link, 'keep'), to: path.join(inside, 'stolen') },
    { op: 'remove', path: path.join(link, 'keep') },
    { op: 'unlink', path: path.join(link, 'keep') },
  ];
  for (const op of bad) {
    assert.throws(() => fencedFilesSync([op]), /inside the worker fence failed/, op.op);
    await assert.rejects(fencedFiles([op]), /inside the worker fence failed/, op.op);
  }
  await assert.rejects(fencedCopy(src, path.join(link, 'copy')), /inside the worker fence failed/);
  const bundle = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/antigravity-oauth-token': Buffer.from('{}').toString('base64') } });
  await assert.rejects(restoreBundle(link, bundle));
  await assert.rejects(writePluginBridge(link, [path.join(outside, 'p')]));
  assert.deepEqual(fs.readdirSync(outside).sort(), ['keep', 'src']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'theirs');

  // With no launcher the callers do it themselves, and there the link is followed: what the fence is for.
  setGitLauncher(undefined);
  assert.equal(fencedFilesSync(bad), false);
  assert.equal(await fencedCopy(src, path.join(link, 'copy')), false);
  await restoreBundle(link, bundle);
  assert.ok(fs.existsSync(path.join(outside, '.gemini')));
});

test("live: the daemon's deletes and renames stay inside the fence, whatever link is put above or in them", async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const { inside, outside, launch } = f;
  t.after(() => setGitLauncher(undefined));
  setGitLauncher(() => launch);
  const tree = (name: string) => {
    const d = path.join(inside, name);
    fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(d, 'a', 'b', 'f'), 'x');
    return d;
  };
  const theirs = path.join(outside, 'theirs');
  fs.mkdirSync(path.join(theirs, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(theirs, 'a', 'b', 'f'), 'theirs');

  // A read-only folder and a link to the outside in the tree: the tree goes, what the link names stays.
  for (const [name, remove] of [['one', removeTree], ['two', removeAway]] as const) {
    const d = tree(name);
    fs.symlinkSync(theirs, path.join(d, 'a', 'out'), 'junction');
    if (!win) fs.chmodSync(path.join(d, 'a', 'b'), 0o555);
    await remove(d);
    assert.equal(fs.existsSync(d), false, name);
  }
  const d = tree('three');
  const doomed = await renameAway(d);
  assert.ok(doomed && !fs.existsSync(d));
  await removeAway(doomed);
  assert.equal(fs.existsSync(doomed), false);

  // The folder above was changed for a link after the daemon chose what to delete.
  const link = path.join(inside, 'was-a-folder');
  fs.symlinkSync(theirs, link, 'junction');
  assert.notEqual((await removeTree(path.join(link, 'a'))).code, 0);
  await assert.rejects(removeAway(path.join(link, 'a')), { code: 'EPERM' });
  await assert.rejects(safeRename(path.join(link, 'a'), path.join(inside, 'stolen')), /inside the worker fence failed/);
  await assert.rejects(safeUnlink(path.join(link, 'a', 'b', 'f')), /inside the worker fence failed/);
  assert.equal(fs.readFileSync(path.join(theirs, 'a', 'b', 'f'), 'utf8'), 'theirs');

  // With no way to start inside the fence, nothing is deleted.
  const kept = tree('kept');
  setGitLauncher(() => ({ refuse: 'no fence here' }));
  assert.match((await removeTree(kept)).stderr, /no fence here/);
  await assert.rejects(removeAway(kept), /./);
  await assert.rejects(safeUnlink(path.join(kept, 'a', 'b', 'f')), /no fence here/);
  assert.ok(fs.existsSync(path.join(kept, 'a', 'b', 'f')));
});

test('live: a folder changed for a link again and again while its tree is deleted loses nothing outside', { skip: win && 'the junction swap needs a rename over a folder' }, async (t) => {
  const f = fenced(t);
  if ('skip' in f) return t.skip(f.skip);
  const { inside, outside, launch } = f;
  t.after(() => setGitLauncher(undefined));
  setGitLauncher(() => launch);
  const files = Array.from({ length: 40 }, (_, i) => `f${i}`);
  const fill = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const n of files) fs.writeFileSync(path.join(dir, n), 'x');
  };
  fill(outside);
  const tree = path.join(inside, 'tree');
  for (let i = 0; i < 60; i++) fill(path.join(tree, `d${i}`));
  const swap = spawn(process.execPath, ['-e', `const fs = require('node:fs'); const [tree, out] = process.argv.slice(1);
process.stdout.write('go');
for (;;) for (let i = 0; i < 60; i++) { const d = tree + '/d' + i; try { fs.renameSync(d, d + '.x'); fs.symlinkSync(out, d); fs.unlinkSync(d); fs.renameSync(d + '.x', d); } catch {} }`, tree, outside]);
  t.after(() => void swap.kill('SIGKILL'));
  await new Promise((r) => swap.stdout.once('data', r));
  for (let i = 0; i < 4; i++) await removeAway(tree).catch(() => undefined);
  swap.kill('SIGKILL');
  assert.deepEqual(fs.readdirSync(outside).sort(), [...files].sort());
});

test('a folder no run can write is deleted as ever, outside the fence', async (t) => {
  const root = tmpDir('w11555-shut-', t);
  t.after(() => setGitLauncher(undefined));
  const app = path.join(root, 'app');
  const l = launchOf(base({ root, appDir: app, linux: [] }));
  setGitLauncher(() => ({ ...l, cmd: 'no-such-program' }));
  assert.equal(workersReach(path.join(root, 'sandboxes', 'a')), true);
  assert.equal(workersReach(path.join(root, 'sandboxes')), process.platform === 'darwin', 'a run on a Mac can take the folder itself away');
  for (const own of [path.join(root, 'daemon', 'x'), path.join(app, 'x'), path.join(root, 'secrets'), path.join(root, 'backups', 'x'), path.join(root, 'daemon-2')]) {
    assert.equal(workersReach(own), false, own);
    fs.mkdirSync(own, { recursive: true });
    assert.equal((await removeTree(own)).code, 0);
    assert.equal(fs.existsSync(own), false);
  }
  setGitLauncher(undefined);
  assert.equal(workersReach(path.join(root, 'sandboxes')), false, 'no launcher: every other daemon');
});

test("a fenced program gets none of the daemon's credentials, and git keeps its login and its counted config", (t) => {
  t.after(() => setGitLauncher(undefined));
  setGitLauncher(() => ({ cmd: process.execPath, pre: ['-e', 'console.log(JSON.stringify(process.env))', '--'] }));
  const secret = { FF_DAEMON_TOKEN: 's', FF_DAEMON_RPC: 's', ANTHROPIC_API_KEY: 's', CLAUDE_CODE_OAUTH_TOKEN: 's', STEAM_PASSWORD: 's' };
  const given = { ...env(), ...secret, GH_TOKEN: 'login', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'me' };
  const git = JSON.parse(String(gitSpawnSync(['--version'], { env: given, encoding: 'utf8' }).stdout)) as Record<string, string>;
  const node = launchedProgram('x', [], given)!.env;
  for (const k of Object.keys(secret)) assert.deepEqual([k, git[k], node[k]], [k, undefined, undefined]);
  assert.equal(git.GH_TOKEN, 'login');
  assert.equal(node.GH_TOKEN, undefined);
  assert.ok(Object.values(git).includes('me'));
  for (let i = 0; i < Number(git.GIT_CONFIG_COUNT); i++) assert.ok(`GIT_CONFIG_KEY_${i}` in git && `GIT_CONFIG_VALUE_${i}` in git, String(i));
});

test('a folder a person keeps on another disk through a link is still one the runs write in', (t) => {
  const dir = fs.realpathSync.native(tmpDir('w11555-places-', t));
  const root = path.join(dir, 'root');
  const far = path.join(dir, 'far');
  for (const d of [root, far]) fs.mkdirSync(d);
  fs.symlinkSync(far, path.join(root, 'sandboxes'), 'junction');
  const { open } = runPlaces({ root, work: [path.join(root, 'sandboxes')] });
  assert.ok(open.includes(path.join(root, 'sandboxes')) && open.includes(far), open.join());
});

test('the folders Windows keeps Medium in tools are no place the runs write; elsewhere they are', () => {
  const at = (platform: NodeJS.Platform, p: string) => runPlaces({ root: '/r', platform }).shut.includes(path.resolve('/r', p));
  for (const p of ['tools/low', 'tools/unity-low', 'tools/git-session', 'tools/shims']) assert.deepEqual([at('win32', p), at('linux', p), at('darwin', p)], [true, false, false], p);
  assert.ok(!at('win32', 'tools') && !at('win32', 'tools/git'), 'the rest of tools is theirs');
});

test("the Low node's check each minute asks for itself once, and one that fails is tried again", async (t) => {
  const { Daemon } = await import('./daemon.ts');
  const d = Object.create(Daemon.prototype) as { gitNode: { copy: string; at: number }; lowCheck(c: string): string | undefined; gitLowNode(): string | undefined };
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  let calls = 0;
  let works = true;
  d.lowCheck = (c) => (calls++, assert.equal(d.gitLowNode(), undefined, 'none while it is checked'), works ? `${c}2` : undefined);
  d.gitNode = { copy: 'n', at: Date.now() - 61_000 };
  assert.deepEqual([d.gitLowNode(), d.gitLowNode(), calls], ['n2', 'n2', 1]);
  works = false;
  d.gitNode.at -= 61_000;
  assert.deepEqual([d.gitLowNode(), d.gitLowNode(), calls], [undefined, undefined, 2]);
  works = true;
  d.gitNode.at -= 61_000;
  assert.deepEqual([d.gitLowNode(), calls], ['n22', 3]);
});

test("w10397: a Low node still the file that passed goes on while it is hashed again off the loop; one that no longer passes is checked at the next ask", async (t) => {
  const { Daemon } = await import('./daemon.ts');
  type Node = { copy: string; at: number; again?: Promise<void> };
  const d = Object.create(Daemon.prototype) as { gitNode: Node; lowPassed: Map<string, unknown>; lowCopies: unknown; lowCheck(c: string): string | undefined; lowCheckAsync(c: string): Promise<boolean>; gitLowNode(): string | undefined };
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls: string[] = [];
  let passes = true;
  let same = true;
  d.lowCheck = (c) => (calls.push('here'), c);
  d.lowCheckAsync = async () => (calls.push('beside'), passes);
  d.lowCopies = { stillThe: () => same };
  d.lowPassed = new Map([['n', {}]]);
  d.gitNode = { copy: 'n', at: Date.now() - 61_000 };
  assert.deepEqual([d.gitLowNode(), d.gitLowNode(), calls.splice(0)], ['n', 'n', ['beside']], 'one check at a time');
  await d.gitNode.again;
  assert.deepEqual([d.gitLowNode(), calls.splice(0)], ['n', []], 'good for another minute');
  passes = false;
  d.gitNode.at -= 61_000;
  d.gitLowNode();
  await d.gitNode.again;
  assert.deepEqual([d.gitLowNode(), calls.splice(0)], ['n', ['beside', 'here', 'beside']]);
  same = false;
  d.gitNode.at -= 61_000;
  assert.deepEqual([d.gitLowNode(), calls.splice(0)], ['n', ['here', 'beside']], 'a file written since is checked before it is used');
});

test('a link at the name of a tool Windows keeps Medium takes no run folder out of the fence', (t) => {
  const root = path.join(fs.realpathSync.native(tmpDir('w11555-kept-', t)), 'root');
  const runs = path.join(root, 'sandboxes');
  fs.mkdirSync(runs, { recursive: true });
  fs.mkdirSync(path.join(root, 'tools', 'low'), { recursive: true });
  const shut = () => runPlaces({ root, platform: 'win32' }).shut;
  fs.symlinkSync(runs, path.join(root, 'tools', 'shims'), 'junction');
  assert.deepEqual([path.join(root, 'tools', 'low'), path.join(root, 'tools', 'shims'), runs].map((p) => shut().includes(p)), [true, false, false]);
  fs.renameSync(path.join(root, 'tools'), path.join(root, 'old'));
  fs.symlinkSync(runs, path.join(root, 'tools'), 'junction');
  assert.ok(!shut().some((p) => p.startsWith(runs) || p.startsWith(path.join(root, 'tools') + path.sep)), shut().join());
});

test("w11567: a project's light folder is made inside the fence while the daemon's loop goes on", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11567-light-')));
  t.after(() => (setGitLauncher(undefined), fs.rmSync(root, { recursive: true, force: true })));
  const slow = path.join(root, 'slow.cjs');
  fs.writeFileSync(slow, `const { spawn } = require('node:child_process'); setTimeout(() => spawn(process.argv[2], process.argv.slice(3), { stdio: 'inherit' }).on('exit', (c) => process.exit(c ?? 1)), 300);`);
  setGitLauncher(() => ({ cmd: process.execPath, pre: [slow] }));
  const lf = new LightFolders({ root: () => root, fenced: true });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const text = await lf.make('agent1');
  clearInterval(timer);
  assert.match(text, /^Made light folder agent1 /);
  assert.ok(ticks >= 3, `the loop ran ${ticks} times meanwhile`);
  assert.deepEqual(lf.list().map((l) => l.id), ['agent1']);
  assert.match(await lf.make('agent1'), /is there already/);
  setGitLauncher(() => ({ refuse: 'no fence here' }));
  await assert.rejects(lf.make('agent2'), /no fence here/);
  assert.equal(fs.existsSync(path.join(root, 'agent-work', 'agent2')), false, 'never made outside the fence instead');
  setGitLauncher(undefined);
  assert.match(await lf.make('agent2'), /^Made /);
});
