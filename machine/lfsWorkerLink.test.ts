// w8403: does a worker's own git-lfs in a slot repo hard-link the main clone's LFS objects, between the daemon's sweeps
// (machine/lfsUnlink.ts, w8365)? A slot repo borrows the main clone through objects/info/alternates, so git-lfs takes
// `<alternate>/../lfs/objects` as a reference store and links an object from there before it copies (lfs/util.go
// LinkOrCopy). Real git and git-lfs, a main clone and a slot made as the daemon makes them (machine/slotRepo.ts).
//
// Unfenced (a process that may write the main clone anyway) the worker's commands link every object, and the sweep gives
// each its own copy. Fenced, with the store lock on (the main clone read-only to workers, machine/storeLock.ts), each link
// is refused and git-lfs copies instead, so the slot stays warm and the main clone keeps one name per object: Landlock on
// Linux (ff-landlock.py, the worker's write lock), Seatbelt on macOS (the worker profile), the Low label on Windows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitPathForm, makeSlotRepo } from './slotRepo.ts';
import { unlinkLfsObjects } from './lfsUnlink.ts';
import { FF_LANDLOCK, writeLockArgs } from './writeLock.ts';
import { SANDBOX_EXEC, fenceFor, fencedArgv } from '../server/workerFence.ts';
import { lowRunner } from '../server/lowRunTest.ts';

const haveLfs = spawnSync('git', ['lfs', 'version'], { encoding: 'utf8' }).status === 0;

type Env = Record<string, string | undefined>;
/** How a worker's git runs: `argv` wraps a git command line in the fence (or none); `line` is the whole command for Windows' Low runner. */
type Runner = (env: Env, cwd: string, args: string[]) => { code: number; out: string };

function sh(env: Env, cwd: string, args: string[]) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function must(env: Env, cwd: string, args: string[]): string {
  const r = sh(env, cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

const objPath = (base: string, oid: string) => path.join(base, oid.slice(0, 2), oid.slice(2, 4), oid);
const oidOf = (body: string) => crypto.createHash('sha256').update(body).digest('hex');

/**
 * A worker root (`<root>/repo` the main clone, `<root>/sandboxes/slot1` a slot repo made from it as the daemon makes one),
 * the daemon's checkout of the slot and its sweep, then the slot's LFS store emptied: objects new on origin that the main
 * clone already holds, which the worker's own commands must fetch.
 */
async function setUp(root: string, names: string[]) {
  const cfg = path.join(root, 'gitconfig');
  fs.writeFileSync(cfg, '[user]\n\tname = t\n\temail = t@t\n');
  // No system or global config of the machine's; no prompt for the origin, which answers nothing (real slots' is GitHub),
  // so an object the slot cannot get from the main clone is a failed download, never a link from a local origin.
  const env: Env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: cfg, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  for (const k of ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_LFS_SKIP_SMUDGE']) delete env[k];
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  must(env, main, ['init', '-q', '-b', 'main']);
  must(env, main, ['lfs', 'install', '--local']);
  must(env, main, ['lfs', 'track', '*.bin']);
  for (const n of names) fs.writeFileSync(path.join(main, `${n}.bin`), `asset ${n}`);
  must(env, main, ['add', '.']);
  must(env, main, ['commit', '-q', '-m', 'one']);
  must(env, main, ['remote', 'add', 'origin', 'https://127.0.0.1:9/none.git']);
  const slot = path.join(root, 'sandboxes', 'slot1');
  await makeSlotRepo(async (args) => sh(env, main, args) as never, slot, 'main', 'HEAD');
  const alt = fs.readFileSync(path.join(slot, '.git', 'objects', 'info', 'alternates'), 'utf8').trim();
  assert.equal(alt, gitPathForm(path.join(main, '.git', 'objects')), 'the slot borrows the main clone\'s objects');
  // The daemon's own checkout (provision's reset --hard) and its sweep.
  must(env, slot, ['reset', '--hard', '--quiet']);
  const swept = await unlinkLfsObjects(slot, undefined, root);
  const mainStore = path.join(main, '.git', 'lfs', 'objects');
  const slotStore = path.join(slot, '.git', 'lfs', 'objects');
  fs.rmSync(slotStore, { recursive: true, force: true });
  for (const n of names) fs.rmSync(path.join(slot, `${n}.bin`), { force: true });
  return { env, main, slot, mainStore, slotStore, swept };
}

/** The names among `names` whose slot object is a second name of the main clone's file. */
function linked(mainStore: string, slotStore: string, names: string[]): string[] {
  return names.filter((n) => {
    const oid = oidOf(`asset ${n}`);
    const m = fs.statSync(objPath(mainStore, oid), { bigint: true });
    if (m.nlink > 1n) return true;
    try {
      const s = fs.statSync(objPath(slotStore, oid), { bigint: true });
      return s.ino === m.ino && s.dev === m.dev;
    } catch {
      return false;
    }
  });
}

const NAMES = ['checkout', 'restore', 'lfscheckout', 'pull'];

/** A worker's own commands: a checkout of one file, a restore, `git lfs checkout`, `git lfs pull`; their outputs. */
function workerCommands(run: Runner, env: Env, slot: string): string[] {
  return [
    ['checkout', '--', 'checkout.bin'],
    ['restore', 'restore.bin'],
    ['lfs', 'checkout', 'lfscheckout.bin'],
    ['lfs', 'pull'],
  ].map((args) => {
    const r = run(env, slot, args);
    return `git ${args.join(' ')}: exit ${r.code} ${r.out.trim().slice(-160)}`;
  });
}

/** The worktree files that hold their bytes (git-lfs copied or linked them from the main clone: nothing was downloaded). */
const checkedOut = (slot: string) => NAMES.filter((n) => fs.existsSync(path.join(slot, `${n}.bin`)) && fs.readFileSync(path.join(slot, `${n}.bin`), 'utf8') === `asset ${n}`);

async function fencedLeg(t: { diagnostic: (s: string) => void }, root: string, run: Runner) {
  const { env, slot, mainStore, slotStore } = await setUp(root, NAMES);
  const outs = workerCommands(run, env, slot);
  const links = linked(mainStore, slotStore, NAMES);
  t.diagnostic(`${process.platform} fenced: linked ${links.length} of ${NAMES.length}; checked out ${checkedOut(slot).length}`);
  assert.deepEqual(links, [], `no fenced worker command linked a main clone object:\n${outs.join('\n')}`);
  assert.deepEqual(checkedOut(slot), NAMES, `each file came from the main clone's store as a copy (warm, nothing downloaded):\n${outs.join('\n')}`);
  for (const n of NAMES) assert.equal(fs.statSync(objPath(mainStore, oidOf(`asset ${n}`))).nlink, 1);
}

const plain: Runner = (env, cwd, args) => {
  const r = sh(env, cwd, args);
  return { code: r.code, out: r.stderr || r.stdout };
};

test('w8403: unfenced, a worker\'s own git-lfs links the main clone\'s objects into a slot repo; the sweep gives each its own copy', { skip: !haveLfs && 'git-lfs is not installed' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8403-'));
  try {
    const { env, slot, mainStore, slotStore, swept } = await setUp(root, NAMES);
    t.diagnostic(`${process.platform}: the daemon's checkout linked ${swept.linked} object(s); the sweep replaced ${swept.replaced}`);
    assert.equal(swept.replaced, swept.linked);
    workerCommands(plain, env, slot);
    const before = linked(mainStore, slotStore, NAMES);
    // Measured 4 of 4 on macOS (m5), Linux and Windows (CI) for w8403: the gap a fence or the store lock must close.
    t.diagnostic(`${process.platform} unfenced: a worker's own commands linked ${before.length} of ${NAMES.length}: ${before.join(', ') || 'none'}`);
    assert.deepEqual(checkedOut(slot), NAMES);
    const again = await unlinkLfsObjects(slot, undefined, root);
    assert.equal(again.replaced, before.length);
    assert.deepEqual(linked(mainStore, slotStore, NAMES), [], 'after the sweep');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const landlockAbi = process.platform === 'linux' ? Number(spawnSync('python3', [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout?.trim()) || 0 : 0;
test('w8403 live Linux: under the worker write lock with the store lock on, a worker\'s git-lfs copies and links nothing', { skip: (!haveLfs && 'git-lfs is not installed') || (process.platform !== 'linux' && 'needs Linux') || (!landlockAbi && 'no Landlock here') }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w8403l-')));
  try {
    const lock = writeLockArgs({ root, lockStore: true });
    assert.ok(!lock.includes(path.join(root, 'repo')), 'the main clone is not granted');
    await fencedLeg(t, root, (env, cwd, args) => {
      const r = spawnSync('python3', [FF_LANDLOCK, ...lock, '--', 'git', ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
      return { code: r.status ?? 1, out: `${r.stderr ?? ''}${r.stdout ?? ''}` };
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// sandbox-exec cannot nest: not inside a fenced worker. A root outside the Darwin temp folder, which the profile opens whole.
const nested = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC) && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
test('w8403 live macOS: under the worker fence with the store lock on, a worker\'s git-lfs copies and links nothing', { skip: (!haveLfs && 'git-lfs is not installed') || (process.platform !== 'darwin' && 'needs macOS') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'w8403m-')));
  try {
    const root = path.join(base, 'ffw');
    fs.mkdirSync(path.join(root, 'home'), { recursive: true });
    const fence = fenceFor({ setting: 'seatbelt', root, home: path.join(root, 'home'), lockStore: true });
    assert.ok(fence, 'a fence');
    const git = spawnSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).stdout.trim();
    await fencedLeg(t, root, (env, cwd, args) => {
      const [c, ...a] = fencedArgv(fence, git, args);
      const r = spawnSync(c!, a, { cwd, env, encoding: 'utf8', timeout: 60_000 });
      return { code: r.status ?? 1, out: `${r.stderr ?? ''}${r.stdout ?? ''}` };
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// Windows: the store lock leaves the main clone Medium; a slot is Low (machine/lowIntegrity.ts). A worker's token: the Low
// label, SeChangeNotify its only privilege (server/lowRunTest.ts).
test('w8403 live Windows: a Low worker\'s git-lfs in a Low slot copies a Medium main clone\'s objects and links nothing', { skip: (!haveLfs && 'git-lfs is not installed') || (process.platform !== 'win32' && 'Windows only') }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8403w-'));
  try {
    const icacls = (dir: string, level: string) => spawnSync('icacls', [dir, '/setintegritylevel', `(OI)(CI)${level}`, '/T'], { encoding: 'utf8', windowsHide: true });
    const low = lowRunner(path.join(root, 'bin'));
    let labelled = false;
    await fencedLeg(t, root, (env, cwd, args) => {
      if (!labelled) {
        const m = icacls(path.join(root, 'repo'), 'medium');
        assert.equal(m.status, 0, `the main clone labelled Medium: ${m.stdout}${m.stderr}`);
        assert.equal(icacls(path.join(root, 'sandboxes'), 'low').status, 0, 'the slot labelled Low');
        labelled = true;
      }
      const sets = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE'].map((k) => `set "${k}=${env[k]}"&& `).join('');
      const r = low(`${sets}cd /d "${cwd}" && git ${args.map((a) => `"${a}"`).join(' ')}`);
      assert.equal(r.launch, undefined, `the Low launcher ran: ${r.launch}`);
      return { code: r.status ?? 1, out: r.out };
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
